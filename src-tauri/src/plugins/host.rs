//! Capability-gated host functions exposed to plugin WASM modules.
//!
//! Every function checks the calling plugin's granted permissions before
//! touching data, and reads/writes go through the `db/` layer (file imports
//! through the import pipeline). Plugins get no ambient authority: no DOM,
//! no IPC, no filesystem, and no network beyond `host_http` to the hosts
//! the manifest's `net:host=` permissions declare (`plugins/net.rs`).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use extism::{host_fn, CurrentPlugin, Error, PluginBuilder, UserData, Val, PTR};
use serde::Deserialize;

use crate::db;
use crate::import::pipeline::{self, ImportResult, MonitoringBatch};
use crate::models::activity::ActivityFilters;
use crate::models::plugin::Permission;
use crate::plugins::net::{self, NetState};
use crate::plugins::secrets;
use crate::state::{AppState, Db, SingleFlightGuard};

/// Cap on one file a plugin hands to `host_import_file` — what the pipeline
/// will parse. A 3 h ride with Cycling Dynamics is ~2 MB, Garmin's all-day
/// Monitor files a few hundred KB; the drop import's 512 MiB is for files
/// a user picked by hand. Not a memory bound: the ABI copies the whole
/// argument out of the sandbox before this check runs (the plugin's 64 MiB
/// memory cap bounds that copy), and a `.gz` may still expand to the
/// pipeline's 100 MiB decompression cap.
pub const PLUGIN_IMPORT_MAX_BYTES: usize = 32 * 1024 * 1024;

/// Prefix of the `host_import_file` error while a backup, restore, relocation
/// or encryption toggle holds the vault — transient, retry later. Part of the
/// Host SDK contract (examples/plugins/README.md).
pub const VAULT_BUSY: &str = "vault busy";
/// Prefix of the `host_import_file` error while the vault is locked — transient.
pub const VAULT_LOCKED: &str = "vault locked";

/// What an import needs from the app beyond the DB handle. A trait so the
/// host layer stays Tauri-free: the runtime hands in the live `AppState`
/// behind an `AppHandle`, tests hand in a plain `AppState`.
pub trait VaultAccess: Send + Sync {
    fn vault_path(&self) -> PathBuf;
    /// Refuse while the vault is LOCKED (lock on disk, key not in memory)
    /// — the same gate as the drop import's, for the same reason: the raw
    /// file would land in plaintext inside an encrypted vault.
    fn ensure_unlocked(&self) -> Result<(), String>;
    /// The activities-scope key, read fresh on every call: a plugin loops
    /// through many imports per invocation, and an encryption toggle in
    /// between must be honoured, not a key snapshotted at the start.
    fn activities_key(&self) -> Result<Option<[u8; 32]>, String>;
    /// The vault-mutation slot, held for the length of one import: a
    /// restore or relocation must not move `raw/` out from under the write,
    /// and the encryption toggle must not re-key files while one lands.
    fn claim_vault(&self) -> Option<SingleFlightGuard<'_>>;
    /// The key plugin secrets are sealed under: the vault key whenever ANY
    /// scope is encrypted (a token must not sit in the clear because only
    /// `activities` was chosen), `None` for a plaintext vault. Read fresh
    /// per call and only under the vault slot (`with_secrets`), like the
    /// activities key under an import: a key read outside the slot could
    /// be one Disable is discarding.
    fn secrets_key(&self) -> Result<Option<[u8; 32]>, String>;
}

impl VaultAccess for AppState {
    fn vault_path(&self) -> PathBuf {
        self.vault_path.clone()
    }
    fn ensure_unlocked(&self) -> Result<(), String> {
        // The plugin boundary: a plugin reads the English message, uncoded.
        crate::commands::import::ensure_vault_unlocked(self).map_err(String::from)
    }
    fn activities_key(&self) -> Result<Option<[u8; 32]>, String> {
        self.encryption_key_for(|s| s.activities)
    }
    fn claim_vault(&self) -> Option<SingleFlightGuard<'_>> {
        self.vault_flight.try_begin()
    }
    fn secrets_key(&self) -> Result<Option<[u8; 32]>, String> {
        self.encryption_key_for(|s| s.any())
    }
}

/// Per-invocation context handed to host functions via Extism `UserData`.
/// Holds the DB handle directly (not the Tauri `AppHandle`), so the host layer
/// is decoupled from Tauri and constructible in tests.
pub struct PluginCtx {
    pub db: Db,
    pub plugin_id: String,
    pub permissions: Vec<Permission>,
    /// The vault `host_import_file` writes into. `None` where nothing can be
    /// imported (a context built without one refuses the call).
    pub vault: Option<Arc<dyn VaultAccess>>,
    /// Files this invocation landed in the vault (activities + Monitor
    /// files). The host cannot emit events, so the runtime reads it back
    /// after the call and the frontend refreshes on it.
    pub imported: usize,
    /// Of those, activities — the ones a geocoding pass has work for.
    pub imported_activities: usize,
    /// Activities this invocation put on gear or took off it
    /// (`host_set_activity_gear`): the views showing gear refresh on it.
    pub gear_writes: usize,
    /// The Monitor days this invocation's imports touched, recomputed once
    /// by the runtime when the invocation ends — a wellness sync lands one
    /// day per call and the watch writes several files per day, so a
    /// per-call recompute would run many times over under the DB lock.
    pub monitoring: MonitoringBatch,
    /// The invocation's network side (`host_http`): its cookie jar, the
    /// last response's meta, the budget's deadline.
    pub net: NetState,
}

#[cfg(test)]
impl PluginCtx {
    /// A context that can query and store but not import.
    pub fn new(db: Db, plugin_id: impl Into<String>, permissions: Vec<Permission>) -> Self {
        PluginCtx {
            db,
            plugin_id: plugin_id.into(),
            permissions,
            vault: None,
            imported: 0,
            imported_activities: 0,
            gear_writes: 0,
            monitoring: MonitoringBatch::default(),
            net: NetState::default(),
        }
    }
}

impl PluginCtx {
    /// The hosts the plugin declared via `net:host=` — `host_http`'s
    /// allow-list, for the first request and every redirect hop.
    fn network_hosts(&self) -> Vec<String> {
        self.permissions
            .iter()
            .filter_map(|p| match p {
                Permission::Net { host } => Some(host.clone()),
                _ => None,
            })
            .collect()
    }

    fn require(&self, needed: &Permission) -> Result<(), extism::Error> {
        require_permission(&self.permissions, needed).map_err(|_| {
            extism::Error::msg(format!(
                "plugin {} lacks permission {:?}",
                self.plugin_id, needed
            ))
        })
    }
}

/// Build a JSON array string from stored row payloads, through serde so the
/// result is always well-formed. Returns an error (never panics/corrupts) if a
/// stored row isn't valid JSON.
fn rows_as_json_array(rows: &[String]) -> Result<String, serde_json::Error> {
    let values = rows
        .iter()
        .map(|s| serde_json::from_str::<serde_json::Value>(s))
        .collect::<Result<Vec<_>, _>>()?;
    serde_json::to_string(&values)
}

/// Pure capability check: the granted set must contain exactly the needed
/// permission (e.g. `read:activities` does NOT satisfy `read:dashboard`).
fn require_permission(granted: &[Permission], needed: &Permission) -> Result<(), ()> {
    if granted.contains(needed) {
        Ok(())
    } else {
        Err(())
    }
}

#[derive(Deserialize)]
struct QueryRequest {
    kind: String,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    period: Option<String>,
    #[serde(default)]
    sport_type: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    to: Option<String>,
}

/// Longest span one `host_query monitoring` covers, in days.
const MONITORING_QUERY_MAX_DAYS: i64 = 366;

#[derive(Deserialize)]
struct DataSetRequest {
    kind: String,
    #[serde(default)]
    activity_id: Option<String>,
    #[serde(default)]
    key: Option<String>,
    json: String,
}

#[derive(Deserialize)]
struct DataGetRequest {
    kind: String,
    #[serde(default)]
    activity_id: Option<String>,
}

#[derive(Deserialize)]
struct KvSetRequest {
    key: String,
    value: String,
}

/// Strict: an empty value deletes, so a misspelt `value` must not pass
/// as "delete the token".
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SecretSetRequest {
    key: String,
    /// Empty deletes the secret.
    #[serde(default)]
    value: String,
}

// Read-only data access. `{"kind":"activities"|"activity"|"dashboard"|
// "gear"|"monitoring", ...}` -> JSON.
host_fn!(pub host_query(user_data: PluginCtx; req: String) -> String {
    let ud = user_data.get()?;
    let ctx = ud.lock().map_err(|e| extism::Error::msg(format!("plugin state lock poisoned: {e}")))?;
    query(&ctx, &req)
});

