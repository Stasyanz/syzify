//! Plugin install flow: validate + verify, copy into the vault, register.
//! Kept out of the command layer so the Tauri commands stay thin.

use std::path::Path;

use crate::db;
use crate::models::plugin::{Permission, Plugin, PluginManifest};
use crate::plugins::{package, wasm};
use crate::state::AppState;

/// Current host app version, used for plugin compatibility checks.
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

/// What an install did: the stored plugin, and — for an update — the
/// permissions its new manifest asks for that the installed one did not.
/// An update with any of those is left turned off (#336).
#[derive(Debug)]
pub struct Installed {
    pub plugin: Plugin,
    pub new_permissions: Vec<String>,
}

/// Install (or upgrade) a plugin by sideloading a `plugin.json` the user picked.
/// The manifest and its WASM module are copied into `vault/plugins/<id>/` so the
/// plugin is self-contained, included in backups, and survives a vault move.
pub fn from_file(state: &AppState, path: &str) -> Result<Installed, String> {
    let manifest_json =
        std::fs::read_to_string(path).map_err(|e| format!("Failed to read {path}: {e}"))?;
    let manifest = PluginManifest::parse_and_validate(&manifest_json, APP_VERSION)?;
    check_replace_allowed(state, &manifest.id, false, None)?;

    // The module is read and checked before anything is written: one that
    // runs code at start-up could never run (#392).
    let module = match &manifest.entry {
        Some(entry) => {
            let src_dir = Path::new(path).parent().unwrap_or_else(|| Path::new("."));
            let bytes = wasm::read_module(&src_dir.join(entry)).map_err(|e| format!("Failed to read plugin module {entry}: {e}"))?;
            wasm::refuse_start_up(&bytes).map_err(|e| format!("Plugin module {entry} cannot run: {e}"))?;
            Some((entry, bytes))
        }
        None => None,
    };
    let vault_dir = write_into_vault(state, &manifest.id, &manifest_json)?;
    if let Some((entry, bytes)) = module {
        std::fs::write(vault_dir.join(entry), bytes).map_err(|e| format!("Failed to copy plugin module {entry}: {e}"))?;
    }
    register(state, manifest_json, format!("plugins/{}", manifest.id), false)
}

/// Install (or upgrade) from a signed `.syzify-ext` package: verify the Ed25519
/// signature, enforce trust-on-first-use, then write contents into the vault.
pub fn from_package(state: &AppState, path: &str) -> Result<Installed, String> {
    let pkg = package::open_package(Path::new(path))?;
    let manifest = PluginManifest::parse_and_validate(&pkg.manifest_json, APP_VERSION)?;
    let public_key = manifest
        .public_key
        .clone()
        .ok_or_else(|| "package manifest has no publicKey".to_string())?;

    package::verify(&pkg.manifest_json, &pkg.wasm, &pkg.signature_hex, &public_key)?;
    wasm::refuse_start_up(&pkg.wasm).map_err(|e| format!("Plugin module cannot run: {e}"))?;
    // Run before touching the filesystem so a rejected upgrade can't corrupt files.
    check_replace_allowed(state, &manifest.id, true, Some(&public_key))?;

    let vault_dir = write_into_vault(state, &manifest.id, &pkg.manifest_json)?;
    let entry = manifest.entry.as_deref().unwrap_or("plugin.wasm");
    std::fs::write(vault_dir.join(entry), &pkg.wasm)
        .map_err(|e| format!("Failed to write plugin module: {e}"))?;
    register(state, pkg.manifest_json, format!("plugins/{}", manifest.id), true)
}

/// Create `vault/plugins/<id>/` and write the manifest copy; returns the dir.
/// `id` is already validated by `parse_and_validate`, so it is a safe segment.
fn write_into_vault(state: &AppState, id: &str, manifest_json: &str) -> Result<std::path::PathBuf, String> {
    let vault_dir = state.vault_path.join("plugins").join(id);
    std::fs::create_dir_all(&vault_dir).map_err(|e| format!("Failed to create plugins/{id}: {e}"))?;
    std::fs::write(vault_dir.join("plugin.json"), manifest_json)
        .map_err(|e| format!("Failed to write manifest: {e}"))?;
    Ok(vault_dir)
}

