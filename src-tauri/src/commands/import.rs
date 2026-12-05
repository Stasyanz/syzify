use std::path::Path;

use tauri::{AppHandle, Emitter, Manager};

use crate::error::CommandError;
use crate::import::datasource;
use crate::import::pipeline::{self, FailedFile, ImportResult};
use crate::state::AppState;

/// List the available first-party import data sources (the `import.datasource`
/// contribution point), e.g. Runkeeper.
#[tauri::command]
pub fn get_import_datasources() -> Vec<datasource::DatasourceInfo> {
    datasource::list()
}

/// Refuse imports while the vault is LOCKED (a vault.lock exists but the key
/// isn't in memory yet). The UnlockModal normally blocks the UI, but the
/// command itself must not rely on that: an import accepted while locked
/// would write its raw file in PLAINTEXT into an encrypted vault (no key to
/// encrypt with) until the next unlock's resume pass happens to heal it.
pub(crate) fn ensure_vault_unlocked(state: &AppState) -> Result<(), CommandError> {
    if crate::crypto::read_vault_lock(&state.vault_path)?.is_none() {
        return Ok(()); // plaintext vault
    }
    let has_key = state
        .encryption_key
        .lock()
        .map_err(|e| e.to_string())?
        .is_some();
    if has_key {
        Ok(())
    } else {
        Err(CommandError::coded("vault.locked", "The vault is locked — unlock it first"))
    }
}

/// Run an import data source against a user-picked file (e.g. a Runkeeper .zip).
#[tauri::command]
pub fn run_import_datasource<R: tauri::Runtime>(
    id: String,
    path: String,
    app: AppHandle<R>,
) -> Result<ImportResult, CommandError> {
    let result = {
        let state = app.state::<AppState>();
        ensure_vault_unlocked(&state)?;
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        // Key only when the `activities` scope is on — see AppState::encryption_key_for.
        let key = state.encryption_key_for(|s| s.activities)?;
        datasource::run(&conn, &state.vault_path, &id, &path, key.as_ref())?
    };
    if result.imported > 0 {
        let _ = app.emit("activities:updated", ());
    }
    Ok(result)
}

#[tauri::command]
pub async fn import_files<R: tauri::Runtime>(
    paths: Vec<String>,
    app: AppHandle<R>,
) -> Result<ImportResult, CommandError> {
    import_paths(app, paths).await
}

/// The import of a list of paths as the UI does it — dropped files, the
/// watcher's findings, a watch-folder scan: refuses a locked vault, expands
/// folders, reports `import:progress`, recomputes monitoring once per
/// touched day and starts geocoding for what came in.
pub(crate) async fn import_paths<R: tauri::Runtime>(
    app: AppHandle<R>,
    paths: Vec<String>,
) -> Result<ImportResult, CommandError> {
    ensure_vault_unlocked(&app.state::<AppState>())?;
    let mut result = ImportResult::default();
    let mut batch = pipeline::MonitoringBatch::default();
    // A dropped folder becomes its importable files (a bounded walk, off
    // the async runtime like every other filesystem step here).
    let (paths, refused) = tokio::task::spawn_blocking(move || pipeline::expand_paths(&paths))
        .await
        .map_err(|e| format!("Task join error: {}", e))?;
    result.failed.extend(refused);
    let total = paths.len();

    for (i, path_str) in paths.iter().enumerate() {
        let filename = Path::new(path_str)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(path_str)
            .to_string();

        let _ = app.emit(
            "import:progress",
            serde_json::json!({
                "current": i + 1,
                "total": total,
                "filename": filename,
            }),
        );

        // Yield to let the event reach the frontend before processing
        tokio::task::yield_now().await;

        let app_clone = app.clone();
        let path = path_str.clone();

        let outcome = tokio::task::spawn_blocking(move || {
            let state = app_clone.state::<AppState>();
            let conn = state.db.lock().map_err(|e| e.to_string())?;
            // Key only when the `activities` scope is on — encrypting a raw
            // file outside its scope would strand it as ciphertext after
            // disable (see AppState::encryption_key_for).
            let key = state.encryption_key_for(|s| s.activities)?;
            pipeline::import_single_file(&conn, &state.vault_path, &path, key.as_ref())
        })
        .await
        .map_err(|e| format!("Task join error: {}", e))?;

        result.record(path_str, outcome, &mut batch);
    }

    // The batch's end, once: one recompute per touched day (a folder drop
    // of 185 Monitor files touches each day a few times), FTPs lent.
    if !batch.is_empty() {
        let app_clone = app.clone();
        let finished = tokio::task::spawn_blocking(move || {
            let state = app_clone.state::<AppState>();
            let conn = state.db.lock().map_err(|e| e.to_string())?;
            let mut partial = ImportResult::default();
            batch.finish(&conn, &mut partial)?;
            Ok::<ImportResult, String>(partial)
        })
        .await
        .map_err(|e| format!("Task join error: {}", e))?;
        match finished {
            Ok(partial) => result.merge_monitoring(partial),
            Err(reason) => {
                result.failed.push(FailedFile { path: "(monitoring recompute)".to_string(), reason });
            }
        }
    }

    // Kick off background geocoding for newly imported activities
    if result.imported > 0 {
        let geo_handle = app.clone();
        std::thread::spawn(move || {
            crate::import::geocoding::run_background_geocoding(&geo_handle);
        });
    }

    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn test_state(vault: &Path, key: Option<[u8; 32]>) -> AppState {
        AppState {
            db: Arc::new(Mutex::new(crate::db::test_db())),
            vault_path: vault.to_path_buf(),
            encryption_key: Mutex::new(key),
            watcher_handle: Mutex::new(None),
            db_locked: Mutex::new(false),
            vault_error: Mutex::new(None),
            services_started: Mutex::new(false),
            geocoding_flight: crate::state::SingleFlight::default(),
            vault_flight: crate::state::SingleFlight::default(),
        }
    }

    /// A locked vault (lock on disk, no key in memory) must refuse imports:
    /// accepting one would write the raw file in plaintext into an encrypted
    /// vault. Plaintext and unlocked vaults import normally.
    #[test]
    fn imports_are_refused_while_the_vault_is_locked() {
        let vault = crate::test_support::ScratchDir::new("imp_gate");

        // Plaintext vault (no lock): fine.
        assert!(ensure_vault_unlocked(&test_state(&vault, None)).is_ok());

        // LOCKED: lock present, key absent → refused.
        let lock = crate::crypto::VaultLock {
            salt: String::new(),
            verifier: String::new(),
            nonce: String::new(),
            created_at: String::new(),
            scopes: crate::crypto::EncryptionScopes {
                activities: true,
                database: false,
                photos: false,
            },
            disabling: None,
        };
        crate::crypto::write_vault_lock(&vault, &lock).unwrap();
        let err = ensure_vault_unlocked(&test_state(&vault, None)).unwrap_err();
        assert_eq!(err, CommandError::coded("vault.locked", "The vault is locked — unlock it first"));

        // UNLOCKED: lock present, key held → fine.
        assert!(ensure_vault_unlocked(&test_state(&vault, Some([7u8; 32]))).is_ok());

        // The commands themselves, on that locked vault.
        let app = crate::test_support::mock_app_at(&vault);
        let locked = Some("vault.locked");
        let by_source = run_import_datasource("runkeeper".into(), "x.zip".into(), app.handle().clone());
        assert_eq!(by_source.unwrap_err().code, locked);
        let files = tauri::async_runtime::block_on(import_files(vec![], app.handle().clone()));
        assert_eq!(files.unwrap_err().code, locked);

        let _ = std::fs::remove_dir_all(&vault);
    }
}
