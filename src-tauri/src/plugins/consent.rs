//! What the user agreed to when they turned a plugin on (#336, #340).
//!
//! A permission the app does not know is shown as its raw string and grants
//! nothing. A later version of the app may learn it — and the plugin would
//! hold it without anyone having agreed to what it now does. So turning a
//! plugin on records the permissions this version knows, and before a plugin
//! runs or is listed, the ones the app knows now are held against that
//! record: any newly known one turns the plugin off, and is marked on its
//! card until the user turns it on again.
//!
//! Both records live in the app's settings, not in the plugin's own store,
//! which the plugin could write. So does a third: the plugins turned off
//! that way the user has not been told of yet (#347), taken once.

use rusqlite::Connection;

use crate::db;
use crate::models::plugin::{Permission, Plugin, PluginManifest};

/// The known permissions a plugin was turned on with.
const AGREED: &str = "plugin.agreed.";
/// The permissions marked "new" on a plugin's card, until it is turned on.
const NEW: &str = "plugin.new_permissions.";
/// What [`check`] turned a plugin off for, until the user is told (#347).
const NOTICE: &str = "plugin.turned_off.";

/// The permissions of `manifest`, as written (trimmed); none for a manifest
/// that does not read.
fn declared(manifest: &str) -> Vec<String> {
    serde_json::from_str::<PluginManifest>(manifest)
        .map(|m| m.permissions)
        .unwrap_or_default()
        .into_iter()
        .map(|raw| raw.trim().to_string())
        .collect()
}

/// The permissions of `manifest` this version of the app knows.
fn known(manifest: &str) -> Vec<String> {
    declared(manifest).into_iter().filter(|p| !matches!(Permission::parse(p), Permission::Unknown(_))).collect()
}

fn list(conn: &Connection, key: &str) -> Result<Option<Vec<String>>, String> {
    let raw = db::settings::get_setting(conn, key).map_err(|e| e.to_string())?;
    Ok(raw.map(|s| serde_json::from_str(&s).unwrap_or_default()))
}

fn put(conn: &Connection, key: &str, values: &[String]) -> Result<(), String> {
    let json = serde_json::to_string(values).map_err(|e| e.to_string())?;
    db::settings::set_setting(conn, key, &json).map_err(|e| e.to_string())
}

