use tauri::{AppHandle, Manager, Runtime, State};

use super::vault_busy_in;
use crate::error::CommandError;
use crate::maps::satellite::{self, TileError};
use crate::maps::tile_cache;
use crate::state::AppState;

#[derive(serde::Serialize)]
pub struct CacheInfo {
    pub size_bytes: u64,
    pub size_display: String,
}

#[tauri::command]
pub fn get_tile_cache_info(state: State<AppState>) -> Result<CacheInfo, CommandError> {
    let tiles_dir = state.vault_path.join("tiles");
    let size = tile_cache::cache_size_bytes(&tiles_dir);
    Ok(CacheInfo {
        size_bytes: size,
        size_display: format_bytes(size),
    })
}

#[tauri::command]
pub fn clear_tile_cache(state: State<AppState>) -> Result<(), CommandError> {
    let tiles_dir = state.vault_path.join("tiles");
    tile_cache::clear_cache(&tiles_dir)
}

/// The user's satellite key, for a tile request, with what is stored for it
/// (`satellite::key_stamped`). None: none kept, or the vault is locked.
pub fn satellite_key_stamped(state: &AppState) -> Result<Option<(String, String)>, String> {
    let vault_key = *state.encryption_key.lock().map_err(|e| e.to_string())?;
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    satellite::key_stamped(&conn, vault_key.as_ref())
}

/// The user's satellite key. None: none kept, or the vault is locked.
pub fn satellite_key(state: &AppState) -> Result<Option<String>, String> {
    Ok(satellite_key_stamped(state)?.map(|(key, _)| key))
}

/// Whether the user gave a satellite key (#418). The key itself is never shown
/// (`get_setting` refuses it too).
#[tauri::command]
pub fn satellite_key_known(state: State<AppState>) -> Result<bool, CommandError> {
    Ok(satellite_key(&state)?.is_some())
}

/// Keeps the user's satellite key once Esri has taken it; None forgets it and
/// its tiles.
#[tauri::command]
pub async fn satellite_set_key<R: Runtime>(key: Option<String>, app: AppHandle<R>) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || set_satellite_key(&app.state::<AppState>(), satellite::UPSTREAM, key))
        .await
        .map_err(|e| e.to_string())?
}

fn set_satellite_key(state: &AppState, base: &str, key: Option<String>) -> Result<(), CommandError> {
    // The vault's slot: its key read outside could be one Disable is throwing
    // away, or none yet while Enable is sealing the rest.
    let slot = || state.vault_flight.try_begin().ok_or_else(|| vault_busy_in(&state.vault_flight));
    let Some(text) = key else {
        let _flight = slot()?;
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        return satellite::forget_key(&conn, &state.vault_path.join("tiles"))
            .map_err(|e| CommandError::coded("satellite.notRemoved", format!("The key could not be removed: {e}")).param("detail", e));
    };
    let key = satellite::parse_key(&text).ok_or_else(|| CommandError::coded("satellite.notAKey", "That does not look like a key"))?;
    // No lock held meanwhile: the network takes its time.
    satellite::check(base, key).map_err(|e| match e {
        TileError::Refused { code, message } => {
            let detail = satellite::refusal_text(code, &message);
            CommandError::coded("satellite.refused", format!("Esri refused the key ({detail})")).param("detail", detail)
        }
        TileError::None(why) => {
            CommandError::coded("satellite.unchecked", format!("The key could not be checked: {why}")).param("detail", why)
        }
    })?;
    let _flight = slot()?;
    // Strict: a locked vault is an error, not a key written in the clear.
    let vault_key = state.encryption_key_strict(|s| s.any())?;
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    satellite::take_key(&conn, vault_key.as_ref(), key, &state.vault_path.join("tiles"))
        .map_err(|e| CommandError::coded("satellite.notSaved", format!("The key could not be saved: {e}")).param("detail", e))
}

fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{} B", bytes)
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else if bytes < 1024 * 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    } else {
        format!("{:.2} GB", bytes as f64 / (1024.0 * 1024.0 * 1024.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::Manager;

    #[test]
    fn the_cache_is_measured_and_cleared_through_the_state() {
        let vault = crate::test_support::ScratchDir::new("tiles_cmd");
        std::fs::create_dir_all(vault.join("tiles/osm")).unwrap();
        std::fs::write(vault.join("tiles/osm/1.png"), [0u8; 2048]).unwrap();
        let app = crate::test_support::mock_app_at(&vault);
        let info = get_tile_cache_info(app.state()).unwrap();
        assert_eq!((info.size_bytes, info.size_display.as_str()), (2048, "2.0 KB"));
        clear_tile_cache(app.state()).unwrap();
        assert_eq!(get_tile_cache_info(app.state()).unwrap().size_bytes, 0);
    }

    #[test]
    fn a_satellite_key_is_kept_once_esri_takes_it_and_forgotten_with_its_tiles() {
        use satellite::fake::{esri, BAD_KEY, JPEG};
        let vault = crate::test_support::ScratchDir::new("satellite_cmd");
        let app = crate::test_support::mock_app_at(&vault);
        let state = app.state::<AppState>();
        let set = |base: &str, key: &str| set_satellite_key(&state, base, Some(key.to_string()));
        let known = || satellite_key_known(app.state()).unwrap();

        assert_eq!(set("http://unused", "two words").unwrap_err().code, Some("satellite.notAKey"));
        let (base, _) = esri(vec![("200 OK", "", BAD_KEY)]);
        let refused = set(&base, "my-key").unwrap_err();
        assert_eq!((refused.code, refused.params["detail"].as_str()), (Some("satellite.refused"), Some("498, Token Invalid.")));
        let (base, _) = esri(vec![("429 Too Many Requests", "", b"")]);
        assert_eq!(set(&base, "my-key").unwrap_err().params["detail"].as_str(), Some("429"));
        // Nobody there now.
        let unchecked = set(&base, "my-key").unwrap_err();
        assert_eq!(unchecked.code, Some("satellite.unchecked"));
        assert!(!unchecked.message.contains("my-key"), "{}", unchecked.message);
        assert!(!known(), "none of them was kept");

        let (base, _) = esri(vec![("200 OK", "", JPEG)]);
        set(&base, " my-key\n").unwrap();
        assert!(known());
        assert_eq!(satellite_key(&state).unwrap().as_deref(), Some("my-key"));

        // Another key is another account: the old one's imagery goes (#443).
        tile_cache::save_tile(&vault.join("tiles"), satellite::LAYER, 1, 0, 0, JPEG).unwrap();
        let (base, _) = esri(vec![("200 OK", "", JPEG)]);
        set(&base, "other-key").unwrap();
        assert!(!vault.join("tiles").join(satellite::LAYER).exists());
        assert_eq!(satellite_key(&state).unwrap().as_deref(), Some("other-key"));
        // Imagery that cannot be deleted keeps the old key, and says so in the user's words.
        std::fs::write(vault.join("tiles").join(satellite::LAYER), b"a file").unwrap();
        let (base, _) = esri(vec![("200 OK", "", JPEG)]);
        let kept_old = set(&base, "third-key").unwrap_err();
        assert_eq!(kept_old.code, Some("satellite.notSaved"));
        assert!(kept_old.params["detail"].as_str().is_some_and(|d| !d.is_empty()));
        assert_eq!(satellite_key(&state).unwrap().as_deref(), Some("other-key"));
        std::fs::remove_file(vault.join("tiles").join(satellite::LAYER)).unwrap();

        tile_cache::save_tile(&vault.join("tiles"), satellite::LAYER, 1, 0, 0, JPEG).unwrap();
        tauri::async_runtime::block_on(satellite_set_key(None, app.handle().clone())).unwrap();
        assert!(!known());
        assert!(!vault.join("tiles/esri").exists());

        // Tiles that cannot be deleted: the key stays, to try again.
        let (base, _) = esri(vec![("200 OK", "", JPEG)]);
        set(&base, "my-key").unwrap();
        std::fs::create_dir_all(vault.join("tiles")).unwrap();
        std::fs::write(vault.join("tiles/esri"), b"a file").unwrap();
        assert_eq!(set_satellite_key(&state, "http://unused", None).unwrap_err().code, Some("satellite.notRemoved"));
        assert!(known());
    }

    /// While the vault is being encrypted, restored or ridden over nothing is
    /// written; a locked one takes no key, in the clear least of all.
    #[test]
    fn a_satellite_key_waits_for_the_vault() {
        use satellite::fake::{esri, JPEG};
        let vault = crate::test_support::ScratchDir::new("satellite_busy");
        let app = crate::test_support::mock_app_at(&vault);
        let state = app.state::<AppState>();
        let set = || {
            let (base, _) = esri(vec![("200 OK", "", JPEG)]);
            set_satellite_key(&state, &base, Some("my-key".into()))
        };
        let kept = || crate::db::settings::get_setting(&state.db.lock().unwrap(), satellite::SETTING).unwrap();
        {
            let _busy = state.vault_flight.try_begin().unwrap();
            assert_eq!(set().unwrap_err().code, Some("vault.busy"));
            assert_eq!(set_satellite_key(&state, "http://unused", None).unwrap_err().code, Some("vault.busy"));
        }
        assert_eq!(kept(), None);
        let lock = crate::crypto::VaultLock {
            salt: String::new(),
            verifier: String::new(),
            nonce: String::new(),
            created_at: String::new(),
            scopes: crate::crypto::EncryptionScopes { activities: false, database: false, photos: true },
            disabling: None,
        };
        crate::crypto::write_vault_lock(&vault, &lock).unwrap();
        assert!(set().unwrap_err().message.contains("locked"));
        assert_eq!(kept(), None);
        *state.encryption_key.lock().unwrap() = Some([7; 32]);
        set().unwrap();
        assert!(kept().unwrap().starts_with("sealed:"));
    }
}
