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
/// The setting that remembers that device's name, to say which one is
/// chosen. Not a key of the other kind for any plugin: those go on with a
/// dot.
const DEVICE_NAME: &str = "plugin.deviceName.";
/// The longest name kept, in characters: a line of a card.
const NAME_MAX: usize = 64;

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

/// Startup is an explicit choice for this plugin and this device only.
const ON_LAUNCH: &str = "plugin.connectOnLaunch.";

pub fn on_launch(conn: &Connection, id: &str, address: &str) -> Result<bool, String> {
    let saved = db::settings::get_setting(conn, &format!("{ON_LAUNCH}{id}")).map_err(|e| e.to_string())?;
    Ok(saved.as_deref() == Some(address))
}

pub fn set_on_launch(conn: &Connection, id: &str, address: Option<&str>) -> Result<(), String> {
    let key = format!("{ON_LAUNCH}{id}");
    match address {
        Some(a) => db::settings::set_setting(conn, &key, a),
        None => db::settings::delete_setting(conn, &key),
    }.map_err(|e| e.to_string())
}

/// The device the plugin `id` is connected to when the app starts: the one
/// it was last given, if that very one was opted in.
#[cfg_attr(not(radios), allow(dead_code))]
pub fn launch_device(conn: &Connection, id: &str) -> Result<Option<String>, String> {
    Ok(match remembered(conn, id)? {
        Some(address) if on_launch(conn, id, &address)? => Some(address),
        _ => None,
    })
}

/// The device the plugin `id` was last given.
pub fn remembered(conn: &Connection, id: &str) -> Result<Option<String>, String> {
    db::settings::get_setting(conn, &format!("{DEVICE}{id}")).map_err(|e| e.to_string())
}

/// The name of the device the plugin `id` was last given, if it had one.
pub fn remembered_name(conn: &Connection, id: &str) -> Result<Option<String>, String> {
    db::settings::get_setting(conn, &format!("{DEVICE_NAME}{id}")).map_err(|e| e.to_string())
}

/// Remember the device the plugin `id` was given, with the name it
/// advertised; None forgets both. A device given without a name has none:
/// the name of the one before it is not left on it.
///
/// Separate writes (a plugin's removal calls this
/// inside its own): the old name goes first, so whichever write fails, no
/// device is left under another's name. At worst one is left without.
pub fn remember(conn: &Connection, id: &str, address: Option<&str>, name: Option<&str>) -> Result<(), String> {
    if address.is_none() || remembered(conn, id)?.as_deref() != address {
        set_on_launch(conn, id, None)?;
    }
    let (key, name_key) = (format!("{DEVICE}{id}"), format!("{DEVICE_NAME}{id}"));
    let name = address.and(name).map(tidy_name).filter(|n| !n.is_empty());
    let unnamed = db::settings::delete_setting(conn, &name_key);
    let kept = unnamed.and_then(|()| match address {
        Some(a) => db::settings::set_setting(conn, &key, a),
        None => db::settings::delete_setting(conn, &key),
    });
    let named = kept.and_then(|()| name.map_or(Ok(()), |n| db::settings::set_setting(conn, &name_key, &n)));
    named.map_err(|e| e.to_string())
}

/// A device's name as it is kept. It comes off the air, from anyone near:
/// without control characters, the marks that turn a line about or hide in
/// it, and the spaces at its ends, and no longer than a card's line.
fn tidy_name(name: &str) -> String {
    let shown: String = name.chars().filter(|&c| !c.is_control() && !unseen(c)).collect();
    shown.trim().chars().take(NAME_MAX).collect()
}