/// Turn a plugin on or off. On, what it holds now is what the user agreed
/// to, and nothing on its card is new any more; off, the record stays.
pub fn set_enabled(conn: &Connection, id: &str, enabled: bool) -> Result<(), String> {
    // A plugin that breaks the device rules (ADR 0005; one installed before
    // the app knew them) is not turned on: it could not run anyway.
    if enabled {
        let stored = db::plugins::get_plugin(conn, id).map_err(|e| e.to_string())?;
        let manifest = stored.and_then(|p| serde_json::from_str::<PluginManifest>(&p.manifest).ok());
        manifest.map_or(Ok(()), |m| m.validate_devices())?;
    }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    db::plugins::set_enabled(&tx, id, enabled).map_err(|e| e.to_string())?;
    if let Some(plugin) = db::plugins::get_plugin(&tx, id).map_err(|e| e.to_string())?.filter(|_| enabled) {
        put(&tx, &format!("{AGREED}{id}"), &known(&plugin.manifest))?;
        for key in [NEW, NOTICE] {
            db::settings::delete_setting(&tx, &format!("{key}{id}")).map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())
}

/// The permissions marked "new" on the plugin's card, as its manifest
/// writes them; a mark its manifest no longer asks for is not shown.
pub fn marked(conn: &Connection, plugin: &Plugin) -> Result<Vec<String>, String> {
    let marks: Vec<Permission> = list(conn, &format!("{NEW}{}", plugin.id))?
        .unwrap_or_default()
        .iter()
        .map(|m| Permission::parse(m))
        .collect();
    Ok(declared(&plugin.manifest).into_iter().filter(|p| marks.contains(&Permission::parse(p))).collect())
}

/// Add `added` to the permissions listed under `key`, once each.
fn add_to(conn: &Connection, key: &str, added: &[String]) -> Result<(), String> {
    let mut listed = list(conn, key)?.unwrap_or_default();
    for p in added {
        if !listed.iter().any(|m| Permission::parse(m) == Permission::parse(p)) {
            listed.push(p.trim().to_string());
        }
    }
    put(conn, key, &listed)
}

/// Add `added` to the plugin's "new" marks; earlier ones stay until it is
/// turned on.
pub fn mark(conn: &Connection, id: &str, added: &[String]) -> Result<(), String> {
    add_to(conn, &format!("{NEW}{id}"), added)
}

/// The plugin is gone: so is what was agreed for it.
pub fn forget(conn: &Connection, id: &str) -> Result<(), String> {
    for key in [AGREED, NEW, NOTICE] {
        db::settings::delete_setting(conn, &format!("{key}{id}")).map_err(|e| e.to_string())?;
    }
    // And the device it was given: another plugin installed later under the
    // same id is not given it (#385).
    crate::plugins::devices::remember(conn, id, None, None)
}

/// Hold an enabled plugin's permissions, as this version knows them, against
/// what was agreed to: the newly known ones turn it off (here and in `plugin`)
/// and are marked, and are returned.
///
/// A plugin with no record was turned on before the app kept one — by an
/// app as old as can be, so it is taken to hold only what apps before 0.15.0
/// knew. One turned on under 0.15.0 itself, holding `read:timezone` or
/// `read:monitoring`, is turned off once more than it had to be: there is
/// no telling the two apart, and that way is the safe one.
pub fn check(conn: &Connection, plugin: &mut Plugin) -> Result<Vec<String>, String> {
    if !plugin.enabled {
        return Ok(Vec::new());
    }
    let agreed: Vec<Permission> = match list(conn, &format!("{AGREED}{}", plugin.id))? {
        Some(agreed) => agreed.iter().map(|p| Permission::parse(p)).collect(),
        None => known(&plugin.manifest)
            .iter()
            .map(|p| Permission::parse(p))
            .filter(Permission::known_before_0_15)
            .collect(),
    };
    let newly: Vec<String> =
        known(&plugin.manifest).into_iter().filter(|p| !agreed.contains(&Permission::parse(p))).collect();
    if !newly.is_empty() {
        // Off, marked and noted together: never off with nothing said why.
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        db::plugins::set_enabled(&tx, &plugin.id, false).map_err(|e| e.to_string())?;
        mark(&tx, &plugin.id, &newly)?;
        add_to(&tx, &format!("{NOTICE}{}", plugin.id), &newly)?;
        tx.commit().map_err(|e| e.to_string())?;
        plugin.enabled = false;
    }
    Ok(newly)
}

/// Every installed plugin, each [`check`]ed first, with its "new" marks —
/// what a list of plugins is read from.
pub fn listed(conn: &Connection) -> Result<Vec<(Plugin, Vec<String>)>, String> {
    let mut plugins = db::plugins::list_plugins(conn).map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(plugins.len());
    for mut plugin in plugins.drain(..) {
        check(conn, &mut plugin)?;
        let marks = marked(conn, &plugin)?;
        out.push((plugin, marks));
    }
    Ok(out)
}

/// A plugin [`check`] turned off, and what for — for the user to be told.
#[derive(Debug, PartialEq, serde::Serialize)]
pub struct TurnedOff {
    pub id: String,
    pub name: String,
    pub permissions: Vec<String>,
}

/// Check every plugin, then hand over the ones turned off for a permission
/// the user did not agree to that nobody has been told of — and forget them,
/// so each is told once (#347). Whichever list turned a plugin off first,
/// the notice waits here. One turned on again in between is not told of.
pub fn take_turned_off(conn: &Connection) -> Result<Vec<TurnedOff>, String> {
    let plugins = listed(conn)?;
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for (plugin, _) in plugins {
        let key = format!("{NOTICE}{}", plugin.id);
        let Some(permissions) = list(&tx, &key)? else { continue };
        db::settings::delete_setting(&tx, &key).map_err(|e| e.to_string())?;
        out.push(TurnedOff { id: plugin.id, name: plugin.name, permissions });
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plugin(conn: &Connection, permissions: &str, enabled: bool) -> Plugin {
        let p = Plugin {
            id: "com.p".into(),
            name: "P".into(),
            version: "1.0.0".into(),
            author: None,
            description: None,
            enabled: false,
            signed: true,
            manifest: format!(r#"{{"id":"com.p","name":"P","version":"1.0.0","permissions":[{permissions}]}}"#),
            source: "plugins/com.p".into(),
            installed_at: String::new(),
            updated_at: String::new(),
        };
        db::plugins::upsert_plugin(conn, &p).unwrap();
        db::plugins::set_enabled(conn, "com.p", enabled).unwrap();
        stored(conn)
    }

    fn stored(conn: &Connection) -> Plugin {
        db::plugins::get_plugin(conn, "com.p").unwrap().unwrap()
    }

    fn agreed(conn: &Connection) -> Option<Vec<String>> {
        list(conn, &format!("{AGREED}com.p")).unwrap()
    }

    /// Only what this version knows is agreed to; a permission it does not
    /// know is not, and is no part of the record.
    #[test]
    fn known_is_what_this_version_can_grant() {
        let manifest = r#"{"id":"x","name":"X","version":"1.0.0","permissions":[" read:timezone","write:everything","net:host=a.example.com"]}"#;
        assert_eq!(known(manifest), ["read:timezone", "net:host=a.example.com"]);
        assert!(known("not json").is_empty());
    }

    /// The case #340 is about, as it happens: turned on under 0.14, before
    /// any record, while `read:timezone` meant nothing — and now this
    /// version knows it. Off, marked, and on again only by the user.
    #[test]
    fn a_plugin_turned_on_before_the_record_does_not_get_what_0_15_learnt() {
        let conn = db::test_db();
        let mut p = plugin(&conn, r#""data:own","data:secret","read:timezone","read:monitoring","write:later""#, true);
        assert_eq!(check(&conn, &mut p).unwrap(), ["read:timezone", "read:monitoring"]);
        assert!(!p.enabled, "the caller's copy is off too");
        assert!(!stored(&conn).enabled);
        assert_eq!(marked(&conn, &p).unwrap(), ["read:timezone", "read:monitoring"]);
        assert!(agreed(&conn).is_none(), "nothing is agreed to until it is turned on");

        // Off, it is not checked again; turned on, it is agreed to.
        assert!(check(&conn, &mut p).unwrap().is_empty());
        set_enabled(&conn, "com.p", true).unwrap();
        let mut on = stored(&conn);
        assert!(on.enabled && marked(&conn, &on).unwrap().is_empty());
        assert_eq!(agreed(&conn).unwrap(), ["data:own", "data:secret", "read:timezone", "read:monitoring"]);
        assert!(check(&conn, &mut on).unwrap().is_empty());
        assert!(stored(&conn).enabled);
    }

    /// Without a record, what apps before 0.15.0 knew is kept: a sync plugin
    /// holding only those stays on, and nothing is written.
    #[test]
    fn a_plugin_holding_only_what_0_14_knew_stays_on() {
        let conn = db::test_db();
        let mut p = plugin(
            &conn,
            r#""read:activities","read:trackpoints","read:hrv","read:laps","read:dashboard","data:own","data:secret","import:files","gear:write","net:host=a.example.com""#,
            true,
        );
        assert!(check(&conn, &mut p).unwrap().is_empty());
        assert!(stored(&conn).enabled && p.enabled);
        assert!(agreed(&conn).is_none() && marked(&conn, &p).unwrap().is_empty());
    }

    /// A permission learnt since a recorded turn-on turns it off too.
    #[test]
    fn a_permission_learnt_since_the_record_turns_it_off() {
        let conn = db::test_db();
        let mut p = plugin(&conn, r#""data:own","read:monitoring""#, true);
        put(&conn, &format!("{AGREED}com.p"), &["data:own".to_string()]).unwrap();
        assert_eq!(check(&conn, &mut p).unwrap(), ["read:monitoring"]);
        assert!(!stored(&conn).enabled);
    }

    /// A plugin that breaks the device rules (installed before the app knew
    /// them) is not turned on; turning it off still works (ADR 0005).
    #[test]
    fn a_plugin_breaking_the_device_rules_is_not_turned_on() {
        let conn = db::test_db();
        plugin(&conn, r#""ble:service=1826","net:host=a.example.com""#, false);
        let err = set_enabled(&conn, "com.p", true).unwrap_err();
        assert!(err.contains("the app's own"), "{err}");
        assert!(!stored(&conn).enabled);
        plugin(&conn, r#""ble:service=fff0","net:host=a.example.com""#, false);
        assert!(set_enabled(&conn, "com.p", true).unwrap_err().contains("cannot have network access"));
        set_enabled(&conn, "com.p", false).unwrap();
        plugin(&conn, r#""ble:service=fff0","ride:input""#, false);
        set_enabled(&conn, "com.p", true).unwrap();
        assert!(stored(&conn).enabled);
    }

    /// A device permission added by an update turns the plugin off; the
    /// same service spelt another way is no new permission (#385).
    #[test]
    fn a_device_permission_is_new_but_a_respelt_service_is_not() {
        let conn = db::test_db();
        let mut p = plugin(&conn, r#""data:own","ble:service=fff0""#, true);
        put(&conn, &format!("{AGREED}com.p"), &["data:own".to_string(), "ble:service=0xFFF0".to_string()]).unwrap();
        assert!(check(&conn, &mut p).unwrap().is_empty(), "fff0 is 0xFFF0");
        assert!(stored(&conn).enabled);
        let mut more = plugin(&conn, r#""data:own","ble:service=fff0","ride:input","ble:service=fff1""#, true);
        assert_eq!(check(&conn, &mut more).unwrap(), ["ride:input", "ble:service=fff1"]);
        assert!(!stored(&conn).enabled);
    }

    /// Turning a plugin off agrees to nothing: its marks stay, and so does
    /// the record of what it was turned on with.
    #[test]
    fn turning_it_off_keeps_the_marks_and_the_record() {
        let conn = db::test_db();
        let p = plugin(&conn, r#""data:own","read:timezone""#, true);
        put(&conn, &format!("{AGREED}com.p"), &["data:own".to_string()]).unwrap();
        mark(&conn, "com.p", &["read:timezone".to_string()]).unwrap();
        set_enabled(&conn, "com.p", false).unwrap();
        assert!(!stored(&conn).enabled);
        assert_eq!(marked(&conn, &p).unwrap(), ["read:timezone"]);
        assert_eq!(agreed(&conn).unwrap(), ["data:own"]);
        // No such plugin: nothing is agreed to either.
        set_enabled(&conn, "com.none", true).unwrap();
        assert!(list(&conn, &format!("{AGREED}com.none")).unwrap().is_none());
    }

    /// Spelling does not make a permission new; marks gather once each, are
    /// shown as the manifest writes them and only while it asks for them;
    /// a plugin forgotten leaves no record.
    #[test]
    fn marks_gather_follow_the_manifest_and_are_forgotten_with_the_plugin() {
        let conn = db::test_db();
        let mut p = plugin(&conn, r#""data:own"," net:host=a.example.com","read:hrv""#, true);
        put(&conn, &format!("{AGREED}com.p"), &[" data:own ".to_string(), "net:host=a.example.com".to_string(), "read:hrv".to_string()]).unwrap();
        assert!(check(&conn, &mut p).unwrap().is_empty(), "the same, spelt otherwise");

        mark(&conn, "com.p", &["net:host=a.example.com ".to_string(), "read:monitoring".to_string()]).unwrap();
        mark(&conn, "com.p", &[" net:host=a.example.com".to_string(), "read:hrv".to_string()]).unwrap();
        assert_eq!(list(&conn, &format!("{NEW}com.p")).unwrap().unwrap(), ["net:host=a.example.com", "read:monitoring", "read:hrv"]);
        // read:monitoring is not in the manifest (a later update dropped it).
        assert_eq!(marked(&conn, &p).unwrap(), ["net:host=a.example.com", "read:hrv"]);
        crate::plugins::devices::remember(&conn, "com.p", Some("AA"), Some("Shifter")).unwrap();
        forget(&conn, "com.p").unwrap();
        assert!(marked(&conn, &p).unwrap().is_empty());
        assert!(agreed(&conn).is_none());
        // The device it was given goes too: a later plugin of the same id is
        // not given it (#385).
        assert_eq!(crate::plugins::devices::remembered(&conn, "com.p").unwrap(), None);
        assert_eq!(crate::plugins::devices::remembered_name(&conn, "com.p").unwrap(), None);
    }

    /// Off and marked are one write: a mark that cannot be written leaves the
    /// plugin on, and the list says so instead of hiding why.
    #[test]
    fn a_failed_mark_leaves_it_as_it_was() {
        let conn = db::test_db();
        let mut p = plugin(&conn, r#""read:timezone""#, true);
        conn.execute_batch(
            "CREATE TRIGGER no_marks BEFORE INSERT ON setting WHEN NEW.key LIKE 'plugin.new_permissions.%'
             BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
        )
        .unwrap();
        assert!(check(&conn, &mut p).unwrap_err().contains("disk full"));
        assert!(stored(&conn).enabled);
        assert!(listed(&conn).unwrap_err().contains("disk full"));
    }

    /// Turned off by the check, a plugin is told of once; turned off by
    /// the user, or on again before the notice was taken, it is not.
    #[test]
    fn a_plugin_turned_off_is_told_of_once() {
        let conn = db::test_db();
        let p = plugin(&conn, r#""data:own","read:timezone","read:monitoring""#, true);
        // A list read first turns it off; the notice waits for the take.
        assert_eq!(listed(&conn).unwrap()[0].1, ["read:timezone", "read:monitoring"]);
        let told = take_turned_off(&conn).unwrap();
        assert_eq!(told, [TurnedOff { id: "com.p".into(), name: "P".into(), permissions: vec!["read:timezone".into(), "read:monitoring".into()] }]);
        assert!(take_turned_off(&conn).unwrap().is_empty(), "told once");
        assert_eq!(marked(&conn, &p).unwrap(), ["read:timezone", "read:monitoring"], "the marks stay");

        // Turned on, then off by the user: nothing to tell.
        set_enabled(&conn, "com.p", true).unwrap();
        set_enabled(&conn, "com.p", false).unwrap();
        assert!(take_turned_off(&conn).unwrap().is_empty());
    }

    /// Turned on again before the notice was taken, or uninstalled, a plugin
    /// is not told of.
    #[test]
    fn a_notice_goes_when_the_plugin_is_turned_on_or_forgotten() {
        let conn = db::test_db();
        plugin(&conn, r#""read:timezone""#, true);
        listed(&conn).unwrap();
        set_enabled(&conn, "com.p", true).unwrap();
        assert!(take_turned_off(&conn).unwrap().is_empty());

        db::settings::delete_setting(&conn, &format!("{AGREED}com.p")).unwrap();
        listed(&conn).unwrap();
        forget(&conn, "com.p").unwrap();
        assert!(take_turned_off(&conn).unwrap().is_empty());
    }

    /// The take checks first: with nothing read before it, it is the one
    /// that turns the plugin off, and tells of it.
    #[test]
    fn the_take_checks_first() {
        let conn = db::test_db();
        plugin(&conn, r#""read:monitoring""#, true);
        let told = take_turned_off(&conn).unwrap();
        assert_eq!(told.len(), 1);
        assert_eq!(told[0].permissions, ["read:monitoring"]);
        assert!(!stored(&conn).enabled);
    }

    #[test]
    fn listed_checks_every_plugin_and_carries_its_marks() {
        let conn = db::test_db();
        plugin(&conn, r#""read:timezone""#, true);
        let all = listed(&conn).unwrap();
        assert_eq!(all.len(), 1);
        assert!(!all[0].0.enabled);
        assert_eq!(all[0].1, ["read:timezone"]);
    }
}