/// `host_query` behind its lock: each kind checks its permission first.
fn query(ctx: &PluginCtx, req: &str) -> Result<String, extism::Error> {
    let request: QueryRequest = serde_json::from_str(req)?;

    match request.kind.as_str() {
        "activities" => {
            ctx.require(&Permission::ReadActivities)?;
            let filters = ActivityFilters { limit: request.limit, ..Default::default() };
            let conn = ctx.db.lock().map_err(|e| extism::Error::msg(e.to_string()))?;
            let rows = db::activities::get_activities(&conn, &filters)?;
            Ok(serde_json::to_string(&rows)?)
        }
        "activity" => {
            ctx.require(&Permission::ReadActivities)?;
            let id = request.id.ok_or_else(|| extism::Error::msg("activity query needs an id"))?;
            let conn = ctx.db.lock().map_err(|e| extism::Error::msg(e.to_string()))?;
            let activity = db::activities::get_activity_by_id(&conn, &id)?;
            Ok(serde_json::to_string(&activity)?)
        }
        "dashboard" => {
            ctx.require(&Permission::ReadDashboard)?;
            let period = request.period.as_deref().unwrap_or("all");
            let conn = ctx.db.lock().map_err(|e| extism::Error::msg(e.to_string()))?;
            let data = db::dashboard::get_dashboard_data(&conn, period, request.sport_type.as_deref())?;
            Ok(serde_json::to_string(&data)?)
        }
        // The gear registry (ADR 0003) as the SDK publishes it: `gear_view`
        // of every item — not the app's own model, which carries notes and
        // the sensor serials of the rules. Gear is activity metadata, so
        // reading it is `read:activities`.
        "gear" => {
            ctx.require(&Permission::ReadActivities)?;
            let conn = ctx.db.lock().map_err(|e| extism::Error::msg(e.to_string()))?;
            let items: Vec<serde_json::Value> = db::gear::list(&conn)?.iter().map(gear_view).collect();
            Ok(serde_json::to_string(&items)?)
        }
        "monitoring" => {
            ctx.require(&Permission::ReadMonitoring)?;
            let (from, to) = monitoring_range(request.from.as_deref(), request.to.as_deref()).map_err(extism::Error::msg)?;
            let conn = ctx.db.lock().map_err(|e| extism::Error::msg(e.to_string()))?;
            // A day this invocation imported is recomputed when it ends, and a
            // crash may have left one never computed: either would answer "no
            // night" for a night that is there. Bring the range up to date
            // first (the end of the invocation recomputes its days again).
            // A write under a read permission, and without the vault slot, as
            // `finish_invocation` does: aggregates of samples already stored,
            // under the DB lock, nothing on disk moved.
            let (first, last) = (db::monitoring::day_of(&from), db::monitoring::day_of(&to));
            let mut stale = db::monitoring::pending_days_in(&conn, &from, &to)?;
            stale.extend(ctx.monitoring.days.iter().filter(|d| Some(**d) >= first && Some(**d) <= last));
            stale.sort_unstable();
            stale.dedup();
            db::monitoring::recompute_days(&conn, &stale)?;
            let days: Vec<serde_json::Value> = db::monitoring::get_days(&conn, &from, &to)?.iter().map(monitoring_view).collect();
            Ok(serde_json::to_string(&days)?)
        }
        other => Err(extism::Error::msg(format!("unknown query kind: {other}"))),
    }
}

/// `from` and `to` of a monitoring query: both dates, `YYYY-MM-DD`, in
/// order, at most [`MONITORING_QUERY_MAX_DAYS`] apart (inclusive).
fn monitoring_range(from: Option<&str>, to: Option<&str>) -> Result<(String, String), String> {
    let date = |name: &str, v: Option<&str>| {
        let v = v.ok_or_else(|| format!("monitoring query needs `{name}` (YYYY-MM-DD)"))?;
        chrono::NaiveDate::parse_from_str(v, "%Y-%m-%d").map_err(|_| format!("monitoring query: `{name}` is not a YYYY-MM-DD date"))
    };
    let (from, to) = (date("from", from)?, date("to", to)?);
    if from > to {
        return Err("monitoring query: `from` is after `to`".to_string());
    }
    if (to - from).num_days() >= MONITORING_QUERY_MAX_DAYS {
        return Err(format!("monitoring query: at most {MONITORING_QUERY_MAX_DAYS} days at a time"));
    }
    Ok((from.format("%Y-%m-%d").to_string(), to.format("%Y-%m-%d").to_string()))
}

/// A monitoring day as the Host SDK publishes it (`host_query monitoring`):
/// what a wellness sync needs to skip what it has — the day, and whether
/// its night is complete by the recovery index's own rule. Deliberately
/// nothing else: not the readings, and not how many there were (that is
/// how long the watch was on at night: when the user slept, or did not).
fn monitoring_view(day: &crate::models::monitoring::MonitoringDay) -> serde_json::Value {
    serde_json::json!({
        "date": day.date,
        "night_complete": crate::recovery::night_complete(day.night_samples),
    })
}

/// A gear item as the Host SDK publishes it (`host_query gear`): what a
/// plugin needs to find an item and judge it — id, kind, name, whether it
/// is retired, the sports it is the default for, its totals in the vault
/// and the odometer the Garage shows (the mileage before Syzify counted
/// in). Deliberately NOT the app's model: no notes, no brand/model/purchase
/// date, no rules (their values are sensor serials). A new field is an
/// addition; none of these goes away without a version.
pub fn gear_view(item: &crate::models::gear::GearItem) -> serde_json::Value {
    let g = &item.gear;
    serde_json::json!({
        "id": g.id,
        "kind": g.kind,
        "name": g.name,
        "retired_at": g.retired_at,
        "default_for": item.default_for,
        "stats": {
            "activities": item.stats.activities,
            "distance_m": item.stats.distance_m,
            "duration_s": item.stats.duration_s,
            "elev_gain_m": item.stats.elev_gain_m,
            "last_used": item.stats.last_used,
        },
        "odometer_m": g.initial_distance_m + item.stats.distance_m,
        "distance_limit_m": g.distance_limit_m,
    })
}