/// Decide whether installing `id` may replace an already-installed plugin.
/// Blocks author/trust hijacking: you can't silently overwrite a plugin with a
/// different author key, turn an unsigned plugin into a signed one, or replace a
/// signed plugin with an unsigned build. The user must uninstall first. Ok for a
/// fresh install, a same-key signed upgrade, or an unsigned→unsigned reinstall.
fn check_replace_allowed(
    state: &AppState,
    id: &str,
    new_signed: bool,
    new_key: Option<&str>,
) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let Some(existing) = db::plugins::get_plugin(&conn, id).map_err(|e| e.to_string())? else {
        return Ok(()); // fresh install
    };
    let prev_key = serde_json::from_str::<PluginManifest>(&existing.manifest)
        .ok()
        .and_then(|m| m.public_key);

    let allowed = if existing.signed {
        // Replacing a signed plugin: only a signed package from the same key.
        new_signed && new_key.is_some() && prev_key.as_deref() == new_key
    } else {
        // Replacing an unsigned dev sideload: only with another unsigned sideload.
        !new_signed
    };

    if allowed {
        Ok(())
    } else {
        Err(format!(
            "'{id}' is already installed by a different author or trust level — uninstall it first"
        ))
    }
}

/// Persist a plugin record (disabled by default) and return the stored row.
/// Reinstalling keeps the previous enabled state — unless the new manifest
/// asks for a permission the installed one did not: the user agreed to what
/// they saw when they turned it on, not to more, so it is turned off until
/// they turn it on again with the new list in front of them (#336).
fn register(
    state: &AppState,
    manifest_json: String,
    source: String,
    signed: bool,
) -> Result<Installed, String> {
    let manifest = PluginManifest::parse_and_validate(&manifest_json, APP_VERSION)?;
    let record = Plugin {
        id: manifest.id.clone(),
        name: manifest.name.clone(),
        version: manifest.version.clone(),
        author: manifest.author.clone(),
        description: manifest.description.clone(),
        enabled: false,
        signed,
        manifest: manifest_json,
        source,
        installed_at: String::new(),
        updated_at: String::new(),
    };
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    // One transaction: a new manifest must never be stored still enabled
    // because turning it off failed — that is the very grant #336 stops.
    let conn = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let previous = db::plugins::get_plugin(&conn, &manifest.id).map_err(|e| e.to_string())?;
    let replacing = previous.is_some();
    let new_permissions = match &previous {
        Some(prev) => added_permissions(&prev.manifest, &manifest.permissions),
        None => Vec::new(),
    };
    db::plugins::upsert_plugin(&conn, &record).map_err(|e| e.to_string())?;
    if !new_permissions.is_empty() {
        db::plugins::set_enabled(&conn, &manifest.id, false).map_err(|e| e.to_string())?;
        // Marked on the card until it is turned on, with any earlier marks.
        crate::plugins::consent::mark(&conn, &manifest.id, &new_permissions)?;
    }
    // Tokens do not survive a build the user cannot tell from a stranger's
    // (an unsigned reinstall: anyone can sideload under the same id), nor a
    // manifest that no longer asks for them (they would sit orphaned, with
    // no way to remove them short of an uninstall). A same-key signed
    // upgrade keeps them — that is what signing is for.
    let keeps_secrets = manifest.parsed_permissions().contains(&crate::models::plugin::Permission::DataSecret);
    if (replacing && !signed) || !keeps_secrets {
        db::plugins::secrets_clear(&conn, &manifest.id).map_err(|e| e.to_string())?;
    }
    let plugin = db::plugins::get_plugin(&conn, &manifest.id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Plugin vanished right after install".to_string())?;
    conn.commit().map_err(|e| e.to_string())?;
    Ok(Installed { plugin, new_permissions })
}

/// The permissions in `asked` that the installed manifest did not have, as
/// the new manifest spells them. Compared as parsed permissions, so a host
/// counts per host and stray spaces do not make one "new"; a manifest that
/// no longer reads makes every permission new.
fn added_permissions(previous_manifest: &str, asked: &[String]) -> Vec<String> {
    let had: Vec<Permission> = serde_json::from_str::<PluginManifest>(previous_manifest)
        .map(|m| m.parsed_permissions())
        .unwrap_or_default();
    let mut added: Vec<String> = Vec::new();
    for raw in asked {
        let p = Permission::parse(raw);
        if !had.contains(&p) && !added.iter().any(|a| Permission::parse(a) == p) {
            added.push(raw.trim().to_string());
        }
    }
    added
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    /// The guard comes first in the tuple: tuple bindings drop in reverse
    /// order, so the state lets go of the path before the directory goes.
    fn test_state() -> (crate::test_support::ScratchDir, AppState) {
        let vault = crate::test_support::ScratchDir::new("install");
        let state = AppState {
            db: Arc::new(Mutex::new(crate::db::test_db())),
            vault_path: vault.to_path_buf(),
            encryption_key: Mutex::new(None),
            watcher_handle: Mutex::new(None),
            db_locked: Mutex::new(false),
            vault_error: Mutex::new(None),
            services_started: Mutex::new(false),
            geocoding_flight: crate::state::SingleFlight::default(),
            vault_flight: crate::state::SingleFlight::default(),
        };
        (vault, state)
    }

    fn store(state: &AppState, id: &str, signed: bool, key: Option<&str>) {
        let manifest = match key {
            Some(k) => format!(r#"{{"id":"{id}","name":"P","version":"1.0.0","publicKey":"{k}"}}"#),
            None => format!(r#"{{"id":"{id}","name":"P","version":"1.0.0"}}"#),
        };
        let record = Plugin {
            id: id.to_string(),
            name: "P".to_string(),
            version: "1.0.0".to_string(),
            author: None,
            description: None,
            enabled: false,
            signed,
            manifest,
            source: format!("plugins/{id}"),
            installed_at: String::new(),
            updated_at: String::new(),
        };
        let conn = state.db.lock().unwrap();
        db::plugins::upsert_plugin(&conn, &record).unwrap();
    }

    /// A module that runs code at start-up is refused at install, from a
    /// file or a signed package, before anything is written (#392); a plain
    /// one installs, its very bytes in the vault.
    #[test]
    fn a_module_that_runs_code_at_start_up_is_not_installed() {
        use crate::plugins::wasm::tests::module;
        use ed25519_dalek::{Signer, SigningKey};
        use std::io::Write;

        let (vault, state) = test_state();
        let src = vault.join("src");
        std::fs::create_dir_all(&src).unwrap();
        let manifest = r#"{"id":"com.start","name":"S","version":"1.0.0","entry":"plugin.wasm"}"#;
        std::fs::write(src.join("plugin.json"), manifest).unwrap();
        let from_file = || from_file(&state, src.join("plugin.json").to_str().unwrap());

        std::fs::write(src.join("plugin.wasm"), module(None, true)).unwrap();
        let err = from_file().unwrap_err();
        assert!(err.contains("plugin.wasm cannot run") && err.contains("runs code at start-up"), "{err}");
        assert!(!vault.join("plugins").join("com.start").exists(), "nothing written");
        std::fs::write(src.join("plugin.wasm"), b"not wasm").unwrap();
        assert!(from_file().unwrap_err().contains("not a binary wasm module"));
        std::fs::remove_file(src.join("plugin.wasm")).unwrap();
        assert!(from_file().unwrap_err().starts_with("Failed to read plugin module plugin.wasm"));
        std::fs::write(src.join("plugin.wasm"), module(None, false)).unwrap();
        from_file().unwrap();
        assert_eq!(std::fs::read(vault.join("plugins").join("com.start").join("plugin.wasm")).unwrap(), module(None, false));

        // A signed package.
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let pk = hex::encode(sk.verifying_key().to_bytes());
        let package = |wasm: &[u8]| {
            let manifest = format!(r#"{{"id":"com.pkg","name":"P","version":"1.0.0","entry":"plugin.wasm","publicKey":"{pk}"}}"#);
            let sig = hex::encode(sk.sign(&package::signed_message(&manifest, wasm)).to_bytes());
            let path = vault.join("p.syzify-ext");
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
            let opts = zip::write::SimpleFileOptions::default();
            for (name, bytes) in [("plugin.json", manifest.as_bytes()), ("plugin.wasm", wasm), ("signature", sig.as_bytes())] {
                zip.start_file(name, opts).unwrap();
                zip.write_all(bytes).unwrap();
            }
            zip.finish().unwrap();
            path
        };
        let err = from_package(&state, package(&module(Some("hs_init"), false)).to_str().unwrap()).unwrap_err();
        assert!(err.contains("runs code at start-up"), "{err}");
        assert!(!vault.join("plugins").join("com.pkg").exists(), "nothing written");
        from_package(&state, package(&module(None, false)).to_str().unwrap()).unwrap();
    }

    /// Secrets follow the trust of the build: an unsigned reinstall or a
    /// manifest without `data:secret` drops them, a signed upgrade keeps them.
    #[test]
    fn register_drops_secrets_on_unsigned_reinstall_or_a_manifest_without_the_permission() {
        let (_vault, state) = test_state();
        let with = r#"{"id":"com.sync","name":"S","version":"1.0.0","permissions":["data:secret"]}"#;
        let without = r#"{"id":"com.sync","name":"S","version":"1.1.0"}"#;
        let secret = |state: &AppState| {
            let conn = state.db.lock().unwrap();
            db::plugins::secret_get(&conn, "com.sync", "token").unwrap()
        };
        let stash = |state: &AppState| {
            let conn = state.db.lock().unwrap();
            db::plugins::secret_set(&conn, "com.sync", "token", b"t", false).unwrap();
        };

        // Signed install, then a signed upgrade: kept.
        register(&state, with.to_string(), "plugins/com.sync".to_string(), true).unwrap();
        stash(&state);
        register(&state, with.to_string(), "plugins/com.sync".to_string(), true).unwrap();
        assert!(secret(&state).is_some(), "a signed upgrade keeps the tokens");
        // The upgrade stops asking for them: gone.
        register(&state, without.to_string(), "plugins/com.sync".to_string(), true).unwrap();
        assert!(secret(&state).is_none(), "no permission, no orphaned tokens");

        // Unsigned: a fresh install may hold them, a reinstall drops them.
        {
            let conn = state.db.lock().unwrap();
            db::plugins::delete_plugin(&conn, "com.sync").unwrap();
        }
        register(&state, with.to_string(), "plugins/com.sync".to_string(), false).unwrap();
        stash(&state);
        assert!(secret(&state).is_some());
        register(&state, with.to_string(), "plugins/com.sync".to_string(), false).unwrap();
        assert!(secret(&state).is_none(), "an unsigned reinstall could be anyone's build");
    }

    /// An update that asks for more is turned off and says what is new; one
    /// that asks for the same or less keeps the user's choice.
    #[test]
    fn an_update_asking_for_more_is_turned_off() {
        let (_vault, state) = test_state();
        let manifest = |version: &str, permissions: &str| {
            format!(r#"{{"id":"com.sync","name":"S","version":"{version}","permissions":[{permissions}]}}"#)
        };
        let install = |json: String| register(&state, json, "plugins/com.sync".to_string(), true).unwrap();
        let enable = || db::plugins::set_enabled(&state.db.lock().unwrap(), "com.sync", true).unwrap();

        let fresh = install(manifest("1.0.0", r#""data:own","net:host=a.example.com""#));
        assert!(fresh.new_permissions.is_empty(), "a fresh install is off anyway: nothing to compare");
        assert!(!fresh.plugin.enabled);
        enable();

        // The same, in another order and with stray spaces: still on.
        let same = install(manifest("1.0.1", r#"" net:host=a.example.com","data:own ""#));
        assert!(same.new_permissions.is_empty());
        assert!(same.plugin.enabled);
        // Less: still on.
        let less = install(manifest("1.0.2", r#""data:own""#));
        assert!(less.new_permissions.is_empty() && less.plugin.enabled);

        // One more: turned off.
        let one = install(manifest("1.0.3", r#""data:own","read:timezone""#));
        assert_eq!(one.new_permissions, ["read:timezone"]);
        assert!(!one.plugin.enabled);
        enable();

        // More — another host, a new kind, one the app does not know, twice
        // over and with a stray space — turned off, each new one named once,
        // trimmed.
        let more = install(manifest(
            "1.1.0",
            r#""data:own","read:timezone","net:host=b.example.com"," read:monitoring","write:everything","read:monitoring""#,
        ));
        assert_eq!(more.new_permissions, ["net:host=b.example.com", "read:monitoring", "write:everything"]);
        assert!(!more.plugin.enabled);
        // Turned on again, the same update once more asks for nothing new.
        enable();
        let again = install(manifest("1.1.0", r#""data:own","read:timezone","net:host=b.example.com","read:monitoring","write:everything""#));
        assert!(again.new_permissions.is_empty() && again.plugin.enabled);
    }

    /// Turning the update off fails: nothing of it is stored — the plugin
    /// keeps its old manifest and stays on with what the user agreed to.
    #[test]
    fn an_update_that_cannot_be_turned_off_is_not_stored() {
        let (_vault, state) = test_state();
        let manifest = |permissions: &str| format!(r#"{{"id":"com.sync","name":"S","version":"1.0.0","permissions":[{permissions}]}}"#);
        let old = manifest(r#""data:own""#);
        register(&state, old.clone(), "plugins/com.sync".to_string(), true).unwrap();
        {
            let conn = state.db.lock().unwrap();
            db::plugins::set_enabled(&conn, "com.sync", true).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER no_off BEFORE UPDATE OF enabled ON plugin WHEN NEW.enabled = 0
                 BEGIN SELECT RAISE(FAIL, 'cannot turn off'); END;",
            )
            .unwrap();
        }
        let err = register(&state, manifest(r#""data:own","read:monitoring""#), "plugins/com.sync".to_string(), true).unwrap_err();
        assert!(err.contains("cannot turn off"), "{err}");
        let conn = state.db.lock().unwrap();
        let stored = db::plugins::get_plugin(&conn, "com.sync").unwrap().unwrap();
        assert_eq!(stored.manifest, old, "the new manifest is rolled back");
        assert!(stored.enabled);
    }

    /// A manifest that no longer reads had nothing the user agreed to.
    #[test]
    fn every_permission_is_new_after_an_unreadable_manifest() {
        assert_eq!(added_permissions("not json", &["data:own".to_string()]), ["data:own"]);
        assert!(added_permissions(r#"{"id":"x","name":"X","version":"1.0.0"}"#, &[]).is_empty());
    }

    #[test]
    fn replace_rules_block_author_and_trust_hijack() {
        let (_vault, state) = test_state();

        // Fresh install: anything goes.
        assert!(check_replace_allowed(&state, "com.fresh", false, None).is_ok());
        assert!(check_replace_allowed(&state, "com.fresh", true, Some("KEY1")).is_ok());

        // Existing UNSIGNED plugin.
        store(&state, "com.unsigned", false, None);
        assert!(check_replace_allowed(&state, "com.unsigned", false, None).is_ok(), "unsigned->unsigned ok");
        assert!(check_replace_allowed(&state, "com.unsigned", true, Some("KEY1")).is_err(), "unsigned->signed blocked");

        // Existing SIGNED plugin with KEY1.
        store(&state, "com.signed", true, Some("KEY1"));
        assert!(check_replace_allowed(&state, "com.signed", true, Some("KEY1")).is_ok(), "same key ok");
        assert!(check_replace_allowed(&state, "com.signed", true, Some("KEY2")).is_err(), "different key blocked");
        assert!(check_replace_allowed(&state, "com.signed", false, None).is_err(), "signed->unsigned blocked");
    }
}
