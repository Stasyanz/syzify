use tauri::{AppHandle, Manager, State};

use crate::db;
use crate::error::CommandError;
use crate::models::plugin::{Plugin, PluginInfo, PluginManifest};
use crate::plugins::{consent, install, runtime};
use crate::plugins::view::ViewSpec;
use crate::state::AppState;

/// Build the frontend-facing [`PluginInfo`] from a stored record and the
/// permissions marked new on it. If the stored manifest fails to parse
/// (corrupt/old), degrade gracefully: show the columns we have and empty
/// capability lists rather than hiding the plugin.
fn plugin_to_info(p: &Plugin, new_permissions: Vec<String>) -> PluginInfo {
    let manifest = serde_json::from_str::<PluginManifest>(&p.manifest).ok();
    let (contributes, permissions, network_hosts) = match &manifest {
        Some(m) => (m.contributes.clone(), m.permissions.clone(), m.network_hosts()),
        None => (Vec::new(), Vec::new(), Vec::new()),
    };
    let key_fingerprint = manifest
        .as_ref()
        .and_then(|m| m.public_key.as_ref())
        .map(|k| k.chars().take(16).collect());
    PluginInfo {
        id: p.id.clone(),
        name: p.name.clone(),
        version: p.version.clone(),
        author: p.author.clone(),
        description: p.description.clone(),
        enabled: p.enabled,
        contributes,
        permissions,
        network_hosts,
        signed: p.signed,
        key_fingerprint,
        source: p.source.clone(),
        installed_at: p.installed_at.clone(),
        new_permissions,
    }
}

/// The answer to an install: the plugin, with what this update added — what
/// the toast names. The card's marks come with the list (`get_plugins`).
fn installed_to_info(installed: install::Installed) -> PluginInfo {
    plugin_to_info(&installed.plugin, installed.new_permissions)
}

/// Every plugin with its "new" marks. What this version knows and the user
/// did not agree to turns a plugin off before it is shown on (#340).
#[tauri::command]
pub fn get_plugins(state: State<AppState>) -> Result<Vec<PluginInfo>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(consent::listed(&conn)?.into_iter().map(|(p, marks)| plugin_to_info(&p, marks)).collect())
}

/// Install (or upgrade) a plugin by sideloading a `plugin.json` the user picked.
#[tauri::command]
pub fn install_plugin_from_file(
    path: String,
    state: State<AppState>,
) -> Result<PluginInfo, CommandError> {
    Ok(install::from_file(&state, &path).map(installed_to_info)?)
}

/// Install (or upgrade) a plugin from a signed `.syzify-ext` package.
#[tauri::command]
pub fn install_plugin_from_package(
    path: String,
    state: State<AppState>,
) -> Result<PluginInfo, CommandError> {
    Ok(install::from_package(&state, &path).map(installed_to_info)?)
}

#[tauri::command]
pub fn set_plugin_enabled(
    id: String,
    enabled: bool,
    state: State<AppState>,
) -> Result<(), CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    // Turned on, what it holds is what the user agreed to (#340).
    Ok(consent::set_enabled(&conn, &id, enabled)?)
}

/// The plugins turned off for a permission the user did not agree to, that
/// the user has not been told of — each once (#347).
#[tauri::command]
pub fn take_plugins_turned_off(state: State<AppState>) -> Result<Vec<consent::TurnedOff>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(consent::take_turned_off(&conn)?)
}

#[tauri::command]
pub fn uninstall_plugin(id: String, state: State<AppState>) -> Result<(), CommandError> {
    // Guard the id before it touches the filesystem (defense in depth — a bad id
    // should never have been stored, but never remove_dir_all outside plugins/).
    crate::models::plugin::validate_id(&id)?;
    {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        db::plugins::delete_plugin(&tx, &id).map_err(|e| e.to_string())?;
        consent::forget(&tx, &id)?;
        tx.commit().map_err(|e| e.to_string())?;
    }
    // Best-effort removal of the plugin's vault directory (wasm + manifest copy).
    let _ = std::fs::remove_dir_all(state.vault_path.join("plugins").join(&id));
    Ok(())
}

