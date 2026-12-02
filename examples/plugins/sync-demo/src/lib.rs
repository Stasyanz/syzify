// SPDX-License-Identifier: MIT-0
// (Example code — copy freely into your plugin; see examples/plugins/LICENSE.)

//! Reference Syzify plugin: a `sync.source` page — the shape of a sync plugin
//! without a network. It "syncs" three steps, one per invocation, through the
//! **continue loop**: a view that carries `"continue": "sync"` tells the host
//! to show it and call the plugin again with `{action: "sync", values}` right
//! away. The cursor lives in the plugin's own key/value store (`data:own`),
//! so every round is an ordinary invocation inside the sandbox's budget and a
//! stopped loop (the host's Stop button, a closed page) resumes where it was.
//!
//! The initial render is the status only: no work, no request — the host
//! re-renders pages on its own. The work starts behind the **Sync now**
//! button. A real sync plugin does one download + `host_import_file` per
//! round (an activity, a day of wellness) and keeps its cursor the same way:
//! the cursor moves last, once the round's work is done, so a round that
//! fails is done again rather than skipped.
//!
//! When the last step is done, the plugin notes the time twice: the user's
//! own day from `host_local_now` (`read:timezone`), which is "today" for a
//! wellness sync, and the exact moment in UTC from `host_now` (no
//! permission). Both functions need app 0.15.0.
//!
//! The status then asks whether that day's night is in the vault —
//! `host_query {"kind":"monitoring"}` (`read:monitoring`, app 0.15.0) — as
//! a wellness sync does to tell the user to sync again after waking. Without
//! that permission the query fails, and with it the whole render: a host
//! function's refusal is not an error value a plugin can catch.
//!
//! Build: `cargo build --release --target wasm32-unknown-unknown`
//! then copy `target/wasm32-unknown-unknown/release/sync_demo.wasm` to `plugin.wasm`.

use extism_pdk::*;
use serde_json::{json, Value};

#[host_fn]
extern "ExtismHost" {
    fn host_kv_get(key: String) -> String;
    fn host_kv_set(request: String) -> String;
    fn host_now() -> String;
    fn host_local_now() -> String;
    fn host_query(request: String) -> String;
}

/// The status line about the night of `day`: complete, or not yet.
fn night_line(day: &str) -> FnResult<String> {
    let days: Value = serde_json::from_str(&unsafe {
        host_query(json!({ "kind": "monitoring", "from": day, "to": day }).to_string())
    }?)?;
    let complete = days.as_array().and_then(|d| d.first()).is_some_and(|d| d["night_complete"] == true);
    Ok(match complete.then_some(()) {
        Some(_) => format!("Night of {day}: complete."),
        None => format!("No complete night for {day} in the vault yet: sync the watch after waking."),
    })
}

const STEPS: u32 = 3;

fn cursor() -> u32 {
    unsafe { host_kv_get("cursor".to_string()) }
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0)
}

fn kv_set(key: &str, value: &str) -> FnResult<()> {
    unsafe { host_kv_set(json!({ "key": key, "value": value }).to_string()) }?;
    Ok(())
}

/// When the sync finished: the user's day and offset, and the UTC moment.
fn finished_at() -> FnResult<Value> {
    let local: Value = serde_json::from_str(&unsafe { host_local_now() }?)?;
    let utc: Value = serde_json::from_str(&unsafe { host_now() }?)?;
    let field = |v: &Value, k: &str| v.get(k).cloned().ok_or_else(|| Error::msg(format!("the host's clock has no {k}")));
    Ok(json!({
        "day": field(&local, "local_date")?,
        "offset_s": field(&local, "utc_offset_s")?,
        "at": field(&utc, "utc")?,
    }))
}

#[plugin_fn]
pub fn sync_source(input: String) -> FnResult<String> {
    let ctx: Value = serde_json::from_str(&input).unwrap_or_else(|_| json!({}));
    let done = cursor();
    let spec = match ctx["action"].as_str().unwrap_or("") {
        // One step per invocation, then ask for the next round — until the
        // last step, which answers with the plain status (no `continue`).
        // The step's work first (here: reading the clock), the cursor last.
        "sync" if done < STEPS => {
            let n = done + 1;
            if n == STEPS {
                kv_set("finished", &finished_at()?.to_string())?;
            }
            kv_set("cursor", &n.to_string())?;
            if n < STEPS {
                json!({
                    "title": "Sync demo",
                    "continue": "sync",
                    "elements": [
                        { "type": "text", "text": format!("Syncing step {n} of {STEPS}…") },
                        { "type": "stat_grid", "stats": [{ "label": "Synced", "value": n.to_string() }] }
                    ]
                })
            } else {
                status(n)?
            }
        }
        "reset" => {
            kv_set("cursor", "0")?;
            status(0)?
        }
        _ => status(done)?,
    };
    Ok(spec.to_string())
}

fn status(done: u32) -> FnResult<Value> {
    let mut elements = vec![json!({
        "type": "text",
        "text": if done >= STEPS { "Everything is synced.".to_string() } else { format!("{done} of {STEPS} steps synced.") }
    })];
    let finished: Value = unsafe { host_kv_get("finished".to_string()) }
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null);
    if let (Some(day), Some(at), Some(offset)) = (finished["day"].as_str(), finished["at"].as_str(), finished["offset_s"].as_i64()) {
        elements.push(json!({
            "type": "text",
            "text": format!("Last synced on {day}, your local day (UTC offset {offset} s). In UTC: {at}.")
        }));
        elements.push(json!({ "type": "text", "text": night_line(day)? }));
    }
    if done < STEPS {
        elements.push(json!({ "type": "button", "label": "Sync now", "action": "sync" }));
    }
    elements.push(json!({ "type": "button", "label": "Reset", "action": "reset" }));
    Ok(json!({ "title": "Sync demo", "elements": elements }))
}