/// `{"activity_id", "gear_id": "<id>" | null}`, both keys spelled out and
/// nothing else: a request that forgot `gear_id`, or spelled it `gearId`,
/// must not read as "take the activity off its gear" — that is the user's
/// hand-picked item it would erase.
fn parse_set_gear_request(req: &str) -> Result<(String, Option<String>), String> {
    let value: serde_json::Value = serde_json::from_str(req).map_err(|e| format!("bad request: {e}"))?;
    let obj = value.as_object().ok_or("bad request: expected an object")?;
    for key in obj.keys() {
        if key != "activity_id" && key != "gear_id" {
            return Err(format!("bad request: unknown field `{key}`"));
        }
    }
    let activity_id = obj
        .get("activity_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or("bad request: `activity_id` must be a non-empty string")?
        .to_string();
    let gear_id = match obj.get("gear_id") {
        None => return Err("bad request: `gear_id` is required — a string, or null to take the activity off its gear".into()),
        Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(_) => return Err("bad request: `gear_id` must be a non-empty string or null".into()),
    };
    Ok((activity_id, gear_id))
}

/// `host_set_activity_gear` without the Extism plumbing: check the
/// permission, parse strictly, apply with the app's own checks. The
/// refusals are the UI's words (`db::gear::AssignRefusal`), so a plugin
/// reads what the user would. Returns `{"activity_id", "gear_id"}` as now
/// stored, and counts the write for the runtime's refresh event.
pub fn set_activity_gear(ctx: &mut PluginCtx, req: &str) -> Result<String, String> {
    ctx.require(&Permission::GearWrite).map_err(|e| e.to_string())?;
    let (activity_id, gear_id) = parse_set_gear_request(req)?;
    {
        let conn = ctx.db.lock().map_err(|e| e.to_string())?;
        db::gear::assign(&conn, &activity_id, gear_id.as_deref())
            .map_err(|e| e.to_string())?
            .map_err(|refusal| refusal.to_string())?;
    }
    ctx.gear_writes += 1;
    Ok(serde_json::json!({ "activity_id": activity_id, "gear_id": gear_id }).to_string())
}

// Put an activity on a gear item, or take it off: `{"activity_id",
// "gear_id": "<id>" | null}` -> `{"activity_id", "gear_id"}`. The checks
// are the app's own (a multisport whole carries no gear, a retired item
// takes no new activity); a refusal traps with the same words the user
// would read. `gear:write` reaches ANY activity, not only the plugin's
// own imports — that is what carrying a service's assignments needs.
host_fn!(pub host_set_activity_gear(user_data: PluginCtx; req: String) -> String {
    let ud = user_data.get()?;
    let mut ctx = ud.lock().map_err(|e| extism::Error::msg(format!("plugin state lock poisoned: {e}")))?;
    set_activity_gear(&mut ctx, &req).map_err(extism::Error::msg)
});

// Append a record to the plugin's private structured store. Returns the row id.
host_fn!(pub host_data_set(user_data: PluginCtx; req: String) -> String {
    let ud = user_data.get()?;
    let ctx = ud.lock().map_err(|e| extism::Error::msg(format!("plugin state lock poisoned: {e}")))?;
    ctx.require(&Permission::DataOwn)?;
    let r: DataSetRequest = serde_json::from_str(&req)?;
    // The store holds JSON — reject a non-JSON payload so reads stay well-formed.
    serde_json::from_str::<serde_json::Value>(&r.json)
        .map_err(|e| extism::Error::msg(format!("data payload is not valid JSON: {e}")))?;
    let conn = ctx.db.lock().map_err(|e| extism::Error::msg(e.to_string()))?;
    let id = db::plugins::insert_data(
        &conn, &ctx.plugin_id, &r.kind, r.activity_id.as_deref(), r.key.as_deref(), &r.json,
    )?;
    Ok(id.to_string())
});

// Read records of a kind from the plugin's private store. Returns a JSON array.
host_fn!(pub host_data_get(user_data: PluginCtx; req: String) -> String {
    let ud = user_data.get()?;
    let ctx = ud.lock().map_err(|e| extism::Error::msg(format!("plugin state lock poisoned: {e}")))?;
    ctx.require(&Permission::DataOwn)?;
    let r: DataGetRequest = serde_json::from_str(&req)?;
    let conn = ctx.db.lock().map_err(|e| extism::Error::msg(e.to_string()))?;
    let rows = db::plugins::get_data(&conn, &ctx.plugin_id, &r.kind, r.activity_id.as_deref())?;
    Ok(rows_as_json_array(&rows)?)
});

host_fn!(pub host_kv_set(user_data: PluginCtx; req: String) -> String {
    let ud = user_data.get()?;
    let ctx = ud.lock().map_err(|e| extism::Error::msg(format!("plugin state lock poisoned: {e}")))?;
    ctx.require(&Permission::DataOwn)?;
    let r: KvSetRequest = serde_json::from_str(&req)?;
    let conn = ctx.db.lock().map_err(|e| extism::Error::msg(e.to_string()))?;
    db::plugins::kv_set(&conn, &ctx.plugin_id, &r.key, &r.value)?;
    Ok(String::new())
});

host_fn!(pub host_kv_get(user_data: PluginCtx; key: String) -> String {
    let ud = user_data.get()?;
    let ctx = ud.lock().map_err(|e| extism::Error::msg(format!("plugin state lock poisoned: {e}")))?;
    ctx.require(&Permission::DataOwn)?;
    let conn = ctx.db.lock().map_err(|e| extism::Error::msg(e.to_string()))?;
    Ok(db::plugins::kv_get(&conn, &ctx.plugin_id, &key)?.unwrap_or_default())
});

// Store one secret (a token) of the plugin's: `{"key", "value"}`, an empty
// value deletes it. Sealed under the vault key when any scope is
// encrypted, plain otherwise (disclosed on the Plugins screen). A vault
// operation in flight or a locked vault traps with the [`VAULT_BUSY`] /
// [`VAULT_LOCKED`] prefix — transient, like an import.
host_fn!(pub host_secret_set(user_data: PluginCtx; req: String) -> String {
    let ud = user_data.get()?;
    let ctx = ud.lock().map_err(|e| extism::Error::msg(format!("plugin state lock poisoned: {e}")))?;
    ctx.require(&Permission::DataSecret)?;
    let r: SecretSetRequest = serde_json::from_str(&req)?;
    with_secrets(&ctx, |conn, key| secrets::set(conn, key, &ctx.plugin_id, &r.key, &r.value))
        .map_err(extism::Error::msg)?;
    Ok(String::new())
});

// The secret, or an empty string when there is none (the kv contract).
host_fn!(pub host_secret_get(user_data: PluginCtx; key: String) -> String {
    let ud = user_data.get()?;
    let ctx = ud.lock().map_err(|e| extism::Error::msg(format!("plugin state lock poisoned: {e}")))?;
    ctx.require(&Permission::DataSecret)?;
    let value = with_secrets(&ctx, |conn, vault_key| secrets::get(conn, vault_key, &ctx.plugin_id, &key))
        .map_err(extism::Error::msg)?;
    Ok(value.unwrap_or_default())
});

/// The gate both secret calls share, in the import's order: the vault
/// slot first, then the lock gate and the key under it, then the row.
/// Nothing may re-key the vault between reading the key and writing the
/// row — a `set` that sealed under a key Disable was discarding would
/// leave a row no key ever opens again, and a `get` during an enable
/// could read `None` for a row just sealed.
fn with_secrets<T>(
    ctx: &PluginCtx,
    f: impl FnOnce(&rusqlite::Connection, Option<&[u8; 32]>) -> Result<T, String>,
) -> Result<T, String> {
    let vault = ctx
        .vault
        .clone()
        .ok_or_else(|| "secret storage is not available in this context".to_string())?;
    let _flight = vault
        .claim_vault()
        .ok_or_else(|| format!("{VAULT_BUSY}: another vault operation is in progress"))?;
    vault.ensure_unlocked().map_err(|e| format!("{VAULT_LOCKED}: {e}"))?;
    let key = vault.secrets_key()?;
    let conn = ctx.db.lock().map_err(|e| e.to_string())?;
    f(&conn, key.as_ref())
}

// Import one file the plugin holds in memory — the drop import's pipeline
// (format by extension, hash dedup, parse, store, monitoring recompute) on
// the plugin's bytes. `name` is a bare file name; it decides the format and
// becomes the raw file's original_path. A `.zip` (Garmin's downloads) is
// expanded here, entry by entry, into the same result. Returns the ImportResult JSON the
// drop import returns to the frontend: a file the pipeline refuses is a
// `failed` entry there, not a trap — a sync loop goes on with the next one.
// A Monitor file counts in `monitoring_files` only; its day is recomputed
// when the invocation ends, so `monitoring_days` / `monitoring_range` /
// `monitoring_night` stay 0 / null / false per call.
// Traps (errors) are for the plugin's own mistakes and an unavailable vault:
// missing permission, a bad name, an oversized file, a locked vault, a
// vault operation in flight. The last two are transient and their messages
// start with [`VAULT_BUSY`] / [`VAULT_LOCKED`], so a sync loop can tell
// "back off and retry later" from "you handed over garbage".
host_fn!(pub host_import_file(user_data: PluginCtx; name: String, bytes: Vec<u8>) -> String {
    let ud = user_data.get()?;
    let mut ctx = ud.lock().map_err(|e| extism::Error::msg(format!("plugin state lock poisoned: {e}")))?;
    ctx.require(&Permission::ImportFiles)?;
    let result = import_file(&mut ctx, &name, &bytes).map_err(extism::Error::msg)?;
    ctx.imported += result.imported + result.monitoring_files;
    ctx.imported_activities += result.imported;
    Ok(serde_json::to_string(&result)?)
});

// One brokered HTTP request. The host follows redirects itself (as many
// as the plugin's `max_redirects` allows, 10 at most) — every hop checked
// against the plugin's `net:host=` list, the invocation's cookie jar
// reading every hop's Set-Cookie and lending its cookies to the next —
// and returns the final response's body. Its status, URL, headers and
// the hops taken are read with `host_http_meta` right after: the
// two-call shape of Extism's own HTTP, so a plugin ports with a local
// change. A refused hop and a bad request trap. So does a transport
// failure (timeout, no connection, spent budget…) unless the request says
// `"errors": "value"`: then it is an empty body, and `host_http_meta`
// tells the failure (#335).
host_fn!(pub host_http(user_data: PluginCtx; req: String, body: Vec<u8>) -> Vec<u8> {
    let ud = user_data.get()?;
    let mut ctx = ud.lock().map_err(|e| extism::Error::msg(format!("plugin state lock poisoned: {e}")))?;
    let allowed = ctx.network_hosts();
    if allowed.is_empty() {
        return Err(extism::Error::msg(format!("plugin {} lacks permission net:host=<host>", ctx.plugin_id)));
    }
    net::fetch(&mut ctx.net, &allowed, &req, &body).map_err(|e| extism::Error::msg(format!("host_http: {e}")))
});

// `{status, url, headers: [[name, value], …], hops: [{status, url,
// location}, …]}` of the last `host_http` response of this invocation;
// headers as pairs, so a repeated one (five Set-Cookie of a login)
// survives. `{error: {kind, message}, hops}` when that request failed and
// asked for failures as values. An error before any request.
host_fn!(pub host_http_meta(user_data: PluginCtx;) -> String {
    let ud = user_data.get()?;
    let ctx = ud.lock().map_err(|e| extism::Error::msg(format!("plugin state lock poisoned: {e}")))?;
    http_meta(&ctx.net)
});

/// What `host_http_meta` answers: the last request's failure, when it was
/// handed back as a value, else its response.
fn http_meta(net: &NetState) -> Result<String, extism::Error> {
    if let Some(failed) = &net.failed {
        return Ok(serde_json::to_string(failed)?);
    }
    let meta = net.last.as_ref().ok_or_else(|| extism::Error::msg("host_http_meta: no response yet — call host_http first"))?;
    Ok(serde_json::to_string(meta)?)
}

/// What `host_now` answers: the UTC time, as RFC 3339 with milliseconds and
/// as milliseconds since the epoch. No permission (#333): UTC is the same
/// everywhere, so it does not say where the user is. A plugin can still log
/// when it runs, but it can take that out only through its `net:host=`
/// hosts, whose responses carry a `Date` anyway.
fn now_json(at: chrono::DateTime<chrono::Utc>) -> String {
    serde_json::json!({
        "utc": at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "unix_ms": at.timestamp_millis(),
    })
    .to_string()
}

/// What `host_local_now` answers: the user's date and time where they are,
/// and how far that is from UTC in seconds (east positive) — "today" for a
/// sync, and a hint of where the user lives, so `read:timezone` (#333).
fn local_now_json(at: chrono::DateTime<chrono::FixedOffset>) -> String {
    serde_json::json!({
        "local_date": at.format("%Y-%m-%d").to_string(),
        "local_time": at.format("%H:%M:%S").to_string(),
        "utc_offset_s": at.offset().local_minus_utc(),
        // The same moment, so a plugin needing both has one.
        "unix_ms": at.timestamp_millis(),
    })
    .to_string()
}

/// Every host function, with its shape (arguments, results): the one list
/// both a plugin's ordinary run and a device event register from, so the two
/// can never disagree (a device plugin refuses all but `host_random`).
pub const HOST_FUNCTIONS: [(&str, usize, usize); 14] = [
    ("host_query", 1, 1),
    ("host_data_set", 1, 1),
    ("host_data_get", 1, 1),
    ("host_kv_set", 1, 1),
    ("host_kv_get", 1, 1),
    ("host_import_file", 2, 1),
    ("host_set_activity_gear", 1, 1),
    ("host_http", 2, 1),
    ("host_http_meta", 0, 1),
    ("host_secret_set", 1, 1),
    ("host_secret_get", 1, 1),
    ("host_now", 0, 1),
    ("host_local_now", 0, 1),
    ("host_random", 1, 1),
];

/// Register host function `name` with its shape from [`HOST_FUNCTIONS`]. A
/// name missing from the table gets no arguments and no results, so a
/// plugin importing it fails to load: the table is the truth.
pub fn with_host<'a, T: 'static, F>(builder: PluginBuilder<'a>, name: &'static str, ud: UserData<T>, f: F) -> PluginBuilder<'a>
where
    F: 'static + Fn(&mut CurrentPlugin, &[Val], &mut [Val], UserData<T>) -> Result<(), Error> + Sync + Send,
{
    let (args, results) = HOST_FUNCTIONS.iter().find(|(n, ..)| *n == name).map_or((0, 0), |&(_, a, r)| (a, r));
    builder.with_function(name, vec![PTR; args], vec![PTR; results], ud, f)
}

/// The most bytes one `host_random` call gives.
pub const RANDOM_MAX: usize = 256;

/// `host_random`: `request` is the number of bytes wanted, in decimal, at
/// most [`RANDOM_MAX`]; they come from the operating system's CSPRNG. WASI
/// is off, so this is a plugin's only randomness (a key exchange needs
/// some; ADR 0005). Random bytes reveal nothing and reach nothing: any
/// plugin may ask.
pub fn random_bytes(request: &str) -> Result<Vec<u8>, String> {
    use rand::RngCore;
    let digits = request.trim();
    let n: usize = Some(digits)
        .filter(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|d| d.parse().ok())
        .filter(|&n| n <= RANDOM_MAX)
        .ok_or_else(|| {
            // The request is the plugin's: a few characters of it are enough.
            let shown: String = request.chars().take(32).collect();
            format!("host_random takes a number of bytes from 0 to {RANDOM_MAX}, not {shown:?}")
        })?;
    let mut bytes = vec![0u8; n];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    Ok(bytes)
}

host_fn!(pub host_random(user_data: PluginCtx; request: String) -> Vec<u8> {
    let _ = user_data;
    random_bytes(&request).map_err(extism::Error::msg)
});

#[cfg(test)]
mod random_tests {
    use super::{random_bytes, RANDOM_MAX};

    #[test]
    fn host_random_gives_as_many_fresh_bytes_as_asked_within_its_cap() {
        assert_eq!(random_bytes("32").unwrap().len(), 32);
        assert_eq!(random_bytes(" 0 ").unwrap(), Vec::<u8>::new());
        assert_eq!(random_bytes("256").unwrap().len(), RANDOM_MAX);
        // Fresh each time: two draws of 32 bytes are never the same.
        assert_ne!(random_bytes("32").unwrap(), random_bytes("32").unwrap());
        assert_eq!(random_bytes("0016").unwrap().len(), 16, "leading zeros are a number still");
        for bad in ["257", "-1", "+1", "many", "", "1e3", "99999999999999999999999"] {
            assert!(random_bytes(bad).unwrap_err().contains("from 0 to 256"), "{bad:?}");
        }
        // A huge request is not repeated whole.
        let err = random_bytes(&"x".repeat(10_000)).unwrap_err();
        assert!(err.len() < 120, "{}", err.len());
    }
}

// The time in UTC: `{"utc", "unix_ms"}`. Any plugin may ask.
host_fn!(pub host_now(user_data: PluginCtx;) -> String {
    let _ = user_data;
    Ok(now_json(chrono::Utc::now()))
});

// The user's local date and time: `{"local_date", "local_time",
// "utc_offset_s", "unix_ms"}`, under `read:timezone`.
host_fn!(pub host_local_now(user_data: PluginCtx;) -> String {
    let ud = user_data.get()?;
    local_now(&ud, chrono::Local::now().fixed_offset())
});

/// `host_local_now` on the invocation's context: the permission, then the
/// user's clock at `at` (the host's local time; a test hands in its own).
fn local_now(ud: &std::sync::Mutex<PluginCtx>, at: chrono::DateTime<chrono::FixedOffset>) -> Result<String, extism::Error> {
    let ctx = ud.lock().map_err(|e| extism::Error::msg(format!("plugin state lock poisoned: {e}")))?;
    ctx.require(&Permission::ReadTimezone)?;
    Ok(local_now_json(at))
}

/// The import behind `host_import_file`, permission already checked. The
/// touched Monitor days land in `ctx.monitoring` for the runtime to finish.
pub(crate) fn import_file(ctx: &mut PluginCtx, name: &str, bytes: &[u8]) -> Result<ImportResult, String> {
    validate_import_name(name)?;
    if bytes.len() > PLUGIN_IMPORT_MAX_BYTES {
        return Err(format!(
            "{name} is {} MB — larger than the {} MB plugin import limit",
            bytes.len() / (1024 * 1024),
            PLUGIN_IMPORT_MAX_BYTES / (1024 * 1024)
        ));
    }
    let vault = ctx
        .vault
        .clone()
        .ok_or_else(|| "file import is not available in this context".to_string())?;
    // Slot first, then the gates and the key under it: nothing may re-key
    // or move the vault between reading the key and writing the file.
    let _flight = vault
        .claim_vault()
        .ok_or_else(|| format!("{VAULT_BUSY}: another vault operation is in progress"))?;
    vault.ensure_unlocked().map_err(|e| format!("{VAULT_LOCKED}: {e}"))?;
    let key = vault.activities_key()?;
    let conn = ctx.db.lock().map_err(|e| e.to_string())?;

    let mut result = ImportResult::default();
    if pipeline::is_zip(Path::new(name)) {
        // Garmin's downloads: every entry its own import, one result. The
        // archive's clock is what is left of the invocation's budget, at
        // most its own — the epoch deadline does not cut a host call.
        let left = ctx.net.deadline.map(|d| d.saturating_duration_since(std::time::Instant::now()));
        let limits = pipeline::ArchiveLimits {
            time: left.map_or(pipeline::ZIP_TIME_BUDGET, |l| l.min(pipeline::ZIP_TIME_BUDGET)),
            ..pipeline::ArchiveLimits::default()
        };
        pipeline::import_archive(&conn, &vault.vault_path(), name, bytes, key.as_ref(), &mut result, &mut ctx.monitoring, limits);
    } else {
        let outcome = pipeline::import_bytes(&conn, &vault.vault_path(), name, bytes, key.as_ref());
        result.record(name, outcome, &mut ctx.monitoring);
    }
    Ok(result)
}

/// A file name a plugin may import under: one plain path component of ASCII
/// letters, digits, '.', '-' and '_' — Garmin's "2026-09-06-18-05-31.fit",
/// "M9500000.FIT", "12345_ACTIVITY.fit.gz", "12345.zip" — starting with a
/// letter or digit, at most [`pipeline::MAX_IMPORT_NAME`] bytes, ending in an
/// extension the pipeline imports (`.fit`/`.gpx`/`.tcx`, optionally `.gz`)
/// or `.zip` (expanded by the pipeline, entry by entry). Nothing else: the
/// name becomes the raw file's `original_path` and decides its format.
pub fn validate_import_name(name: &str) -> Result<(), String> {
    pipeline::validate_bare_name(name).map_err(|e| format!("invalid import file name: {e}"))?;
    if pipeline::is_zip(Path::new(name)) {
        return Ok(());
    }
    pipeline::import_format(Path::new(name))
        .map(|_| ())
        .map_err(|e| format!("invalid import file name {name:?}: {e}"))
}

/// Marker so `UserData` is constructed consistently at call sites.
pub fn user_data(ctx: PluginCtx) -> UserData<PluginCtx> {
    UserData::new(ctx)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The monitoring query: its permission, its range, and the days in it
    /// with nothing but whether each night is complete.
    #[test]
    fn monitoring_query_tells_the_nights_and_nothing_else() {
        let db = Arc::new(std::sync::Mutex::new(crate::db::test_db()));
        {
            let conn = db.lock().unwrap();
            db::monitoring::put_day(&conn, "2026-12-01", 119);
            db::monitoring::put_day(&conn, "2026-12-02", 120);
            db::monitoring::put_day(&conn, "2026-12-04", 300);
        }
        let req = r#"{"kind":"monitoring","from":"2026-12-01","to":"2026-12-03"}"#;
        let without = PluginCtx::new(db.clone(), "com.test", vec![Permission::ReadActivities]);
        let err = query(&without, req).unwrap_err().to_string();
        assert!(err.contains("lacks permission ReadMonitoring"), "{err}");

        let ctx = PluginCtx::new(db, "com.test", vec![Permission::ReadMonitoring]);
        let days: serde_json::Value = serde_json::from_str(&query(&ctx, req).unwrap()).unwrap();
        assert_eq!(
            days,
            serde_json::json!([
                { "date": "2026-12-01", "night_complete": false },
                { "date": "2026-12-02", "night_complete": true },
            ])
        );
        // The range is compared as dates: a one-digit day is read as one.
        let short = r#"{"kind":"monitoring","from":"2026-12-1","to":"2026-12-2"}"#;
        {
            let conn = ctx.db.lock().unwrap();
            db::monitoring::put_day(&conn, "2026-12-10", 200);
        }
        let days: serde_json::Value = serde_json::from_str(&query(&ctx, short).unwrap()).unwrap();
        let dates: Vec<&str> = days.as_array().unwrap().iter().map(|d| d["date"].as_str().unwrap()).collect();
        assert_eq!(dates, ["2026-12-01", "2026-12-02"]);
        // Every other kind wants its own permission, not this one.
        for (kind, needs) in [
            (r#"{"kind":"activities"}"#, "ReadActivities"),
            (r#"{"kind":"activity","id":"a1"}"#, "ReadActivities"),
            (r#"{"kind":"gear"}"#, "ReadActivities"),
            (r#"{"kind":"dashboard"}"#, "ReadDashboard"),
        ] {
            let err = query(&ctx, kind).unwrap_err().to_string();
            assert!(err.contains(&format!("lacks permission {needs}")), "{kind}: {err}");
        }
        assert!(query(&ctx, r#"{"kind":"weather"}"#).unwrap_err().to_string().contains("unknown query kind"));
        assert!(query(&ctx, r#"{"kind":"monitoring","from":"2026-12-02"}"#).unwrap_err().to_string().contains("needs `to`"));
    }

    /// The other kinds, granted: what they answered before the move out of
    /// the macro.
    #[test]
    fn the_other_query_kinds_answer_when_granted() {
        let db = Arc::new(std::sync::Mutex::new(crate::db::test_db()));
        let ctx = PluginCtx::new(db, "com.test", vec![Permission::ReadActivities, Permission::ReadDashboard]);
        assert_eq!(query(&ctx, r#"{"kind":"activities","limit":5}"#).unwrap(), "[]");
        assert_eq!(query(&ctx, r#"{"kind":"activity","id":"none"}"#).unwrap(), "null");
        assert_eq!(query(&ctx, r#"{"kind":"gear"}"#).unwrap(), "[]");
        assert!(query(&ctx, r#"{"kind":"activity"}"#).unwrap_err().to_string().contains("needs an id"));
        let dashboard: serde_json::Value = serde_json::from_str(&query(&ctx, r#"{"kind":"dashboard"}"#).unwrap()).unwrap();
        assert!(dashboard.is_object());
    }

    /// A Monitor file's night: `n` heart-rate readings a minute apart,
    /// `from_min` minutes after a +03:00 midnight.
    fn hr_night(midnight: i64, from_min: i64, n: i64) -> crate::parser::monitoring::ParsedMonitoring {
        use crate::parser::monitoring::{ParsedMonitoring, Sample};
        ParsedMonitoring {
            device_serial: Some("dev1".into()),
            device_product: None,
            tz_offset_s: 3 * 3600,
            tz_confirmed: true,
            first_ts: Some(midnight + from_min * 60),
            last_ts: Some(midnight + (from_min + n) * 60),
            hr: (0..n).map(|i| Sample { ts: midnight + (from_min + i) * 60, value: 52.0, confidence: None }).collect(),
            stress: vec![],
            respiration: vec![],
            spo2: vec![],
            rhr: vec![],
            totals: vec![],
            intensity: vec![],
            active_minutes: vec![],
        }
    }

    /// "Sync after waking": a night computed at a 03:00 sync with too few
    /// readings, then completed by this invocation's 08:00 import. Storing
    /// does not mark a computed day pending, so only this invocation's own
    /// days can bring it up to date — the one day asked for, and none of
    /// the invocation's days outside the range.
    #[test]
    fn the_monitoring_query_sees_the_rest_of_a_night_imported_now() {
        let db = Arc::new(std::sync::Mutex::new(crate::db::test_db()));
        let midnight = 1_788_555_600; // 2026-09-05 00:00 +03:00
        {
            let conn = db.lock().unwrap();
            let early = db::monitoring::store(&conn, &hr_night(midnight, 0, 60), None).unwrap();
            db::monitoring::recompute_days(&conn, &early.days.iter().copied().collect::<Vec<_>>()).unwrap();
        }
        let mut ctx = PluginCtx::new(db.clone(), "com.test", vec![Permission::ReadMonitoring]);
        {
            let conn = db.lock().unwrap();
            for night in [hr_night(midnight, 60, 120), hr_night(midnight - 86_400, 0, 180), hr_night(midnight + 86_400, 0, 180)] {
                ctx.monitoring.days.extend(db::monitoring::store(&conn, &night, None).unwrap().days);
            }
            // The neighbours were stored, never computed: make them look computed
            // and empty, so only the batch could touch them.
            for date in ["2026-09-04", "2026-09-06"] {
                db::monitoring::put_day(&conn, date, 0);
            }
        }
        let req = r#"{"kind":"monitoring","from":"2026-09-05","to":"2026-09-05"}"#;
        let days: serde_json::Value = serde_json::from_str(&query(&ctx, req).unwrap()).unwrap();
        assert_eq!(days, serde_json::json!([{ "date": "2026-09-05", "night_complete": true }]));
        for date in ["2026-09-04", "2026-09-06"] {
            let day = &db::monitoring::get_days(&db.lock().unwrap(), date, date).unwrap()[0];
            assert_eq!(day.computed_at.as_deref(), Some("test"), "{date} is outside the range: left for the end of the invocation");
        }
    }

    /// A one-day query on a day a crash left uncomputed: the range's ends
    /// are part of it.
    #[test]
    fn the_monitoring_query_sees_a_pending_day_at_either_end() {
        let db = Arc::new(std::sync::Mutex::new(crate::db::test_db()));
        let midnight = 1_788_555_600; // 2026-09-05 00:00 +03:00
        db::monitoring::store(&db.lock().unwrap(), &hr_night(midnight, 0, 180), None).unwrap();
        let ctx = PluginCtx::new(db.clone(), "com.test", vec![Permission::ReadMonitoring]);
        let req = r#"{"kind":"monitoring","from":"2026-09-05","to":"2026-09-05"}"#;
        let days: serde_json::Value = serde_json::from_str(&query(&ctx, req).unwrap()).unwrap();
        assert_eq!(days, serde_json::json!([{ "date": "2026-09-05", "night_complete": true }]));
    }

    /// A night imported in this invocation, or left uncomputed by a crash,
    /// is answered as it is, not as "no night" (#334's acceptance: the round
    /// that synced it can tell, and so can the next).
    #[test]
    fn the_monitoring_query_sees_a_night_not_yet_computed() {
        use crate::parser::monitoring::{ParsedMonitoring, Sample};
        let night = |midnight: i64| ParsedMonitoring {
            device_serial: Some("dev1".into()),
            device_product: None,
            tz_offset_s: 3 * 3600,
            tz_confirmed: true,
            first_ts: Some(midnight),
            last_ts: Some(midnight + 6 * 3600),
            // 180 readings, one a minute from midnight to 03:00.
            hr: (0..180).map(|i| Sample { ts: midnight + i * 60, value: 52.0, confidence: None }).collect(),
            stress: vec![],
            respiration: vec![],
            spo2: vec![],
            rhr: vec![],
            totals: vec![],
            intensity: vec![],
            active_minutes: vec![],
        };
        let db = Arc::new(std::sync::Mutex::new(crate::db::test_db()));
        let mut ctx = PluginCtx::new(db.clone(), "com.test", vec![Permission::ReadMonitoring]);
        let midnight = 1_788_555_600; // 2026-09-05 00:00 +03:00
        {
            let conn = db.lock().unwrap();
            // This invocation's import: stored, its day waiting in the batch.
            let stored = db::monitoring::store(&conn, &night(midnight), None).unwrap();
            ctx.monitoring.days.extend(stored.days);
            // A crash's leftover: stored, never computed, in no batch.
            db::monitoring::store(&conn, &night(midnight + 86_400), None).unwrap();
            // Outside the range: left for its own reader.
            db::monitoring::store(&conn, &night(midnight + 3 * 86_400), None).unwrap();
        }
        let req = r#"{"kind":"monitoring","from":"2026-09-05","to":"2026-09-07"}"#;
        let days: serde_json::Value = serde_json::from_str(&query(&ctx, req).unwrap()).unwrap();
        assert_eq!(
            days,
            serde_json::json!([
                { "date": "2026-09-05", "night_complete": true },
                { "date": "2026-09-06", "night_complete": true },
            ])
        );
        let computed = |date: &str| db::monitoring::get_days(&db.lock().unwrap(), date, date).unwrap()[0].computed_at.is_some();
        assert!(!computed("2026-09-08"), "a day outside the range is not touched");
        // The invocation ends (the batch recomputes its day again); the next
        // round's answer is the same.
        let mut finished = ImportResult::default();
        std::mem::take(&mut ctx.monitoring).finish(&db.lock().unwrap(), &mut finished).unwrap();
        assert!(finished.monitoring_night);
        let again: serde_json::Value = serde_json::from_str(&query(&ctx, req).unwrap()).unwrap();
        assert_eq!(again, days);
    }

    #[test]
    fn a_monitoring_range_is_two_dates_in_order_and_at_most_a_year() {
        let range = |from, to| monitoring_range(from, to);
        assert_eq!(range(Some("2026-01-01"), Some("2026-12-31")).unwrap(), ("2026-01-01".into(), "2026-12-31".into()));
        assert_eq!(range(Some("2026-12-02"), Some("2026-12-02")).unwrap().0, "2026-12-02");
        assert!(range(Some("2025-01-01"), Some("2026-01-01")).is_ok(), "366 days, both ends counted");
        assert!(range(Some("2025-01-01"), Some("2026-01-02")).unwrap_err().contains("at most 366 days"));
        assert!(range(Some("2024-01-01"), Some("2024-12-31")).is_ok(), "a leap year is 366 days");
        assert!(range(Some("2026-12-03"), Some("2026-12-02")).unwrap_err().contains("after"));
        assert!(range(None, Some("2026-12-02")).unwrap_err().contains("needs `from`"));
        assert!(range(Some("2026-12-02"), None).unwrap_err().contains("needs `to`"));
        assert!(range(Some("2026-12-2"), Some("2026-12-02")).is_ok(), "chrono reads a one-digit day");
        assert!(range(Some("02.12.2026"), Some("2026-12-02")).unwrap_err().contains("`from` is not a YYYY-MM-DD date"));
    }

    /// The meta is the failure while there is one, else the response, and
    /// an error before any request.
    #[test]
    fn http_meta_tells_the_failure_or_the_response() {
        use crate::plugins::net::{HttpError, HttpFailure, HttpMeta};
        let mut net = NetState::default();
        assert!(http_meta(&net).unwrap_err().to_string().contains("no response yet"));
        net.last = Some(HttpMeta { status: 200, url: "https://a.example/".into(), headers: vec![], hops: vec![] });
        let v: serde_json::Value = serde_json::from_str(&http_meta(&net).unwrap()).unwrap();
        assert_eq!(v["status"], 200);
        net.last = None;
        net.failed = Some(HttpFailure { error: HttpError { kind: "timeout", message: "request to https://a.example/ timed out: x".into() }, hops: vec![] });
        let v: serde_json::Value = serde_json::from_str(&http_meta(&net).unwrap()).unwrap();
        assert_eq!(v, serde_json::json!({ "error": { "kind": "timeout", "message": "request to https://a.example/ timed out: x" }, "hops": [] }));
    }

    /// UTC for everyone, as RFC 3339 with milliseconds and as epoch ms.
    #[test]
    fn now_is_utc_in_two_forms() {
        use chrono::TimeZone;
        let at = chrono::Utc.with_ymd_and_hms(2026, 12, 2, 21, 30, 5).unwrap();
        let v: serde_json::Value = serde_json::from_str(&now_json(at)).unwrap();
        assert_eq!(v["utc"], "2026-12-02T21:30:05.000Z");
        assert_eq!(v["unix_ms"], at.timestamp_millis());
        // These two and nothing else: no offset, no zone without read:timezone.
        assert_eq!(v.as_object().unwrap().keys().collect::<Vec<_>>(), ["unix_ms", "utc"]);
    }

    /// The local date is the user's, not UTC's: around midnight they differ.
    #[test]
    fn local_now_is_the_users_day() {
        use chrono::TimeZone;
        let utc = chrono::Utc.with_ymd_and_hms(2026, 12, 2, 21, 30, 5).unwrap();
        let cases = [
            (3 * 3600, "2026-12-03", "00:30:05"),
            (-5 * 3600, "2026-12-02", "16:30:05"),
            (0, "2026-12-02", "21:30:05"),
            (5 * 3600 + 45 * 60, "2026-12-03", "03:15:05"),
            (-(9 * 3600 + 30 * 60), "2026-12-02", "12:00:05"),
        ];
        for (offset_s, date, time) in cases {
            let tz = chrono::FixedOffset::east_opt(offset_s).unwrap();
            let v: serde_json::Value = serde_json::from_str(&local_now_json(utc.with_timezone(&tz))).unwrap();
            assert_eq!(v["local_date"], date, "{offset_s} s");
            assert_eq!(v["local_time"], time, "{offset_s} s");
            assert_eq!(v["utc_offset_s"], offset_s, "{offset_s} s");
            assert_eq!(v["unix_ms"], utc.timestamp_millis(), "one moment whatever the zone");
            let keys: Vec<_> = v.as_object().unwrap().keys().collect();
            assert_eq!(keys, ["local_date", "local_time", "unix_ms", "utc_offset_s"]);
        }
    }

    /// The local clock only under read:timezone, and then the host's own.
    #[test]
    fn local_now_needs_read_timezone() {
        let db = Arc::new(std::sync::Mutex::new(crate::db::test_db()));
        let ctx = |permissions| std::sync::Mutex::new(PluginCtx::new(db.clone(), "com.test", permissions));
        use chrono::TimeZone;
        let kathmandu = chrono::FixedOffset::east_opt(5 * 3600 + 45 * 60).unwrap();
        let at = kathmandu.with_ymd_and_hms(2026, 12, 3, 0, 30, 5).unwrap();
        let err = local_now(&ctx(vec![Permission::DataOwn]), at).unwrap_err().to_string();
        assert!(err.contains("lacks permission ReadTimezone"), "{err}");
        assert!(!err.contains("2026") && !err.contains("20700"), "no time in the refusal: {err}");

        let v: serde_json::Value = serde_json::from_str(&local_now(&ctx(vec![Permission::ReadTimezone]), at).unwrap()).unwrap();
        assert_eq!(v["local_date"], "2026-12-03");
        assert_eq!(v["utc_offset_s"], 5 * 3600 + 45 * 60);

        // A context left poisoned by a panic is an error, not a panic.
        let poisoned = Arc::new(ctx(vec![Permission::ReadTimezone]));
        let holder = poisoned.clone();
        let _ = std::thread::spawn(move || {
            let _held = holder.lock().unwrap();
            panic!("poison the context");
        })
        .join();
        let err = local_now(&poisoned, at).unwrap_err().to_string();
        assert!(err.contains("plugin state lock poisoned"), "{err}");
    }

    #[test]
    fn require_permission_gates_exactly() {
        let granted = vec![Permission::ReadActivities, Permission::DataOwn];
        assert!(require_permission(&granted, &Permission::ReadActivities).is_ok());
        assert!(require_permission(&granted, &Permission::DataOwn).is_ok());
        // A held permission must not satisfy a different one.
        assert!(require_permission(&granted, &Permission::ReadDashboard).is_err());
        assert!(require_permission(&granted, &Permission::ReadHrv).is_err());
        // Empty grant denies everything.
        assert!(require_permission(&[], &Permission::ReadActivities).is_err());
    }

    #[test]
    fn validate_import_name_accepts_bare_importable_names_only() {
        for good in [
            "run.gpx",
            "M9500000.FIT",
            "2026-09-06-18-05-31.fit",
            "12345_ACTIVITY.fit.gz",
            "swim.TCX.GZ",
            "12345.zip",
            "wellness_2026-09-08.ZIP",
        ] {
            assert!(validate_import_name(good).is_ok(), "{good:?} should be accepted");
        }
        let long = format!("{}.fit", "a".repeat(pipeline::MAX_IMPORT_NAME));
        for bad in [
            "",
            "../run.gpx",
            "a/b.gpx",
            "a\\b.gpx",
            "/run.gpx",
            ".hidden.gpx",
            "a..b.gpx",
            "run",
            "run.txt",
            "run.gz",
            "x.zip.gz",
            "run.gpx\0",
            "run 1.gpx",
            "трек.gpx",
            long.as_str(),
        ] {
            assert!(validate_import_name(bad).is_err(), "{bad:?} should be rejected");
        }
    }

    // --- host_import_file ---------------------------------------------------

    use crate::state::AppState;
    use std::sync::{Arc, Mutex};

    const GPX: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="TestDevice" xmlns="http://www.topografix.com/GPX/1/1">
  <trk><name>Plugin run</name><type>Running</type><trkseg>
    <trkpt lat="55.75" lon="37.62"><ele>150.0</ele><time>2025-06-01T08:00:00Z</time></trkpt>
    <trkpt lat="55.7501" lon="37.6201"><ele>155.0</ele><time>2025-06-01T08:00:10Z</time></trkpt>
  </trkseg></trk>
</gpx>"#;

    fn fresh_vault(tag: &str) -> crate::test_support::ScratchDir {
        crate::test_support::ScratchDir::new(&format!("host_import_{tag}"))
    }

    fn app_state(vault: &Path, key: Option<[u8; 32]>) -> Arc<AppState> {
        Arc::new(AppState {
            db: Arc::new(Mutex::new(crate::db::test_db())),
            vault_path: vault.to_path_buf(),
            encryption_key: Mutex::new(key),
            watcher_handle: Mutex::new(None),
            db_locked: Mutex::new(false),
            vault_error: Mutex::new(None),
            services_started: Mutex::new(false),
            geocoding_flight: crate::state::SingleFlight::default(),
            vault_flight: crate::state::SingleFlight::default(),
        })
    }

    /// The secret gate: plain without a lock, sealed under the key with
    /// one (any scope), refused while locked, refused without a vault.
    #[test]
    fn secrets_follow_the_vault_key_and_the_lock() {
        let vault = crate::test_support::ScratchDir::new("secret_gate");
        let state = Arc::new(AppState {
            db: Arc::new(Mutex::new(crate::db::test_db())),
            vault_path: vault.to_path_buf(),
            encryption_key: Mutex::new(None),
            watcher_handle: Mutex::new(None),
            db_locked: Mutex::new(false),
            vault_error: Mutex::new(None),
            services_started: Mutex::new(false),
            geocoding_flight: crate::state::SingleFlight::default(),
            vault_flight: crate::state::SingleFlight::default(),
        });
        {
            let conn = state.db.lock().unwrap();
            crate::db::plugins::upsert_plugin(
                &conn,
                &crate::models::plugin::Plugin {
                    id: "com.test".to_string(),
                    name: "T".to_string(),
                    version: "0.1.0".to_string(),
                    author: None,
                    description: None,
                    enabled: true,
                    signed: false,
                    manifest: "{}".to_string(),
                    source: "plugins/com.test".to_string(),
                    installed_at: String::new(),
                    updated_at: String::new(),
                },
            )
            .unwrap();
        }
        let ctx = PluginCtx {
            db: state.db.clone(),
            plugin_id: "com.test".to_string(),
            permissions: vec![Permission::DataSecret],
            vault: Some(state.clone()),
            imported: 0,
            imported_activities: 0,
            gear_writes: 0,
            monitoring: MonitoringBatch::default(),
            net: NetState::default(),
        };
        let row = |name: &str| {
            let conn = state.db.lock().unwrap();
            crate::db::plugins::secret_get(&conn, "com.test", name).unwrap()
        };

        let key_seen = |ctx: &PluginCtx| with_secrets(ctx, |_, key| Ok(key.copied()));

        // Plaintext vault: no key, stored in the clear.
        assert_eq!(key_seen(&ctx).unwrap(), None);
        with_secrets(&ctx, |conn, key| secrets::set(conn, key, "com.test", "a", "plain")).unwrap();
        assert_eq!(row("a"), Some((b"plain".to_vec(), false)));

        // A vault operation in flight (a backup, an encryption toggle):
        // refused with the prefix before the key is read, nothing written.
        {
            let _busy = state.vault_flight.try_begin().unwrap();
            let err = with_secrets(&ctx, |conn, key| secrets::set(conn, key, "com.test", "x", "lost")).unwrap_err();
            assert!(err.starts_with(VAULT_BUSY), "{err}");
        }
        assert_eq!(row("x"), None);

        // Encryption on (photos only) and the key held: sealed.
        let key = [5u8; 32];
        crate::crypto::write_vault_lock(
            &vault,
            &crate::crypto::VaultLock {
                salt: "00".repeat(32),
                verifier: String::new(),
                nonce: String::new(),
                created_at: String::new(),
                scopes: crate::crypto::EncryptionScopes { activities: false, database: false, photos: true },
                disabling: None,
            },
        )
        .unwrap();
        *state.encryption_key.lock().unwrap() = Some(key);
        assert_eq!(key_seen(&ctx).unwrap(), Some(key));
        with_secrets(&ctx, |conn, key| secrets::set(conn, key, "com.test", "b", "sealed")).unwrap();
        assert!(row("b").unwrap().1);

        // Locked (lock on disk, key gone): the gate refuses with the prefix.
        *state.encryption_key.lock().unwrap() = None;
        let err = key_seen(&ctx).unwrap_err();
        assert!(err.starts_with(VAULT_LOCKED), "{err}");

        // No vault at all: not available.
        let bare = PluginCtx::new(state.db.clone(), "com.test", vec![Permission::DataSecret]);
        assert!(key_seen(&bare).unwrap_err().contains("not available"));
    }

    /// The gear host surface (#169): the registry under `read:activities`,
    /// writes under `gear:write`, both with the app's own refusals.
    #[test]
    fn gear_is_read_with_activities_and_written_with_gear_write_by_the_app_s_rules() {
        use crate::models::gear::{GearInput, GearKind};
        let db: Db = Arc::new(Mutex::new(crate::db::test_db()));
        let (road, old) = {
            let conn = db.lock().unwrap();
            let bike = |name: &str| GearInput {
                kind: GearKind::Bike,
                name: name.into(),
                brand: None,
                model: None,
                purchased_at: None,
                initial_distance_m: 0.0,
                distance_limit_m: None,
                weight_kg: None,
                notes: None,
                default_for: vec!["ride".into()],
                rules: vec![],
            };
            let road = db::gear::insert(&conn, &bike("Road")).unwrap();
            // No default on Old: one default per sport, it must stay on Road.
            let mut old = bike("Old");
            old.default_for = vec![];
            let old = db::gear::insert(&conn, &old).unwrap();
            db::gear::set_retired(&conn, &old.id, true).unwrap();
            for (id, parent) in [("a1", None), ("container", None), ("leg", Some("container"))] {
                conn.execute(
                    "INSERT INTO activity (id, start_time, sport_type, parent_id) VALUES (?1, '2026-09-01T08:00:00+03:00', 'ride', ?2)",
                    rusqlite::params![id, parent],
                )
                .unwrap();
            }
            (road, old)
        };
        let mut writer = PluginCtx::new(db.clone(), "com.test", vec![Permission::GearWrite]);
        let mut reader = PluginCtx::new(db.clone(), "com.test", vec![Permission::ReadActivities]);

        // The registry as the SDK publishes it: exactly these keys, so a
        // plugin can rely on them and nothing private rides along.
        let conn = db.lock().unwrap();
        let views: Vec<serde_json::Value> = db::gear::list(&conn).unwrap().iter().map(gear_view).collect();
        drop(conn);
        let mut keys: Vec<&str> = views[0].as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort();
        assert_eq!(keys, ["default_for", "distance_limit_m", "id", "kind", "name", "odometer_m", "retired_at", "stats"]);
        let mut stat_keys: Vec<&str> = views[0]["stats"].as_object().unwrap().keys().map(String::as_str).collect();
        stat_keys.sort();
        assert_eq!(stat_keys, ["activities", "distance_m", "duration_s", "elev_gain_m", "last_used"]);
        assert_eq!(views[0]["name"], "Road");
        assert_eq!(views[0]["default_for"], serde_json::json!(["ride"]));
        assert_eq!(views[0]["odometer_m"], serde_json::json!(0.0));
        assert!(views[1]["retired_at"].is_string(), "Old is retired");

        // Writes need gear:write; reads do not grant it.
        let req = |activity: &str, gear: Option<&str>| {
            serde_json::json!({ "activity_id": activity, "gear_id": gear }).to_string()
        };
        assert!(set_activity_gear(&mut reader, &req("a1", Some(&road.id))).unwrap_err().contains("lacks permission"));
        let out = set_activity_gear(&mut writer, &req("a1", Some(&road.id))).unwrap();
        assert_eq!(out, format!(r#"{{"activity_id":"a1","gear_id":"{}"}}"#, road.id));
        assert_eq!(writer.gear_writes, 1);
        let on = |id: &str| db::gear::gear_of_activity(&db.lock().unwrap(), id).unwrap();
        assert_eq!(on("a1").as_deref(), Some(road.id.as_str()));
        // The app's refusals, in the user's words — and no write counted.
        assert_eq!(set_activity_gear(&mut writer, &req("nope", Some(&road.id))).unwrap_err(), "Activity not found: nope");
        assert_eq!(set_activity_gear(&mut writer, &req("a1", Some("ghost"))).unwrap_err(), "Gear not found: ghost");
        assert!(set_activity_gear(&mut writer, &req("container", Some(&road.id))).unwrap_err().contains("multisport"));
        assert_eq!(on("container"), None);
        assert!(set_activity_gear(&mut writer, &req("a1", Some(&old.id))).unwrap_err().contains("Bring the gear back"));
        assert_eq!(on("a1").as_deref(), Some(road.id.as_str()), "a refusal changes nothing");
        assert_eq!(writer.gear_writes, 1);
        // A request that forgot `gear_id`, misspelled it, or sent a number
        // is refused rather than read as "take it off".
        for bad in [
            r#"{"activity_id":"a1"}"#,
            r#"{"activity_id":"a1","gearId":"x"}"#,
            r#"{"activity_id":"a1","gear_id":7}"#,
            r#"{"activity_id":"a1","gear_id":""}"#,
            r#"{"activity_id":"","gear_id":null}"#,
            r#"{"gear_id":"x"}"#,
            r#"[]"#,
            r#"not json"#,
        ] {
            assert!(set_activity_gear(&mut writer, bad).unwrap_err().starts_with("bad request"), "{bad}");
        }
        assert_eq!(on("a1").as_deref(), Some(road.id.as_str()), "nothing was taken off");
        // Taking off: an explicit null; a merged leg carries its own.
        assert!(set_activity_gear(&mut writer, &req("leg", Some(&road.id))).is_ok());
        assert_eq!(on("leg").as_deref(), Some(road.id.as_str()));
        let out = set_activity_gear(&mut writer, &req("a1", None)).unwrap();
        assert_eq!(out, r#"{"activity_id":"a1","gear_id":null}"#);
        assert_eq!(on("a1"), None);
        assert_eq!(writer.gear_writes, 3);
    }

    /// A context whose db IS the state's db, as the runtime builds it.
    fn import_ctx(state: &Arc<AppState>) -> PluginCtx {
        PluginCtx {
            db: state.db.clone(),
            plugin_id: "com.test".to_string(),
            permissions: vec![Permission::ImportFiles],
            vault: Some(state.clone()),
            imported: 0,
            imported_activities: 0,
            gear_writes: 0,
            monitoring: MonitoringBatch::default(),
            net: NetState::default(),
        }
    }

    fn count(state: &AppState, sql: &str) -> i64 {
        state.db.lock().unwrap().query_row(sql, [], |r| r.get(0)).unwrap()
    }

    fn raw_files(vault: &Path) -> Vec<String> {
        match std::fs::read_dir(vault.join("raw")) {
            Ok(rd) => rd.map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect(),
            Err(_) => Vec::new(),
        }
    }

    #[test]
    fn import_file_runs_the_drop_pipeline_on_plugin_bytes() {
        let vault = fresh_vault("gpx");
        let state = app_state(&vault, None);
        let mut ctx = import_ctx(&state);

        let r = import_file(&mut ctx, "run.gpx", GPX.as_bytes()).unwrap();
        assert_eq!((r.imported, r.skipped, r.failed.len()), (1, 0, 0));
        assert_eq!(count(&state, "SELECT COUNT(*) FROM activity"), 1);
        let original: String = state
            .db
            .lock()
            .unwrap()
            .query_row("SELECT original_path FROM raw_file", [], |r| r.get(0))
            .unwrap();
        assert_eq!(original, "run.gpx", "the bare name is the original_path, not a temp path");
        assert_eq!(raw_files(&vault).len(), 1);

        // The same bytes again: a duplicate by hash, nothing new on disk.
        let again = import_file(&mut ctx, "run-copy.gpx", GPX.as_bytes()).unwrap();
        assert_eq!((again.imported, again.skipped), (0, 1));
        assert_eq!(raw_files(&vault).len(), 1);

        // A file the pipeline refuses is a failed entry, not an error — the
        // plugin's sync loop must be able to go on with the next file.
        // A zip: every entry its own import, one result, entries named
        // under the archive; the dedup sees the entry, not the archive.
        let zip = {
            use std::io::Write;
            let mut cursor = std::io::Cursor::new(Vec::new());
            {
                let mut w = zip::ZipWriter::new(&mut cursor);
                let o: zip::write::FileOptions<'static, ()> = zip::write::FileOptions::default();
                w.start_file("run.gpx", o).unwrap();
                w.write_all(GPX.as_bytes()).unwrap();
                w.start_file("other.gpx", o).unwrap();
                w.write_all(GPX.replace("2025-06-01", "2025-06-02").as_bytes()).unwrap();
                w.start_file("readme.txt", o).unwrap();
                w.write_all(b"x").unwrap();
                w.finish().unwrap();
            }
            cursor.into_inner()
        };
        let z = import_file(&mut ctx, "12345.zip", &zip).unwrap();
        assert_eq!((z.imported, z.skipped, z.failed.len()), (1, 1, 1), "{:?}", z.failed);
        assert_eq!(z.failed[0].path, "12345.zip/readme.txt");
        assert!(import_file(&mut ctx, "junk.zip", b"nope").unwrap().failed[0].reason.starts_with("Not a zip"));

        let bad = import_file(&mut ctx, "broken.gpx", b"<gpx>not really").unwrap();
        assert_eq!(bad.failed.len(), 1);
        assert_eq!(bad.failed[0].path, "broken.gpx");
        assert_eq!(count(&state, "SELECT COUNT(*) FROM activity"), 2, "run.gpx and the zip's other.gpx");

    }

    #[test]
    fn import_file_lands_monitor_files_and_recomputes_their_day() {
        use crate::parser::fit_builder::monitoring_fixture;
        let vault = fresh_vault("monitor");
        let state = app_state(&vault, None);
        // Pins the device clock to +03:00 (see the pipeline's monitoring test).
        state
            .db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO activity (id, start_time, sport_type)
                 VALUES ('a1', '2026-09-03T07:35:00+03:00', 'ride')",
                [],
            )
            .unwrap();
        let mut ctx = import_ctx(&state);
        let midnight = 1_788_555_600; // 2026-09-05 00:00 +03:00

        let r = import_file(&mut ctx, "M9500000.FIT", &monitoring_fixture(424242, midnight)).unwrap();
        // Stored and counted, but the day is NOT recomputed per call…
        assert_eq!((r.imported, r.monitoring_files, r.monitoring_days), (0, 1, 0));
        assert_eq!(r.monitoring_range, None);
        assert!(!r.monitoring_night);
        assert_eq!(count(&state, "SELECT COUNT(*) FROM monitoring_sample WHERE kind = 'hr'"), 3);
        assert_eq!(count(&state, "SELECT COUNT(*) FROM monitoring_day WHERE computed_at IS NOT NULL"), 0);
        // …it waits in the context, once per day however many files touch it.
        let r2 = import_file(&mut ctx, "M9500001.FIT", &monitoring_fixture(424243, midnight)).unwrap();
        assert_eq!(r2.monitoring_files, 1);
        assert_eq!(ctx.monitoring.days.len(), 1);

        // The runtime finishes the batch when the invocation ends.
        let mut finished = ImportResult::default();
        let batch = std::mem::take(&mut ctx.monitoring);
        batch.finish(&state.db.lock().unwrap(), &mut finished).unwrap();
        assert_eq!(finished.monitoring_days, 1);
        assert_eq!(finished.monitoring_range, Some(("2026-09-05".to_string(), "2026-09-05".to_string())));
        assert_eq!(count(&state, "SELECT COUNT(*) FROM monitoring_day WHERE computed_at IS NOT NULL"), 1);

    }

    #[test]
    fn import_file_refuses_before_touching_the_vault() {
        let vault = fresh_vault("refuse");
        let state = app_state(&vault, None);
        let mut ctx = import_ctx(&state);

        let err = import_file(&mut ctx, "../run.gpx", GPX.as_bytes()).unwrap_err();
        assert!(err.contains("invalid import file name"), "got: {err}");
        let err = import_file(&mut ctx, "run.txt", GPX.as_bytes()).unwrap_err();
        assert!(err.contains("Unsupported format"), "got: {err}");

        let huge = vec![0u8; PLUGIN_IMPORT_MAX_BYTES + 1];
        let err = import_file(&mut ctx, "huge.fit", &huge).unwrap_err();
        assert!(err.contains("plugin import limit"), "got: {err}");

        // No vault in the context (a runtime that cannot import).
        let mut no_vault = PluginCtx::new(state.db.clone(), "com.test", vec![Permission::ImportFiles]);
        let err = import_file(&mut no_vault, "run.gpx", GPX.as_bytes()).unwrap_err();
        assert!(err.contains("not available"), "got: {err}");

        // A backup/restore/relocation in flight.
        {
            let _running = state.vault_flight.try_begin().unwrap();
            let err = import_file(&mut ctx, "run.gpx", GPX.as_bytes()).unwrap_err();
            assert!(err.starts_with(VAULT_BUSY), "got: {err}");
        }

        // LOCKED vault: lock on disk, no key in memory.
        let lock = crate::crypto::VaultLock {
            salt: String::new(),
            verifier: String::new(),
            nonce: String::new(),
            created_at: String::new(),
            scopes: crate::crypto::EncryptionScopes { activities: true, database: false, photos: false },
            disabling: None,
        };
        crate::crypto::write_vault_lock(&vault, &lock).unwrap();
        let err = import_file(&mut ctx, "run.gpx", GPX.as_bytes()).unwrap_err();
        assert!(err.starts_with(VAULT_LOCKED), "got: {err}");
        // The app's coded refusal reaches the plugin as its English words (#236).
        assert_eq!(err, format!("{VAULT_LOCKED}: The vault is locked — unlock it first"));

        assert_eq!(count(&state, "SELECT COUNT(*) FROM activity"), 0);
        assert_eq!(count(&state, "SELECT COUNT(*) FROM raw_file"), 0);
        assert!(raw_files(&vault).is_empty(), "nothing may reach raw/");
        assert!(state.vault_flight.try_begin().is_some(), "the slot is released after a refusal");

    }

    #[test]
    fn import_file_encrypts_under_the_activities_scope_only() {
        let key = [9u8; 32];
        let lock_with = |activities: bool| crate::crypto::VaultLock {
            salt: String::new(),
            verifier: String::new(),
            nonce: String::new(),
            created_at: String::new(),
            scopes: crate::crypto::EncryptionScopes { activities, database: false, photos: !activities },
            disabling: None,
        };

        let vault = fresh_vault("enc");
        crate::crypto::write_vault_lock(&vault, &lock_with(true)).unwrap();
        let state = app_state(&vault, Some(key));
        let r = import_file(&mut import_ctx(&state), "run.gpx", GPX.as_bytes()).unwrap();
        assert_eq!(r.imported, 1);
        let files = raw_files(&vault);
        assert!(files.iter().all(|f| f.ends_with(".enc")), "encrypted: {files:?}");

        // Key in memory but the activities scope off: plaintext, or the file
        // would be stranded as ciphertext after the scope is disabled.
        let vault = fresh_vault("scope_off");
        crate::crypto::write_vault_lock(&vault, &lock_with(false)).unwrap();
        let state = app_state(&vault, Some(key));
        let r = import_file(&mut import_ctx(&state), "run.gpx", GPX.as_bytes()).unwrap();
        assert_eq!(r.imported, 1);
        let files = raw_files(&vault);
        assert!(files.iter().all(|f| f.ends_with(".gpx")), "plaintext: {files:?}");
    }

    #[test]
    fn rows_as_json_array_builds_and_rejects_bad_json() {
        let ok = rows_as_json_array(&[r#"{"a":1}"#.to_string(), "2".to_string()]).unwrap();
        assert_eq!(ok, r#"[{"a":1},2]"#);
        // A corrupt stored row must error, not panic or emit broken JSON.
        assert!(rows_as_json_array(&["not json".to_string()]).is_err());
    }
}