/// A network host an installed plugin may contact, for the privacy disclosure
/// in settings (PRD §16.2). Only enabled plugins are reported.
#[derive(serde::Serialize)]
pub struct PluginEndpoint {
    pub plugin_id: String,
    pub plugin_name: String,
    pub host: String,
}

#[tauri::command]
pub fn get_plugin_network_endpoints(
    state: State<AppState>,
) -> Result<Vec<PluginEndpoint>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let plugins = consent::listed(&conn)?;

    let mut endpoints = Vec::new();
    for (p, _) in plugins.iter().filter(|(p, _)| p.enabled) {
        if let Ok(manifest) = serde_json::from_str::<PluginManifest>(&p.manifest) {
            for host in manifest.network_hosts() {
                endpoints.push(PluginEndpoint {
                    plugin_id: p.id.clone(),
                    plugin_name: p.name.clone(),
                    host,
                });
            }
        }
    }
    Ok(endpoints)
}

/// A plugin that hooks into a given contribution point.
#[derive(serde::Serialize)]
pub struct PluginContribution {
    pub plugin_id: String,
    pub name: String,
}

/// Enabled plugins contributing to `point` (e.g. "dashboard.widget").
#[tauri::command]
pub fn get_plugin_contributions(
    point: String,
    state: State<AppState>,
) -> Result<Vec<PluginContribution>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let plugins = consent::listed(&conn)?;
    Ok(plugins
        .iter()
        .map(|(p, _)| p)
        .filter(|p| p.enabled)
        .filter_map(|p| {
            let manifest = serde_json::from_str::<PluginManifest>(&p.manifest).ok()?;
            // Only runnable plugins (with a wasm entry) can render a contribution;
            // manifest-only entries are skipped so they don't produce broken widgets.
            let contributes = manifest.entry.is_some() && manifest.contributes.iter().any(|c| c == &point);
            contributes.then(|| PluginContribution {
                plugin_id: p.id.clone(),
                name: p.name.clone(),
            })
        })
        .collect())
}

/// Refuse to run a plugin that holds what this version knows and the user
/// did not agree to — and turn it off, saying why (#340). `run_contribution`
/// checks again, after the lock is let go.
fn turned_off_for(conn: &rusqlite::Connection, plugin_id: &str) -> Result<(), CommandError> {
    let Some(mut plugin) = db::plugins::get_plugin(conn, plugin_id).map_err(|e| e.to_string())? else {
        return Ok(());
    };
    if consent::check(conn, &mut plugin)?.is_empty() {
        return Ok(());
    }
    // What it holds is named on its card, in the user's words.
    Err(CommandError::coded(
        "plugins.turnedOff",
        format!("{plugin} was turned off: it now holds what you did not agree to, marked “new” in Settings → Plugins. Enable it again there once you do", plugin = plugin.name),
    )
    .param("plugin", plugin.name))
}

/// Whether the plugin's stored manifest contributes `point` — the same test
/// `get_plugin_contributions` applies, so a render cannot reach an export
/// the manifest never declared (the interactive budget and the continue
/// loop hang on the export name).
fn plugin_contributes(conn: &rusqlite::Connection, plugin_id: &str, point: &str) -> Result<bool, String> {
    let Some(plugin) = db::plugins::get_plugin(conn, plugin_id).map_err(|e| e.to_string())? else {
        return Ok(false);
    };
    // A corrupt manifest contributes nothing, as the list and the info say.
    let Ok(manifest) = serde_json::from_str::<PluginManifest>(&plugin.manifest) else {
        return Ok(false);
    };
    Ok(manifest.entry.is_some() && manifest.contributes.iter().any(|c| c == point))
}