/// A character that shows nothing and changes how its line reads: the
/// direction marks, overrides and isolates, the soft hyphen, the
/// zero-width space and word joiner, the line and paragraph separators,
/// the byte order mark. (The zero-width joiners stay: emoji are made with
/// them.)
fn unseen(c: char) -> bool {
    matches!(c, '\u{00AD}' | '\u{061C}' | '\u{180E}' | '\u{200B}' | '\u{200E}' | '\u{200F}' | '\u{2028}'..='\u{202E}' | '\u{2060}'..='\u{2069}' | '\u{FEFF}')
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
    fn launch_permission_belongs_only_to_the_saved_device() {
        let conn = db::test_db();
        let id = "com.remote";
        assert_eq!(launch_device(&conn, id).unwrap(), None, "no device, none to connect");
        remember(&conn, id, Some("AA"), None).unwrap();
        assert!(!on_launch(&conn, id, "AA").unwrap());
        assert_eq!(launch_device(&conn, id).unwrap(), None, "a saved device is not connected unasked");
        set_on_launch(&conn, id, Some("AA")).unwrap();
        remember(&conn, id, Some("AA"), Some("Renamed")).unwrap();
        assert!(on_launch(&conn, id, "AA").unwrap());
        assert_eq!(launch_device(&conn, id).unwrap().as_deref(), Some("AA"));
        assert!(!on_launch(&conn, id, "BB").unwrap());
        assert!(!on_launch(&conn, "com.other", "AA").unwrap());
        assert_eq!(launch_device(&conn, "com.other").unwrap(), None);
        remember(&conn, id, Some("BB"), None).unwrap();
        assert!(!on_launch(&conn, id, "AA").unwrap());
        assert!(!on_launch(&conn, id, "BB").unwrap());
        assert_eq!(launch_device(&conn, id).unwrap(), None, "another device was not opted in");
        // An opt-in left behind for a device that is no longer the saved one counts for nothing.
        set_on_launch(&conn, id, Some("AA")).unwrap();
        assert_eq!(launch_device(&conn, id).unwrap(), None);
        set_on_launch(&conn, id, Some("BB")).unwrap();
        remember(&conn, id, None, None).unwrap();
        assert!(!on_launch(&conn, id, "BB").unwrap(), "forgetting the device forgets the opt-in");
    }

    #[test]
    fn the_device_a_plugin_was_given_is_remembered() {
        let conn = db::test_db();
        let kept = |id: &str| (remembered(&conn, id).unwrap(), remembered_name(&conn, id).unwrap());
        let some = |s: &str| Some(s.to_string());
        assert_eq!(kept("com.dev"), (None, None));
        remember(&conn, "com.dev", Some("AA-BB"), Some("Shifter R")).unwrap();
        assert_eq!(kept("com.dev"), (some("AA-BB"), some("Shifter R")));
        // Another device, which said no name: the first one's name is not left on it.
        remember(&conn, "com.dev", Some("CC-DD"), None).unwrap();
        assert_eq!(kept("com.dev"), (some("CC-DD"), None));
        // A name off the air is tidied: no control characters, no spaces at the ends, a card's line at most.
        remember(&conn, "com.dev", Some("CC-DD"), Some("  Shifter\u{0}\n L\t ")).unwrap();
        assert_eq!(kept("com.dev").1, some("Shifter L"));
        remember(&conn, "com.dev", Some("CC-DD"), Some(&"é".repeat(NAME_MAX + 9))).unwrap();
        assert_eq!(kept("com.dev").1, some(&"é".repeat(NAME_MAX)));
        // And none of the marks that turn a line about or hide in it; an emoji's joiner stays.
        remember(&conn, "com.dev", Some("CC-DD"), Some("\u{202E}Shifter\u{200B}\u{2066} L\u{2069}\u{2028}\u{FEFF} \u{1F468}\u{200D}\u{1F469}")).unwrap();
        assert_eq!(kept("com.dev").1, some("Shifter L \u{1F468}\u{200D}\u{1F469}"));
        // Each of them by itself, and the characters next to each range are kept.
        for hidden in ['\u{00AD}', '\u{061C}', '\u{180E}', '\u{200B}', '\u{200E}', '\u{200F}', '\u{2028}', '\u{202E}', '\u{2060}', '\u{2069}', '\u{FEFF}'] {
            remember(&conn, "com.dev", Some("CC-DD"), Some(&format!("Shi{hidden}fter"))).unwrap();
            assert_eq!(kept("com.dev").1, some("Shifter"), "{:04X}", hidden as u32);
        }
        for shown in ['\u{00AE}', '\u{200C}', '\u{200D}', '\u{2027}', '\u{202F}', '\u{205F}', '\u{206A}'] {
            remember(&conn, "com.dev", Some("CC-DD"), Some(&format!("Shi{shown}fter"))).unwrap();
            assert_eq!(kept("com.dev").1, some(&format!("Shi{shown}fter")), "{:04X}", shown as u32);
        }
        // Nothing left of it is no name.
        remember(&conn, "com.dev", Some("CC-DD"), Some(" \n\u{200F} ")).unwrap();
        assert_eq!(kept("com.dev"), (some("CC-DD"), None));
        // One plugin's name is no other's device, whatever the other is called.
        remember(&conn, "com.dev", Some("CC-DD"), Some("Shifter R")).unwrap();
        for other in ["Name.com.dev", "name.com.dev", "com.dev.name"] {
            assert_eq!(kept(other), (None, None));
        }
        // Forgotten: both, and a name is not kept for no device.
        remember(&conn, "com.dev", None, Some("Shifter R")).unwrap();
        assert_eq!(kept("com.dev"), (None, None));
        // A write failing part of the way: said, and no device is left under another's name.
        let failing = |keys: &str| format!("CREATE TRIGGER failing BEFORE INSERT ON setting WHEN NEW.key LIKE '{keys}%' BEGIN SELECT RAISE(ABORT, 'no'); END;");
        remember(&conn, "com.dev", Some("AA-BB"), Some("Shifter R")).unwrap();
        // The name's: the new device is kept, without a name.
        conn.execute_batch(&failing(DEVICE_NAME)).unwrap();
        assert!(remember(&conn, "com.dev", Some("EE-FF"), Some("Shifter L")).is_err());
        assert_eq!(kept("com.dev"), (some("EE-FF"), None));
        conn.execute_batch("DROP TRIGGER failing").unwrap();
        // The address's: the device before it stays, and its name is not known any more.
        remember(&conn, "com.dev", Some("AA-BB"), Some("Shifter R")).unwrap();
        conn.execute_batch(&failing(DEVICE)).unwrap();
        assert!(remember(&conn, "com.dev", Some("EE-FF"), Some("Shifter L")).is_err());
        assert_eq!(kept("com.dev"), (some("AA-BB"), None));
        conn.execute_batch("DROP TRIGGER failing").unwrap();
        // The vault failing is said, for either of the two.
        conn.execute_batch("DROP TABLE setting").unwrap();
        assert!(remember(&conn, "com.dev", Some("AA-BB"), Some("Shifter R")).is_err());
        assert!(remember(&conn, "com.dev", None, None).is_err());
        assert!(remembered_name(&conn, "com.dev").is_err());
    }
}
