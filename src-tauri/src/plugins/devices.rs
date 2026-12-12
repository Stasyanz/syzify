//! The device plugins a ride can use (ADR 0005, #385): which plugins they
//! are, what each may do, and the device each was last given.
//!
//! A plugin is a device plugin here only when all of it holds: it is
//! installed and enabled, it passes [`consent::check`] (nothing newly known
//! that the user did not agree to), its stored manifest still passes
//! `validate_devices`, it declares at least one `ble:service=`, and it has
//! a module. What it may do comes from its permissions alone: its services
//! from `BleService`, inputs to the ride from `RideInput`.

use std::path::{Path, PathBuf};

use rusqlite::Connection;

use crate::db;
use crate::models::plugin::{validate_entry, Permission, Plugin, PluginManifest};
use crate::plugins::consent;
use crate::trainer::ble::device_machine::uuid_value;

/// A device plugin, ready to run for a device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevicePlugin {
    pub id: String,
    pub name: String,
    /// Its `ble:service=` services, in full.
    pub services: Vec<u128>,
    /// It holds `ride:input`.
    pub can_input: bool,
    /// Its module in the vault.
    pub wasm: PathBuf,
    /// The manifest it was found with: a different one later (an update) is
    /// another plugin, and its devices leave the ride.
    pub manifest: String,
}

/// The setting that remembers the device a plugin was last given.
const DEVICE: &str = "plugin.device.";

/// `plugin` as a device plugin, if it is one (see the module's doc). It is
/// checked for consent first, which may turn it off.
fn as_device_plugin(conn: &Connection, vault: &Path, mut plugin: Plugin) -> Result<Option<DevicePlugin>, String> {
    consent::check(conn, &mut plugin)?;
    if !plugin.enabled {
        return Ok(None);
    }
    let Ok(manifest) = serde_json::from_str::<PluginManifest>(&plugin.manifest) else { return Ok(None) };
    if manifest.validate_devices().is_err() {
        return Ok(None);
    }
    let permissions = manifest.parsed_permissions();
    let services: Vec<u128> = permissions
        .iter()
        .filter_map(|p| if let Permission::BleService { uuid } = p { uuid_value(uuid) } else { None })
        .collect();
    let entry = manifest.entry.filter(|e| validate_entry(e).is_ok());
    let (false, Some(entry)) = (services.is_empty(), entry) else { return Ok(None) };
    Ok(Some(DevicePlugin {
        id: plugin.id,
        name: plugin.name,
        services,
        can_input: permissions.contains(&Permission::RideInput),
        wasm: vault.join(&plugin.source).join(entry),
        manifest: plugin.manifest,
    }))
}

/// Every device plugin the ride can use now.
pub fn list(conn: &Connection, vault: &Path) -> Result<Vec<DevicePlugin>, String> {
    let mut found = Vec::new();
    for plugin in db::plugins::list_plugins(conn).map_err(|e| e.to_string())? {
        found.extend(as_device_plugin(conn, vault, plugin)?);
    }
    Ok(found)
}

/// The device plugin `id`, if it is one the ride can use now.
pub fn find(conn: &Connection, vault: &Path, id: &str) -> Result<Option<DevicePlugin>, String> {
    match db::plugins::get_plugin(conn, id).map_err(|e| e.to_string())? {
        Some(plugin) => as_device_plugin(conn, vault, plugin),
        None => Ok(None),
    }
}

/// Whether a device plugin may still run its device.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Allowed {
    Yes,
    /// Turned off, updated, uninstalled, its consent gone: let its device go.
    No,
    /// The vault could not tell (busy, an error): the device stays, and is
    /// asked about again later.
    Unknown,
}

/// Whether the plugin `id` may still run its device: still a device plugin,
/// with the very manifest it was started with.
pub fn still_allowed(conn: &Connection, vault: &Path, id: &str, manifest: &str) -> Allowed {
    match find(conn, vault, id) {
        Ok(Some(p)) if p.manifest == manifest => Allowed::Yes,
        Ok(_) => Allowed::No,
        Err(_) => Allowed::Unknown,
    }
}

/// The device the plugin `id` was last given.
pub fn remembered(conn: &Connection, id: &str) -> Result<Option<String>, String> {
    db::settings::get_setting(conn, &format!("{DEVICE}{id}")).map_err(|e| e.to_string())
}