/// Render a plugin's UI contribution. The contribution point maps to the WASM
/// export by replacing dots with underscores (`dashboard.widget` ->
/// `dashboard_widget`); a point the manifest does not contribute is refused. `context` is an opaque JSON string passed to the plugin
/// (e.g. the current activity id for a detail panel).
///
/// Off the main thread: a call may fetch over the network or import files
/// (up to the sandbox's budget — 5 s, 30 s for a network plugin's
/// `route.planner` / `sync.source` action), which would freeze the window
/// from a sync command.
#[tauri::command]
pub async fn render_plugin_view<R: tauri::Runtime>(
    plugin_id: String,
    point: String,
    context: String,
    app: AppHandle<R>,
) -> Result<ViewSpec, CommandError> {
    let export = point.replace('.', "_");
    let output = tauri::async_runtime::spawn_blocking({
        let plugin_id = plugin_id.clone();
        move || -> Result<String, CommandError> {
            // The DB lock waits behind a host call in flight: not on an
            // async worker.
            {
                let state = app.state::<AppState>();
                let conn = state.db.lock().map_err(|e| e.to_string())?;
                if !plugin_contributes(&conn, &plugin_id, &point)? {
                    return Err(format!("plugin {plugin_id} does not contribute {point}").into());
                }
                turned_off_for(&conn, &plugin_id)?;
            }
            Ok(runtime::run_contribution(&app, &plugin_id, &export, &context)?)
        }
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))??;
    let spec = serde_json::from_str::<ViewSpec>(&output)
        .map_err(|e| format!("plugin {plugin_id} returned an invalid view: {e}"))?;
    spec.validate().map_err(|e| format!("plugin {plugin_id} returned an invalid view: {e}"))?;
    Ok(spec)
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_render_is_refused_for_a_point_the_manifest_does_not_contribute() {
        let conn = crate::db::test_db();
        let plugin = |id: &str, manifest: &str| crate::models::plugin::Plugin {
            id: id.to_string(),
            name: "P".to_string(),
            version: "0.1.0".to_string(),
            author: None,
            description: None,
            enabled: true,
            signed: false,
            manifest: manifest.to_string(),
            source: format!("plugins/{id}"),
            installed_at: String::new(),
            updated_at: String::new(),
        };
        crate::db::plugins::upsert_plugin(
            &conn,
            &plugin("com.w", r#"{"id":"com.w","name":"W","version":"0.1.0","entry":"plugin.wasm","contributes":["dashboard.widget"]}"#),
        )
        .unwrap();
        crate::db::plugins::upsert_plugin(
            &conn,
            &plugin("com.noentry", r#"{"id":"com.noentry","name":"N","version":"0.1.0","contributes":["sync.source"]}"#),
        )
        .unwrap();
        assert!(super::plugin_contributes(&conn, "com.w", "dashboard.widget").unwrap());
        assert!(!super::plugin_contributes(&conn, "com.w", "sync.source").unwrap(), "an export is not a contribution");
        assert!(!super::plugin_contributes(&conn, "com.noentry", "sync.source").unwrap(), "nothing to run");
        assert!(!super::plugin_contributes(&conn, "com.missing", "sync.source").unwrap());
        crate::db::plugins::upsert_plugin(&conn, &plugin("com.bad", "{not json")).unwrap();
        assert!(!super::plugin_contributes(&conn, "com.bad", "sync.source").unwrap(), "a corrupt manifest contributes nothing");
    }

    use super::*;

    /// The commands, through `State`. What goes wrong with a plugin is
    /// plugin protocol, said uncoded (#236).
    #[test]
    fn the_commands_answer_through_their_state_and_refuse_uncoded() {
        use tauri::Manager;
        let vault = crate::test_support::ScratchDir::new("plugins_state");
        let app = crate::test_support::mock_app_at(&vault);
        crate::db::plugins::upsert_plugin(&app.state::<AppState>().db.lock().unwrap(), &record("{}")).unwrap();
        assert_eq!(get_plugins(app.state()).unwrap().len(), 1);
        assert!(get_plugin_network_endpoints(app.state()).unwrap().is_empty());
        assert!(get_plugin_contributions("dashboard.widget".into(), app.state()).unwrap().is_empty());
        let view = render_plugin_view("com.x".into(), "dashboard.widget".into(), "{}".into(), app.handle().clone());
        let Err(err) = tauri::async_runtime::block_on(view) else { panic!("rendered") };
        assert_eq!(err, CommandError::from("plugin com.x does not contribute dashboard.widget"));
        set_plugin_enabled("com.x".into(), false, app.state()).unwrap();
        uninstall_plugin("com.x".into(), app.state()).unwrap();
        assert!(get_plugins(app.state()).unwrap().is_empty());

        let missing = vault.join("missing").to_str().unwrap().to_string();
        let Err(err) = install_plugin_from_file(missing.clone(), app.state()) else { panic!("installed") };
        assert_eq!(err.code, None);
        let Err(err) = install_plugin_from_package(missing, app.state()) else { panic!("installed") };
        assert_eq!(err.code, None);
        assert_eq!(uninstall_plugin("../x".into(), app.state()).unwrap_err().code, None);
    }

    /// The install command's answer carries what an update added, and the
    /// update that adds something leaves the plugin turned off (#336).
    #[test]
    fn an_install_answers_with_the_permissions_an_update_added() {
        use tauri::Manager;
        let vault = crate::test_support::ScratchDir::new("plugins_update");
        let app = crate::test_support::mock_app_at(&vault);
        let src = vault.join("src");
        std::fs::create_dir_all(&src).unwrap();
        let path = src.join("plugin.json").to_str().unwrap().to_string();
        let write = |permissions: &str| {
            std::fs::write(
                src.join("plugin.json"),
                format!(r#"{{"id":"com.up","name":"Up","version":"1.0.0","permissions":[{permissions}]}}"#),
            )
            .unwrap();
        };

        write(r#""data:own""#);
        let fresh = install_plugin_from_file(path.clone(), app.state()).unwrap();
        assert!(fresh.new_permissions.is_empty() && !fresh.enabled);
        set_plugin_enabled("com.up".into(), true, app.state()).unwrap();

        write(r#""data:own","read:monitoring""#);
        let updated = install_plugin_from_file(path.clone(), app.state()).unwrap();
        assert_eq!(updated.new_permissions, ["read:monitoring"]);
        assert!(!updated.enabled);
        // The same update again adds nothing: the answer says so, and the
        // card keeps its mark until the plugin is turned on.
        let again = install_plugin_from_file(path.clone(), app.state()).unwrap();
        assert!(again.new_permissions.is_empty());
        assert_eq!(get_plugins(app.state()).unwrap()[0].new_permissions, ["read:monitoring"]);
        // Another adds one more: the answer is that one, the card has both.
        write(r#""data:own","read:monitoring","read:hrv""#);
        let more = install_plugin_from_file(path.clone(), app.state()).unwrap();
        assert_eq!(more.new_permissions, ["read:hrv"]);
        assert_eq!(get_plugins(app.state()).unwrap()[0].new_permissions, ["read:monitoring", "read:hrv"]);

        // Uninstalled while still marked, nothing of it is kept: installed
        // again it is a fresh plugin, with nothing new.
        uninstall_plugin("com.up".into(), app.state()).unwrap();
        let fresh = install_plugin_from_file(path.clone(), app.state()).unwrap();
        assert!(fresh.new_permissions.is_empty() && !fresh.enabled);
        assert!(get_plugins(app.state()).unwrap()[0].new_permissions.is_empty());

        // Turned on, the marks go.
        write(r#""data:own","read:monitoring","read:hrv","read:laps""#);
        set_plugin_enabled("com.up".into(), true, app.state()).unwrap();
        install_plugin_from_file(path, app.state()).unwrap();
        set_plugin_enabled("com.up".into(), true, app.state()).unwrap();
        let on = &get_plugins(app.state()).unwrap()[0];
        assert!(on.enabled && on.new_permissions.is_empty());
    }

    /// A widget of a plugin that holds what the user did not agree to is not
    /// run: the plugin is turned off and the refusal says why, coded (#340).
    #[test]
    fn a_view_of_a_plugin_holding_what_was_not_agreed_to_is_refused_coded() {
        use tauri::Manager;
        let vault = crate::test_support::ScratchDir::new("plugins_view_off");
        let app = crate::test_support::mock_app_at(&vault);
        let manifest = r#"{"id":"com.x","name":"X","version":"1.0.0","entry":"plugin.wasm","contributes":["dashboard.widget"],"permissions":["data:own","read:timezone"]}"#;
        crate::db::plugins::upsert_plugin(&app.state::<AppState>().db.lock().unwrap(), &record(manifest)).unwrap();
        let view = render_plugin_view("com.x".into(), "dashboard.widget".into(), "{}".into(), app.handle().clone());
        let Err(err) = tauri::async_runtime::block_on(view) else { panic!("rendered") };
        assert_eq!(err.code, Some("plugins.turnedOff"));
        assert_eq!(err.params.get("plugin"), Some(&serde_json::json!("X")));
        assert_eq!(err.params.len(), 1, "no raw permission names: {err:?}");
        assert!(!get_plugins(app.state()).unwrap()[0].enabled);
        // The user is told of it once (#347).
        let told = take_plugins_turned_off(app.state()).unwrap();
        assert_eq!((told.len(), told[0].name.as_str()), (1, "X"));
        assert!(take_plugins_turned_off(app.state()).unwrap().is_empty());

        // Enabled again, it is agreed to and runs — here into its missing wasm.
        set_plugin_enabled("com.x".into(), true, app.state()).unwrap();
        let view = render_plugin_view("com.x".into(), "dashboard.widget".into(), "{}".into(), app.handle().clone());
        let Err(err) = tauri::async_runtime::block_on(view) else { panic!("rendered") };
        assert_eq!(err.code, None);
        // A plugin that is not there is not refused here: there is nothing to turn off.
        let state = app.state::<AppState>();
        assert!(turned_off_for(&state.db.lock().unwrap(), "com.none").is_ok());
    }

    /// What this version learnt since a plugin was turned on (#340) turns it
    /// off as the list is read, and is marked; the lists of what runs agree.
    #[test]
    fn the_lists_turn_off_a_plugin_holding_what_it_was_not_turned_on_with() {
        use tauri::Manager;
        let vault = crate::test_support::ScratchDir::new("plugins_learnt");
        let app = crate::test_support::mock_app_at(&vault);
        let manifest = r#"{"id":"com.x","name":"X","version":"1.0.0","entry":"plugin.wasm","contributes":["dashboard.widget"],"permissions":["net:host=api.example.com","read:timezone"]}"#;
        let state = app.state::<AppState>();
        let reset = || {
            let conn = state.db.lock().unwrap();
            crate::db::plugins::upsert_plugin(&conn, &record(manifest)).unwrap();
            crate::db::plugins::set_enabled(&conn, "com.x", true).unwrap();
            // Turned on under an app that knew only the host.
            crate::db::settings::set_setting(&conn, "plugin.agreed.com.x", r#"["net:host=api.example.com"]"#).unwrap();
        };

        reset();
        let listed = &get_plugins(app.state()).unwrap()[0];
        assert!(!listed.enabled);
        assert_eq!(listed.new_permissions, ["read:timezone"]);
        reset();
        assert!(get_plugin_contributions("dashboard.widget".into(), app.state()).unwrap().is_empty());
        reset();
        assert!(get_plugin_network_endpoints(app.state()).unwrap().is_empty());
    }

    fn record(manifest: &str) -> Plugin {
        Plugin {
            id: "com.x".to_string(),
            name: "X".to_string(),
            version: "1.0.0".to_string(),
            author: None,
            description: None,
            enabled: true,
            signed: false,
            manifest: manifest.to_string(),
            source: "sideload".to_string(),
            installed_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn info_extracts_capabilities_from_manifest() {
        let p = record(
            r#"{"id":"com.x","name":"X","version":"1.0.0",
                "contributes":["dashboard.widget"],
                "permissions":["read:activities","net:host=api.example.com"]}"#,
        );
        let info = plugin_to_info(&p, vec![]);
        assert_eq!(info.contributes, vec!["dashboard.widget"]);
        assert_eq!(info.network_hosts, vec!["api.example.com"]);
    }

    #[test]
    fn info_degrades_gracefully_on_corrupt_manifest() {
        let p = record("not valid json{");
        let info = plugin_to_info(&p, vec![]);
        // Still surfaces the stored columns, just with empty capability lists.
        assert_eq!(info.name, "X");
        assert_eq!(info.version, "1.0.0");
        assert!(info.contributes.is_empty());
        assert!(info.permissions.is_empty());
        assert!(info.network_hosts.is_empty());
    }

}