/// Remember the device the plugin `id` was given; None forgets it.
pub fn remember(conn: &Connection, id: &str, address: Option<&str>) -> Result<(), String> {
    let key = format!("{DEVICE}{id}");
    let done = match address {
        Some(a) => db::settings::set_setting(conn, &key, a),
        None => db::settings::delete_setting(conn, &key),
    };
    done.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SERVICE: &str = "0000fe00-0000-1000-8000-00805f9b34fb";

    fn store(conn: &Connection, id: &str, permissions: &str, entry: Option<&str>, enabled: bool) {
        let entry = entry.map_or(String::new(), |e| format!(r#","entry":"{e}""#));
        let p = Plugin {
            id: id.into(),
            name: format!("{id} name"),
            version: "1.0.0".into(),
            author: None,
            description: None,
            enabled: false,
            signed: true,
            manifest: format!(r#"{{"id":"{id}","name":"N","version":"1.0.0"{entry},"permissions":[{permissions}]}}"#),
            source: format!("plugins/{id}"),
            installed_at: String::new(),
            updated_at: String::new(),
        };
        db::plugins::upsert_plugin(conn, &p).unwrap();
        if enabled {
            consent::set_enabled(conn, id, true).unwrap();
        }
    }

    #[test]
    fn a_device_plugin_is_an_enabled_agreed_valid_one_with_a_service_and_a_module() {
        let conn = db::test_db();
        let vault = Path::new("/vault");
        store(&conn, "com.dev", &format!(r#""ble:service={SERVICE}","ride:input""#), Some("plugin.wasm"), true);
        store(&conn, "com.quiet", &format!(r#""ble:service={SERVICE}""#), Some("plugin.wasm"), true);
        store(&conn, "com.off", &format!(r#""ble:service={SERVICE}""#), Some("plugin.wasm"), false);
        store(&conn, "com.sync", r#""net:host=a.example.com""#, Some("plugin.wasm"), true);
        store(&conn, "com.nomodule", &format!(r#""ble:service={SERVICE}""#), None, true);
        store(&conn, "com.badentry", &format!(r#""ble:service={SERVICE}""#), Some("../x.wasm"), true);
        let found = list(&conn, vault).unwrap();
        let ids: Vec<&str> = found.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["com.dev", "com.quiet"]);
        let dev = &found[0];
        assert_eq!(dev.services, [uuid_value(SERVICE).unwrap()]);
        assert!(dev.can_input && !found[1].can_input);
        assert_eq!(dev.wasm, Path::new("/vault/plugins/com.dev/plugin.wasm"));
        assert_eq!(dev.name, "com.dev name");
        assert_eq!(find(&conn, vault, "com.dev").unwrap().as_ref(), Some(dev));
        assert_eq!(find(&conn, vault, "com.off").unwrap(), None);
        assert_eq!(find(&conn, vault, "com.none").unwrap(), None);
    }

    /// A stored manifest edited past the rules (a vault DB swapped), or a
    /// permission newly known that the user did not agree to: no device
    /// plugin, and the second turns the plugin off.
    #[test]
    fn a_plugin_breaking_the_rules_or_its_consent_is_none() {
        let conn = db::test_db();
        let vault = Path::new("/vault");
        store(&conn, "com.dev", &format!(r#""ble:service={SERVICE}""#), Some("plugin.wasm"), true);
        conn.execute(
            r#"UPDATE plugin SET manifest = replace(manifest, '"permissions":[', '"permissions":["net:host=a.example.com",') WHERE id = 'com.dev'"#,
            [],
        )
        .unwrap();
        // Agreed to as well (the DB edited all the way): the device rules
        // still refuse it.
        let agreed = format!(r#"["ble:service={SERVICE}","net:host=a.example.com"]"#);
        crate::db::settings::set_setting(&conn, "plugin.agreed.com.dev", &agreed).unwrap();
        assert_eq!(find(&conn, vault, "com.dev").unwrap(), None, "a device and the network: not run");
        assert!(db::plugins::get_plugin(&conn, "com.dev").unwrap().unwrap().enabled, "by the device rules, not by consent");
        let conn = db::test_db();
        store(&conn, "com.dev", &format!(r#""ble:service={SERVICE}""#), Some("plugin.wasm"), true);
        crate::db::settings::set_setting(&conn, "plugin.agreed.com.dev", "[]").unwrap();
        assert_eq!(find(&conn, vault, "com.dev").unwrap(), None);
        assert!(!db::plugins::get_plugin(&conn, "com.dev").unwrap().unwrap().enabled, "turned off by consent");
        // A manifest that does not read is none either.
        let conn = db::test_db();
        store(&conn, "com.dev", &format!(r#""ble:service={SERVICE}""#), Some("plugin.wasm"), true);
        conn.execute("UPDATE plugin SET manifest = 'nope' WHERE id = 'com.dev'", []).unwrap();
        crate::db::settings::delete_setting(&conn, "plugin.agreed.com.dev").unwrap();
        assert_eq!(find(&conn, vault, "com.dev").unwrap(), None);
    }

    #[test]
    fn a_device_runs_while_its_plugin_is_the_same_and_allowed() {
        let conn = db::test_db();
        let vault = Path::new("/vault");
        store(&conn, "com.dev", &format!(r#""ble:service={SERVICE}""#), Some("plugin.wasm"), true);
        let manifest = find(&conn, vault, "com.dev").unwrap().unwrap().manifest;
        assert_eq!(still_allowed(&conn, vault, "com.dev", &manifest), Allowed::Yes);
        assert_eq!(still_allowed(&conn, vault, "com.dev", "an older manifest"), Allowed::No, "updated: another plugin");
        consent::set_enabled(&conn, "com.dev", false).unwrap();
        assert_eq!(still_allowed(&conn, vault, "com.dev", &manifest), Allowed::No, "turned off");
        assert_eq!(still_allowed(&conn, vault, "com.gone", &manifest), Allowed::No, "uninstalled");
        // The vault failing to tell: unknown, not no.
        conn.execute_batch("DROP TABLE plugin").unwrap();
        assert_eq!(still_allowed(&conn, vault, "com.dev", &manifest), Allowed::Unknown);
    }

    #[test]
    fn the_device_a_plugin_was_given_is_remembered() {
        let conn = db::test_db();
        assert_eq!(remembered(&conn, "com.dev").unwrap(), None);
        remember(&conn, "com.dev", Some("AA-BB")).unwrap();
        assert_eq!(remembered(&conn, "com.dev").unwrap().as_deref(), Some("AA-BB"));
        remember(&conn, "com.dev", None).unwrap();
        assert_eq!(remembered(&conn, "com.dev").unwrap(), None);
    }
}
