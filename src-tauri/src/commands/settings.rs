use std::fs;
use std::path::{Path, PathBuf};

use tauri::{AppHandle, Emitter, Manager, State};

use crate::commands::vault_busy_in;
#[cfg(test)]
use crate::commands::vault_busy;
use crate::crypto;
use crate::db;
use crate::error::CommandError;
use crate::import::catch_up;
use crate::import::pipeline;
use crate::import::watcher;
use crate::state::AppState;
use crate::vault;

/// The satellite key (#418) sits among the settings, but is neither shown nor
/// set as one: it has commands of its own, which check and seal it.
fn not_a_secret(key: &str) -> Result<(), CommandError> {
    if key == crate::maps::satellite::SETTING {
        return Err("This setting has commands of its own".into());
    }
    Ok(())
}

#[tauri::command]
pub fn get_setting(key: String, state: State<AppState>) -> Result<Option<String>, CommandError> {
    not_a_secret(&key)?;
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(db::settings::get_setting(&conn, &key).map_err(|e| e.to_string())?)
}

#[tauri::command]
pub fn set_setting(key: String, value: String, state: State<AppState>) -> Result<(), CommandError> {
    not_a_secret(&key)?;
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    // The 3D world's places turned off take what was kept of them along (#441).
    if key == crate::maps::places::SETTING {
        return Ok(crate::maps::places::switch(&conn, &state.vault_path.join("tiles"), &value)?);
    }
    Ok(db::settings::set_setting(&conn, &key, &value).map_err(|e| e.to_string())?)
}

/// Maps a legal-document id from the UI to its bundled resource filename.
/// Doubles as the allowlist: anything else must not reach the filesystem.
fn legal_doc_file(doc: &str) -> Option<&'static str> {
    match doc {
        "license" => Some("LICENSE"),
        "exception" => Some("LICENSE-PLUGIN-EXCEPTION.md"),
        "antKey" => Some("LICENSE-ANT-KEY.md"),
        "notices" => Some("THIRD-PARTY-NOTICES.md"),
        _ => None,
    }
}

/// Legal texts shipped as bundle resources (tauri.conf.json `bundle.resources`),
/// surfaced in Settings → About so the app itself carries its license terms
/// (AGPLv3 §5(d) "Appropriate Legal Notices" friendliness for forks too).
#[tauri::command]
pub fn get_legal_text<R: tauri::Runtime>(doc: String, app: AppHandle<R>) -> Result<String, CommandError> {
    let file = legal_doc_file(&doc).ok_or(format!("Unknown legal document: {doc}"))?;
    let path = app
        .path()
        .resolve(file, tauri::path::BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    Ok(fs::read_to_string(path).map_err(|e| e.to_string())?)
}

/// Kick off a background geocoding pass now — called when the user flips the
/// "Automatic location names" toggle on, so existing activities get their
/// names without waiting for a restart or the next import. The pass itself
/// re-reads the setting and stops if it gets flipped back off.
#[tauri::command]
pub fn start_geocoding(app: AppHandle) {
    std::thread::spawn(move || {
        crate::import::geocoding::run_background_geocoding(&app);
    });
}

pub use db::watch_folders::WatchFolder;

#[derive(serde::Serialize)]
pub struct ScanResult {
    pub new_files: Vec<String>,
    pub import_result: Option<pipeline::ImportResult>,
}

#[tauri::command]
pub fn get_watch_folders(state: State<AppState>) -> Result<Vec<WatchFolder>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(db::watch_folders::list(&conn).map_err(|e| e.to_string())?)
}

#[tauri::command]
pub fn add_watch_folder(path: String, state: State<AppState>) -> Result<WatchFolder, CommandError> {
    add_watch_folder_core(&state, &path)
}

pub(crate) fn add_watch_folder_core(state: &AppState, path: &str) -> Result<WatchFolder, CommandError> {
    // Validate path exists
    if !Path::new(path).is_dir() {
        return Err(CommandError::coded("watch.noDirectory", format!("Directory does not exist: {}", path))
            .param("path", path));
    }
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(db::watch_folders::add(&conn, path).map_err(|e| e.to_string())?)
}

#[tauri::command]
pub fn remove_watch_folder(id: i64, state: State<AppState>) -> Result<(), CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(db::watch_folders::remove(&conn, id).map_err(|e| e.to_string())?)
}

/// The files a scan would import from the watch folders, plus the folders
/// it could not read. A folder that is not a directory right now — the
/// device is unplugged, or its metadata cannot even be read — is silently
/// nothing; an empty one likewise.
pub fn scan_targets(folders: &[String]) -> (Vec<String>, Vec<pipeline::FailedFile>) {
    let mut files = Vec::new();
    let mut failed = Vec::new();
    for folder in folders {
        let dir = Path::new(folder);
        if !dir.is_dir() {
            continue;
        }
        match pipeline::folder_files(dir) {
            Ok(found) => files.extend(found),
            Err(reason) => failed.push(pipeline::FailedFile { path: folder.clone(), reason }),
        }
    }
    (files, failed)
}

/// "Import Now": everything importable under the watch folders, through the
/// same path as a drop (locked-vault check, progress, monitoring batch,
/// geocoding); the pipeline skips what the vault already holds.
#[tauri::command]
pub async fn scan_watch_folders<R: tauri::Runtime>(app: AppHandle<R>) -> Result<ScanResult, CommandError> {
    let folders = {
        let state = app.state::<AppState>();
        // Checked here as well as in import_paths: a scan that finds only
        // unreadable folders returns before importing anything, and the
        // answer on a locked vault must still be "unlock it", not a count.
        crate::commands::import::ensure_vault_unlocked(&state)?;
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        db::watch_folders::list_paths(&conn).map_err(|e| e.to_string())?
    };
    let (new_files, unreadable) = tokio::task::spawn_blocking(move || scan_targets(&folders))
        .await
        .map_err(|e| format!("Task join error: {}", e))?;
    if new_files.is_empty() && unreadable.is_empty() {
        return Ok(ScanResult { new_files, import_result: None });
    }
    let mut result = if new_files.is_empty() {
        pipeline::ImportResult::default()
    } else {
        crate::commands::import::import_paths(app, new_files.clone()).await?
    };
    result.failed.extend(unreadable);
    Ok(ScanResult { new_files, import_result: Some(result) })
}

#[tauri::command]
pub fn get_vault_path(state: State<AppState>) -> Result<String, CommandError> {
    Ok(state.vault_path.to_string_lossy().to_string())
}

/// A boot-time vault error (e.g. the vault sits in a macOS-protected folder
/// and the app lacks Full Disk Access), or None when the vault opened fine.
/// Coded like a rejection (#244): the screen says it through `errorText`.
#[tauri::command]
pub fn get_vault_error(state: State<AppState>) -> Result<Option<CommandError>, CommandError> {
    Ok(state.vault_error.lock().map_err(|e| e.to_string())?.clone())
}

#[derive(Clone, serde::Serialize)]
struct RelocateProgress {
    processed: u64,
    total: u64,
}

/// Move the whole vault to a user-picked directory. Holds the DB lock for the
/// duration (no writes mid-move), swaps the live connection to the new
/// location, and persists it for the next launch. The caller restarts the app
/// afterwards: `AppState.vault_path` is immutable and the photo/tile
/// protocols and import services keep reading the old path until then.
#[tauri::command]
pub async fn relocate_vault<R: tauri::Runtime>(
    dest_path: String,
    app: AppHandle<R>,
    state: State<'_, AppState>,
) -> Result<String, CommandError> {
    let src = state.vault_path.clone();
    let db = state.db.clone();
    // The vault may be unlocked with the database scope encrypted — capture the
    // key ([u8; 32] is Copy) so the reopen after the move can open the keyed DB
    // rather than failing on a SQLCipher file opened as plaintext.
    let key = *state.encryption_key.lock().map_err(|e| e.to_string())?;

    tauri::async_runtime::spawn_blocking(move || {
        // One vault mutation at a time: moving the vault out from under a
        // running backup or restore would tear whichever loses the race.
        // Claimed before the connection swap, so failing here is side-effect-free.
        let flight_state = app.state::<AppState>();
        let _flight = flight_state.vault_flight.try_begin().ok_or_else(|| vault_busy_in(&flight_state.vault_flight))?;

        let config_dir = app
            .path()
            .app_config_dir()
            .map_err(|e| format!("No config dir: {}", e))?;

        let mut conn = db.lock().map_err(|e| e.to_string())?;

        // Flush the WAL and close the file connection before moving vault.db.
        conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
            .map_err(|e| format!("Failed to checkpoint database: {}", e))?;
        let placeholder = rusqlite::Connection::open_in_memory()
            .map_err(|e| format!("Failed to open placeholder db: {}", e))?;
        let old_conn = std::mem::replace(&mut *conn, placeholder);
        old_conn
            .close()
            .map_err(|(_, e)| format!("Failed to close database: {}", e))?;

        let progress = |processed: u64, total: u64| {
            let _ = app.emit("vault:relocate:progress", RelocateProgress { processed, total });
        };

        let reopen = |root: &Path| reopen_vault(root, key);

        match vault::relocate(&src, Path::new(&dest_path), &config_dir, &progress) {
            Ok(target) => {
                *conn = reopen(&target)?;
                // The app restarts from here: keep the vault-operation slot
                // taken until then (see switch_vault_core for why).
                std::mem::forget(_flight);
                Ok(target.to_string_lossy().to_string())
            }
            Err(e) => {
                // The move failed and was rolled back — reattach the old vault
                // so the app keeps working.
                *conn = reopen(&src)?;
                Err(e)
            }
        }
    })
    .await
    .map_err(|e| format!("Relocate task failed: {}", e))?
}

/// The vault's connection after a move, at `root`: keyed when that vault's
/// database scope is encrypted, plain otherwise. vault.lock lives inside the
/// vault, so it is read at `root`. A refusal stays coded (a vault too new
/// for this app reads as such in the toast).
fn reopen_vault(root: &Path, key: Option<[u8; 32]>) -> Result<rusqlite::Connection, CommandError> {
    // The file as well as the lock: a Disable that failed with the disk full
    // can leave the scope off over an encrypted database.
    let db_encrypted = crypto::read_vault_lock(root).ok().flatten().is_some_and(|l| l.scopes.database)
        || db::dbcrypt::is_encrypted(&root.join("vault.db")) == Ok(true);
    if db_encrypted {
        // Uncoded: relocate runs on an open vault, which holds its key.
        let key = key.ok_or("Vault is locked")?;
        crate::init_vault_encrypted(root, &key)
    } else {
        crate::init_vault(root)
    }
}

/// Point the app at a different vault root WITHOUT moving any data: write the
/// location marker and let the caller restart. Works from the boot-error
/// screen and from Settings alike — the current vault is left untouched on
/// disk, and the UI confirms that with the user before calling. With
/// `expect_existing` the picked folder must already hold a vault; otherwise
/// an empty folder (or its `Syzify` subfolder) gets a fresh vault on reboot,
/// never inside an existing vault.
#[tauri::command]
pub async fn switch_vault<R: tauri::Runtime>(
    dest_path: String,
    expect_existing: bool,
    app: AppHandle<R>,
) -> Result<String, CommandError> {
    // Off the main thread: the checks stat every ancestor of the pick, which
    // on a stale network volume can take seconds.
    tauri::async_runtime::spawn_blocking(move || {
        let config_dir = app
            .path()
            .app_config_dir()
            .map_err(|e| format!("No config dir: {}", e))?;
        let state = app.state::<AppState>();
        switch_vault_core(Path::new(&dest_path), expect_existing, &config_dir, &state)
            .map(|root| root.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Switch task failed: {}", e))?
}

/// The switch itself, `AppHandle`-free so it is testable. On success the
/// `vault_flight` slot is deliberately NOT released: the app is about to
/// restart, and until it does no backup/restore/encryption toggle may start —
/// the restart would tear it mid-way, and the marker already points the next
/// boot (and its stale-file scrubbers) at a different vault, so the damage
/// would sit in the old one unrepaired.
pub(crate) fn switch_vault_core(
    dest: &Path,
    expect_existing: bool,
    config_dir: &Path,
    state: &AppState,
) -> Result<PathBuf, CommandError> {
    let flight = state.vault_flight.try_begin().ok_or_else(|| vault_busy_in(&state.vault_flight))?;
    let root = if expect_existing {
        vault::resolve_existing_vault_root(dest)?
    } else {
        vault::resolve_new_vault_root(dest)?
    };
    // Compare canonical forms: APFS is case-insensitive and /tmp is a symlink,
    // and a marker spelled differently from the running root would later slip
    // past relocate's "into itself" checks.
    let current = vault::normalize_path(&state.vault_path)
        .unwrap_or_else(|_| state.vault_path.clone());
    if root == current {
        return Err(CommandError::coded("vault.alreadyCurrent", "This is already the current vault"));
    }
    // Fold the WAL into vault.db before leaving: people tend to copy or
    // archive a vault they just left by hand. Best effort — a background
    // writer may add to the WAL again before the restart, which SQLite
    // recovers on the next open anyway.
    {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
            .map_err(|e| format!("Failed to checkpoint database: {}", e))?;
    }
    vault::write_location_checked(config_dir, &root)?;
    std::mem::forget(flight);
    Ok(root)
}

/// Relaunch the app — used after a vault relocation so every service picks up
/// the new location. Refused while an indoor ride runs: the trainer would
/// not be let go, nor the ride saved.
#[tauri::command]
pub fn restart_app<R: tauri::Runtime>(app: AppHandle<R>) -> Result<(), CommandError> {
    crate::commands::training::ensure_no_ride(&app)?;
    app.restart();
}

// --- Device Detection ---

#[tauri::command]
pub fn get_detected_devices(
    state: State<AppState>,
) -> Result<Vec<crate::models::activity::DeviceStats>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(db::activities::get_detected_devices(&conn).map_err(|e| e.to_string())?)
}

#[derive(serde::Serialize)]
pub struct FilePreviewItem {
    pub path: String,
    pub filename: String,
    pub is_new: bool,
}

#[derive(serde::Serialize)]
pub struct FolderPreview {
    pub folder: String,
    pub files: Vec<FilePreviewItem>,
}

#[derive(serde::Serialize)]
pub struct ScanPreview {
    pub folders: Vec<FolderPreview>,
    pub total_files: usize,
    pub new_files: usize,
}

/// One file of a preview before the vault is asked about it: its hash, or
/// nothing when it could not be read (then it counts as new — the import
/// will say why it fails).
pub type PreviewFile = (String, String, Option<String>);

/// Walk the folders and hash every file: the slow half of a preview, done
/// without the DB lock so an import or the UI is not held up by it.
pub fn preview_files(folders: &[String]) -> Vec<(String, Vec<PreviewFile>)> {
    folders
        .iter()
        .filter(|f| Path::new(f).is_dir())
        .map(|folder| {
            let files = pipeline::folder_files(Path::new(folder))
                .unwrap_or_default()
                .into_iter()
                .map(|path_str| {
                    let path = PathBuf::from(&path_str);
                    let filename = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                    let hash = catch_up::content_hash(&path);
                    (path_str, filename, hash)
                })
                .collect();
            (folder.clone(), files)
        })
        .collect()
}

/// What "Import Now" would find: every file under the watch folders, marked
/// new or already in the vault. Files are read and hashed off the runtime
/// and without the DB lock; only the hash lookups take it.
#[tauri::command]
pub async fn preview_watch_folders<R: tauri::Runtime>(app: AppHandle<R>) -> Result<ScanPreview, CommandError> {
    let folders = {
        let state = app.state::<AppState>();
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        db::watch_folders::list_paths(&conn).map_err(|e| e.to_string())?
    };
    let hashed = tokio::task::spawn_blocking(move || preview_files(&folders))
        .await
        .map_err(|e| format!("Task join error: {}", e))?;

    let state = app.state::<AppState>();
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let mut preview = ScanPreview { folders: Vec::new(), total_files: 0, new_files: 0 };
    for (folder, files) in hashed {
        let mut folder_preview = FolderPreview { folder, files: Vec::new() };
        for (path, filename, hash) in files {
            let is_new = match hash {
                Some(h) => !db::raw_files::hash_exists(&conn, &h).unwrap_or(true),
                None => true,
            };
            preview.total_files += 1;
            if is_new {
                preview.new_files += 1;
            }
            folder_preview.files.push(FilePreviewItem { path, filename, is_new });
        }
        if !folder_preview.files.is_empty() {
            preview.folders.push(folder_preview);
        }
    }
    Ok(preview)
}

/// What arrived while Syzify was closed (#221): files under the watch
/// folders that changed since the previous catch-up, and files on device
/// volumes already mounted at launch, that the vault does not hold (see
/// `import::catch_up`). The frontend asks once the vault is open and offers
/// the answer the way it offers a watcher event (auto or ask).
#[tauri::command]
pub async fn catch_up_watch_files<R: tauri::Runtime>(app: AppHandle<R>) -> Result<Vec<String>, CommandError> {
    catch_up_files(app, crate::import::volume_monitor::mounted_device_files, catch_up::now_secs()).await
}

/// `catch_up_watch_files` with the device volumes and the clock passed in,
/// so a test neither walks the machine's real /Volumes nor waits an hour.
/// `started` is taken before anything is read: a file landing mid-scan is
/// the next catch-up's (and the running watcher's) to see.
async fn catch_up_files<R: tauri::Runtime>(
    app: AppHandle<R>,
    device_files: impl FnOnce() -> Vec<String> + Send + 'static,
    started: i64,
) -> Result<Vec<String>, CommandError> {
    let (folders, mark) = {
        let state = app.state::<AppState>();
        if state.vault_error.lock().map_err(|e| e.to_string())?.is_some() {
            return Err(CommandError::coded("vault.notOpen", "The vault is not open"));
        }
        crate::commands::import::ensure_vault_unlocked(&state)?;
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        let folders = db::watch_folders::list_paths(&conn).map_err(|e| e.to_string())?;
        (folders, catch_up::last_catch_up(&conn).map_err(|e| e.to_string())?)
    };
    // Read and hash off the runtime and without the DB lock, as a preview
    // does; a folder that cannot be read is Import Now's to report.
    let hashed = tokio::task::spawn_blocking(move || {
        // The vault's first catch-up offers nothing from the watch folders:
        // everything already there predates it, deleted activities included.
        let mut hashed = match mark {
            Some(mark) => catch_up::changed_files(scan_targets(&folders).0, catch_up::since_mark(mark, started)),
            None => Vec::new(),
        };
        hashed.extend(catch_up::changed_files(device_files(), i64::MIN));
        hashed
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?;
    let state = app.state::<AppState>();
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let unseen = catch_up::unseen_files(&conn, hashed).map_err(|e| e.to_string())?;
    catch_up::mark_catch_up(&conn, started).map_err(|e| e.to_string())?;
    Ok(unseen)
}

// --- Encryption ---

#[derive(serde::Serialize)]
pub struct EncryptionStatus {
    pub enabled: bool,
    pub locked: bool,
    pub scopes: crypto::EncryptionScopes,
}

#[tauri::command]
pub fn get_encryption_status(state: State<AppState>) -> Result<EncryptionStatus, CommandError> {
    let vault_lock = crypto::read_vault_lock(&state.vault_path)?;
    let key_guard = state.encryption_key.lock().map_err(|e| e.to_string())?;
    let has_key = key_guard.is_some();

    match vault_lock {
        Some(lock) => Ok(EncryptionStatus {
            enabled: true,
            locked: !has_key,
            scopes: lock.scopes,
        }),
        None => Ok(EncryptionStatus {
            enabled: false,
            locked: false,
            scopes: crypto::EncryptionScopes { activities: false, database: false, photos: false },
        }),
    }
}

// The three password commands below are async + spawn_blocking: PBKDF2 alone
// costs ~0.15s (release) to seconds (dev), and bulk file encryption scales
// with the vault. Running them synchronously would execute on the main
// thread, freezing the window (macOS beachball) and never letting the UI
// paint its own busy state.

#[tauri::command]
pub async fn unlock_vault(password: String, app: AppHandle) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || unlock_vault_blocking(&password, &app))
        .await
        .map_err(|e| format!("Unlock task failed: {}", e))?
}

/// Derive the key from `password`, verify it against vault.lock, and — if the
/// database scope is encrypted and the vault booted locked — open the real
/// keyed DB, swap out the in-memory placeholder, and start deferred services.
fn unlock_vault_blocking(password: &str, app: &AppHandle) -> Result<(), CommandError> {
    unlock_vault_core(password, &app.state::<AppState>())?;

    // Start the deferred background services now that the key is loaded — for
    // ALL scopes, not just database. Idempotent: a no-op if a plaintext vault
    // already started them at boot.
    crate::start_background_services(app);

    Ok(())
}

/// The AppHandle-free part of unlock, testable against a bare [`AppState`].
/// True when it finished a Disable that had only the lock left to remove
/// (#351): the vault is not encrypted any more. The frontend reads that from
/// the status after the unlock.
fn unlock_vault_core(password: &str, state: &AppState) -> Result<bool, CommandError> {
    // A failed Disable is locked before it has encrypted its files again:
    // unlocking then would run a second sweep over the same files.
    let _flight = state.vault_flight.try_begin().ok_or_else(|| vault_busy_in(&state.vault_flight))?;

    let mut lock = crypto::read_vault_lock(&state.vault_path)?.ok_or_else(|| {
        CommandError::coded("vault.noLock", "No vault.lock found — encryption is not enabled")
    })?;

    let key = derive_and_verify(password, &lock)?;

    // A Disable that did not finish (a crash).
    if let Some(before) = lock.disabling.take() {
        // The database scope goes by the file, not by what it was: "on" over
        // a database already decrypted would never open.
        let database = db::dbcrypt::is_encrypted(&state.vault_path.join("vault.db"))?;
        // Plain, and no ciphertext left in the files: all it had left was to
        // remove the lock. The user asked for it and gave the password, so
        // it is done now (#351).
        if !database && disable_has_only_the_lock_left(state, &key)? {
            // A plain vault is not unlocked again: what a crash left
            // half-written goes now.
            {
                let _conn = state.db.lock().map_err(|e| e.to_string())?;
                crypto::remove_parts(&state.vault_path);
            }
            crypto::remove_vault_lock(&state.vault_path)?;
            return Ok(true);
        }
        // Otherwise the file scopes it turned off come back, before anything
        // reads them, and the resume below encrypts again what it decrypted
        // (#329).
        lock.scopes = crypto::EncryptionScopes { database, ..before };
        crypto::write_vault_lock(&state.vault_path, &lock)?;
    }

    // Open the encrypted database on first unlock of a locked boot. `db_locked`
    // may be set even when the lock's flag says otherwise — a vault whose
    // database was encrypted but whose flag never got written (crash mid-enable)
    // still boots locked, and unlocking it heals the flag.
    {
        let mut db_locked = state.db_locked.lock().map_err(|e| e.to_string())?;
        if *db_locked {
            // A Disable that decrypted the database but could not reopen it
            // leaves it plain, and the lock says so too. Both have to: a lock
            // that says "encrypted" never opens a plain file put in its place.
            // A file that cannot be read is an error: opening a missing one
            // would make an empty database in its place.
            let encrypted = db::dbcrypt::is_encrypted(&state.vault_path.join("vault.db"))?;
            let plain = !encrypted && !lock.scopes.database;
            let real = if plain {
                crate::init_vault(&state.vault_path)?
            } else {
                crate::init_vault_encrypted(&state.vault_path, &key)?
            };
            {
                let mut conn = state.db.lock().map_err(|e| e.to_string())?;
                *conn = real;
            }
            *db_locked = false;

            // Self-heal: the DB opened with the key, so it really is encrypted
            // — make the lock say so if it didn't.
            if !plain && !lock.scopes.database {
                lock.scopes.database = true;
                crypto::write_vault_lock(&state.vault_path, &lock)?;
            }
        }
    }

    // Before the key is there for a writer to use, and with no import running
    // (a second unlock in one session): see `remove_parts`.
    {
        let _conn = state.db.lock().map_err(|e| e.to_string())?;
        crypto::remove_parts(&state.vault_path);
    }

    // Store the key before resuming, so the resume and any read use it.
    {
        let mut key_guard = state.encryption_key.lock().map_err(|e| e.to_string())?;
        *key_guard = Some(key);
    }

    // Finish any file encryption a crashed `enable` left incomplete: encrypt_all
    // skips `.enc`, so this is a no-op in steady state but guarantees the
    // enabled file scopes are fully encrypted after every unlock.
    //
    // BEST-EFFORT: the password is already verified and the database is open —
    // the unlock has SUCCEEDED. One unreadable file or folder (chmod 000, an
    // antivirus lock) must NOT turn every unlock into a permanent lockout. Log
    // and carry on; the straggler is retried on the next unlock.
    if let Err(e) = resume_file_encryption(state, &key, &lock) {
        eprintln!("unlock: file-encryption resume incomplete (will retry): {e}");
    }
    // Plugin secrets a crash left in the clear, the same way.
    if let Err(e) = seal_plain_secrets(state, &key) {
        eprintln!("unlock: plugin secrets resume incomplete (will retry): {e}");
    }

    Ok(false)
}

/// Whether a Disable under way, over a plain database, had done all but
/// remove the lock — nothing left under the key, so the salt guards nothing
/// any more (INV-1). What Disable itself makes sure of, made sure of again:
/// the database is open, the files hold no ciphertext, no ride's journal is
/// left, and the plugin secrets open. Those are decrypted here, last, as
/// Disable does: one that does not open keeps the lock.
fn disable_has_only_the_lock_left(state: &AppState, key: &[u8; 32]) -> Result<bool, String> {
    if *state.db_locked.lock().map_err(|e| e.to_string())? {
        return Ok(false);
    }
    if crypto::holds_ciphertext(&state.vault_path) || !crate::trainer::journal::pending(&state.vault_path).is_empty() {
        return Ok(false);
    }
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(crate::plugins::secrets::decrypt_all(&conn, key).is_ok() && crate::maps::satellite::unseal_key(&conn, key).is_ok())
}

/// Seal every plaintext plugin secret, and the user's satellite key (#418),
/// under the vault key (idempotent:
/// sealed rows are skipped). Runs when encryption is turned on and on every
/// unlock, so a secret stored during an enable, or left plain by a crash,
/// never stays in the clear inside an encrypted vault.
fn seal_plain_secrets(state: &AppState, key: &[u8; 32]) -> Result<usize, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    crate::maps::satellite::seal_key(&conn, key)?;
    crate::plugins::secrets::encrypt_all(&conn, key)
}

/// Re-run bulk file encryption for the enabled file scopes. Idempotent
/// (already-`.enc` files are skipped), so it both completes a crashed enable
/// and re-protects any file that somehow landed in plaintext.
fn resume_file_encryption(
    state: &AppState,
    key: &[u8; 32],
    lock: &crypto::VaultLock,
) -> Result<(), String> {
    if !lock.scopes.activities && !lock.scopes.photos {
        return Ok(());
    }
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    // Each on its own: what fails under raw/ must not leave photos in plaintext.
    let mut raw = Ok(0);
    if lock.scopes.activities {
        raw = reconcile_raw_paths(&conn, &state.vault_path).and_then(|_| {
            crypto::encrypt_all_raw_files(key, &state.vault_path, &mut |old, new| {
                db::raw_files::update_path(&conn, old, new)
                    .map_err(|e| format!("Failed to update raw_file path: {}", e))
            })
        });
    }
    let mut photos = Ok(0);
    if lock.scopes.photos {
        photos = reconcile_photo_paths(&conn, &state.vault_path).and_then(|_| {
            let known = known_photos(&conn)?;
            crypto::encrypt_all_photos(key, &state.vault_path, &|rel| known.contains(rel), &mut |old, new| {
                db::photos::update_path(&conn, old, new)
                    .map_err(|e| format!("Failed to update photo path: {}", e))
            })
        });
    }
    raw.and(photos).map(|_| ())
}

/// Derive the vault key from a password and confirm it matches the lock's
/// verifier. Shared by unlock and disable flows.
fn derive_and_verify(password: &str, lock: &crypto::VaultLock) -> Result<[u8; 32], CommandError> {
    let salt_bytes = hex::decode(&lock.salt)
        .map_err(|e| format!("Invalid salt in vault.lock: {}", e))?;
    let mut salt = [0u8; 32];
    if salt_bytes.len() != 32 {
        return Err("Invalid salt length in vault.lock".into());
    }
    salt.copy_from_slice(&salt_bytes);

    let key = crypto::derive_key(password, &salt);

    let verifier_bytes = hex::decode(&lock.verifier)
        .map_err(|e| format!("Invalid verifier in vault.lock: {}", e))?;
    let nonce_bytes = hex::decode(&lock.nonce)
        .map_err(|e| format!("Invalid nonce in vault.lock: {}", e))?;
    let mut nonce = [0u8; 12];
    if nonce_bytes.len() != 12 {
        return Err("Invalid nonce length in vault.lock".into());
    }
    nonce.copy_from_slice(&nonce_bytes);

    if !crypto::verify_password(&key, &verifier_bytes, &nonce) {
        return Err(CommandError::coded("vault.wrongPassword", "Wrong password"));
    }
    Ok(key)
}

/// Repair encryption crash drift: DB rows whose file sits on disk under the
/// other extension (`x` ↔ `x.enc`) are re-pointed at the real file.
fn reconcile_raw_paths(conn: &rusqlite::Connection, vault_path: &Path) -> Result<(), String> {
    let db_paths = db::raw_files::all_paths(conn).map_err(|e| e.to_string())?;
    for (old_path, new_path) in crypto::reconcile_paths(vault_path, &db_paths) {
        db::raw_files::update_path(conn, &old_path, &new_path)
            .map_err(|e| format!("Failed to reconcile raw_file path: {}", e))?;
    }
    Ok(())
}

// ─── Vault crypto failure model ─────────────────────────────────────────────
//
// enable / disable / unlock mutate three things with no transaction across
// them: the on-disk files, the live DB connection (SQLCipher swaps it), and
// vault.lock. A failure between steps must still leave ONE of three coherent
// states, never a half-state that loses data or serves an empty DB:
//
//   PLAINTEXT (disabled): no vault.lock, key = None, db_locked = false, the
//     live connection is a real plaintext DB. Reached only by a fully-successful
//     disable, or the full-undo of a fresh enable that encrypted nothing.
//   LOCKED (enabled, needs unlock): vault.lock present, db_locked = true,
//     key = None, the connection may be a placeholder. vault.db is
//     SQLCipher-encrypted, or plain with the database scope off (a disable
//     that decrypted it but could not reopen it); unlock opens either. A
//     restart boots locked; the UnlockModal re-derives the key and heals.
//     Every "we can't hold a working connection" error path settles here via
//     settle_locked_encrypted().
//   UNLOCKED (enabled, in use): vault.lock present, key = Some, db_locked =
//     false, the connection is keyed. The normal running state.
//
// Two invariants keep failures from destroying data:
//   INV-1  vault.lock (the ONLY copy of the salt) is removed ONLY when nothing
//          on disk is ciphertext — a plaintext-readable DB and no encrypted
//          files. While any ciphertext remains, the lock stays.
//   INV-2  no error path is left serving an in-memory placeholder while
//          reporting unlocked: it settles to LOCKED (key cleared), or, in a
//          fresh enable that encrypted nothing, reopens the plaintext DB.

/// Force the LOCKED terminal state: no working connection to the DB could be
/// held. The database scope goes by the file itself: "on" only when it is
/// encrypted for certain. Unlock heals "off" over an encrypted database, but
/// "on" over a plain one would never open (#211). Returns whether the lock
/// was written. Writes `scopes` (which MUST reflect what is
/// actually ciphertext on disk — the database plus any still-encrypted file
/// scopes, so the next unlock's resume pass finishes them instead of skipping
/// them), boots locked, and clears the in-memory key so status reports
/// locked=true (the UnlockModal appears and a restart+unlock re-opens the keyed
/// DB). Never removes the lock (INV-1).
fn settle_locked_encrypted(
    state: &AppState,
    lock: &mut crypto::VaultLock,
    scopes: crypto::EncryptionScopes,
) -> bool {
    let database = db::dbcrypt::is_encrypted(&state.vault_path.join("vault.db")) == Ok(true);
    lock.scopes = crypto::EncryptionScopes { database, ..scopes };
    lock.disabling = None;
    let written = crypto::write_vault_lock(&state.vault_path, lock).is_ok();
    if let Ok(mut dl) = state.db_locked.lock() {
        *dl = true;
    }
    if let Ok(mut k) = state.encryption_key.lock() {
        *k = None;
    }
    written
}

#[tauri::command]
pub async fn enable_encryption<R: tauri::Runtime>(
    password: String,
    scopes: crypto::EncryptionScopes,
    app: AppHandle<R>,
) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || enable_encryption_blocking(&password, scopes, &app))
        .await
        .map_err(|e| format!("Encryption task failed: {}", e))?
}

fn enable_encryption_blocking<R: tauri::Runtime>(
    password: &str,
    scopes: crypto::EncryptionScopes,
    app: &AppHandle<R>,
) -> Result<(), CommandError> {
    enable_encryption_core(password, scopes, &app.state::<AppState>())
}

/// The AppHandle-free part of enable, testable against a bare [`AppState`].
fn enable_encryption_core(
    password: &str,
    scopes: crypto::EncryptionScopes,
    state: &AppState,
) -> Result<(), CommandError> {
    // The heaviest vault mutation of all — the DB is re-encrypted in place
    // and every raw/photo file renamed to .enc — must not interleave with a
    // backup walking those same directories (or a restore/relocation moving
    // them). Claimed before anything is written, so a refusal changes nothing.
    let _flight = state.vault_flight.try_begin().ok_or_else(|| vault_busy_in(&state.vault_flight))?;
    // A left-over ride's journal would stay plain in an encrypted vault.
    crate::trainer::library::ensure_no_left_over_rides(state)?;

    if crypto::read_vault_lock(&state.vault_path)?.is_some() {
        return Err(CommandError::coded("encryption.alreadyEnabled", "Encryption is already enabled"));
    }
    if !scopes.any() {
        return Err(CommandError::coded("encryption.noScope", "Select at least one thing to encrypt"));
    }
    // A pre-restore-* quarantine holds a complete copy of a replaced vault
    // that no scope's bulk pass touches — enabling around it would leave the
    // old data in the clear INSIDE the "encrypted" vault (and relocate would
    // carry it along). It's data the user chose to keep, so never scrub it
    // silently: refuse and let them delete it or move it out first.
    let leftovers = crate::export::vault_backup::list_pre_restore_dirs(&state.vault_path);
    if !leftovers.is_empty() {
        let folders = leftovers.join(", ");
        return Err(CommandError::coded(
            "encryption.preRestoreLeftovers",
            format!(
                "The vault still contains data preserved by a restore ({folders}) that encryption would not cover. Delete it or move it out of the vault first"
            ),
        )
        .param("folders", folders));
    }

    let salt = crypto::generate_salt();
    let key = crypto::derive_key(password, &salt);
    let (verifier, nonce) = crypto::create_verifier(&key)?;

    // Store the key in memory BEFORE writing the lock's scopes on. A concurrent
    // writer gates on encryption_key_for = (lock scope AND in-memory key): if
    // the scope were on while the key were still None it would treat the vault
    // as plaintext and write an UNENCRYPTED file into a vault the user just
    // encrypted. Ordering key-first means every writer that sees the scope also
    // sees the key and encrypts; one that runs before the lock write sees no
    // scope and writes plaintext, which the bulk pass below then encrypts.
    {
        let mut key_guard = state.encryption_key.lock().map_err(|e| e.to_string())?;
        *key_guard = Some(key);
    }

    // Persist recovery data (salt/verifier) FIRST with every scope still false,
    // so a crash mid-enable never claims a scope whose data isn't encrypted yet.
    let mut lock = crypto::VaultLock {
        salt: hex::encode(salt),
        verifier: hex::encode(verifier),
        nonce: hex::encode(nonce),
        created_at: chrono::Utc::now().to_rfc3339(),
        scopes: crypto::EncryptionScopes { activities: false, database: false, photos: false },
        disabling: None,
    };
    crypto::write_vault_lock(&state.vault_path, &lock)?;

    // Database FIRST. It swaps the live connection, so its failure would leave a
    // dead placeholder that can't drive a file rollback — doing it before any
    // file is touched makes the plaintext-DB case a trivial rollback.
    if scopes.database {
        if let Err(e) = encrypt_database_in_place(&state, &key) {
            // The disk state — plaintext_db_readable — is the discriminator, NOT
            // whether the reopen happens to succeed: gating the undo on
            // init_vault() would settle a still-PLAINTEXT vault to LOCKED and
            // then fail every unlock (SQLCipher rejecting the plaintext file),
            // permanently locking the user out of intact data.
            if crate::plaintext_db_readable(&state.vault_path) {
                // DB is plaintext (INV-1: DB runs before any file, so nothing is
                // ciphertext). Removing the lock is correct. Reopen a working
                // connection — init_vault, else a bare open (plaintext_db_readable
                // just proved the file opens), so the session is never left on an
                // empty placeholder reporting disabled (INV-2).
                let conn = crate::init_vault(&state.vault_path)
                    .or_else(|_| {
                        rusqlite::Connection::open(state.vault_path.join("vault.db"))
                            .map_err(|e| e.to_string())
                    })
                    .unwrap_or_else(|_| rusqlite::Connection::open_in_memory().unwrap());
                *state.db.lock().map_err(|e| e.to_string())? = conn;
                let _ = crypto::remove_vault_lock(&state.vault_path);
                *state.encryption_key.lock().map_err(|e| e.to_string())? = None;
            } else {
                // DB is encrypted, only the reopen failed → LOCKED.
                settle_locked_encrypted(&state, &mut lock, scopes);
            }
            return Err(e.into());
        }
        lock.scopes.database = true;
        crypto::write_vault_lock(&state.vault_path, &lock)?;
    }

    // Files next. Flip their scopes ON in the lock BEFORE encrypting, so a
    // concurrent writer sees scope-on + the already-stored key and encrypts
    // (rather than writing plaintext).
    if scopes.activities || scopes.photos {
        lock.scopes.activities = scopes.activities;
        lock.scopes.photos = scopes.photos;
        crypto::write_vault_lock(&state.vault_path, &lock)?;

        // BEST-EFFORT, like the unlock resume pass. The vault is now genuinely
        // enabled (lock written, key held, DB encrypted if that scope ran), so a
        // file straggler must NOT trigger a rollback: rolling back here used to
        // delete vault.lock (the salt) while ciphertext could remain on disk —
        // permanent data loss. Any file left plaintext is re-encrypted by the
        // next unlock's resume pass (encrypt_all skips `.enc`); the lock and key
        // stay put so nothing is stranded.
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        if scopes.activities {
            if let Err(e) = reconcile_raw_paths(&conn, &state.vault_path).and_then(|_| {
                crypto::encrypt_all_raw_files(&key, &state.vault_path, &mut |old, new| {
                    db::raw_files::update_path(&conn, old, new)
                        .map_err(|e| format!("Failed to update raw_file path: {}", e))
                })
            }) {
                eprintln!("enable: raw-file encryption incomplete (resumes on unlock): {e}");
            }
        }
        if scopes.photos {
            if let Err(e) = reconcile_photo_paths(&conn, &state.vault_path).and_then(|_| {
                let known = known_photos(&conn)?;
                crypto::encrypt_all_photos(&key, &state.vault_path, &|rel| known.contains(rel), &mut |old, new| {
                    db::photos::update_path(&conn, old, new)
                        .map_err(|e| format!("Failed to update photo path: {}", e))
                })
            }) {
                eprintln!("enable: photo encryption incomplete (resumes on unlock): {e}");
            }
        }
    }

    // Plugin secrets: sealed under the key whatever the scopes (a token must
    // not sit in the clear because only `activities` was chosen). Best-effort
    // like the files — the unlock resume pass finishes a straggler.
    if let Err(e) = seal_plain_secrets(state, &key) {
        eprintln!("enable: plugin secrets sealing incomplete (resumes on unlock): {e}");
    }

    Ok(())
}

/// Encrypt the open vault database in place: checkpoint + close the live
/// connection, run the SQLCipher export, and reopen keyed. Holds the DB lock
/// throughout so no query runs against a half-swapped file.
fn encrypt_database_in_place(state: &AppState, key: &[u8; 32]) -> Result<(), String> {
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    let _ = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
    *conn = rusqlite::Connection::open_in_memory().map_err(|e| e.to_string())?;

    let db_path = state.vault_path.join("vault.db");
    db::dbcrypt::encrypt_database(&db_path, key)?;
    *conn = crate::init_vault_encrypted(&state.vault_path, key)?;
    Ok(())
}

/// Reverse of [`encrypt_database_in_place`].
fn decrypt_database_in_place(state: &AppState, key: &[u8; 32]) -> Result<(), String> {
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    let _ = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
    *conn = rusqlite::Connection::open_in_memory().map_err(|e| e.to_string())?;

    let db_path = state.vault_path.join("vault.db");
    db::dbcrypt::decrypt_database(&db_path, key)?;
    *conn = crate::init_vault(&state.vault_path)?;
    Ok(())
}

/// Decrypt every `.enc` raw file and photo, deliberately ignoring which scopes
/// the lock claims: disable discards the key forever, so ANY ciphertext left
/// behind (e.g. a file encrypted outside its scope by an older build) would be
/// unrecoverable. Non-`.enc` files are skipped, so out-of-scope sweeps are
/// cheap no-ops.
fn decrypt_all_vault_files(
    conn: &rusqlite::Connection,
    vault_path: &Path,
    key: &[u8; 32],
) -> Result<(), String> {
    reconcile_raw_paths(conn, vault_path)?;
    crypto::decrypt_all_raw_files(key, vault_path, &mut |old, new| {
        db::raw_files::update_path(conn, old, new)
            .map_err(|e| format!("Failed to update raw_file path: {}", e))
    })?;
    reconcile_photo_paths(conn, vault_path)?;
    crypto::decrypt_all_photos(key, vault_path, &mut |old, new| {
        db::photos::update_path(conn, old, new)
            .map_err(|e| format!("Failed to update photo path: {}", e))
    })?;
    Ok(())
}

/// Photo-path crash-drift repair (the photo analogue of reconcile_raw_paths).
fn reconcile_photo_paths(conn: &rusqlite::Connection, vault_path: &Path) -> Result<(), String> {
    let db_paths = db::photos::all_paths(conn).map_err(|e| e.to_string())?;
    for (old_path, new_path) in crypto::reconcile_paths(vault_path, &db_paths) {
        db::photos::update_path(conn, &old_path, &new_path)
            .map_err(|e| format!("Failed to reconcile photo path: {}", e))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn disable_encryption<R: tauri::Runtime>(password: String, app: AppHandle<R>) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || disable_encryption_blocking(&password, &app))
        .await
        .map_err(|e| format!("Decryption task failed: {}", e))?
}

fn disable_encryption_blocking<R: tauri::Runtime>(password: &str, app: &AppHandle<R>) -> Result<(), CommandError> {
    disable_encryption_core(password, &app.state::<AppState>())
}

/// The AppHandle-free part of disable, testable against a bare [`AppState`].
fn disable_encryption_core(password: &str, state: &AppState) -> Result<(), CommandError> {
    // Same vault-wide gate as enable: the decrypt sweep renames every .enc
    // back while a concurrent backup/restore/relocation would be walking or
    // moving those same directories.
    let _flight = state.vault_flight.try_begin().ok_or_else(|| vault_busy_in(&state.vault_flight))?;
    // A left-over ride's journal sealed under the key that is about to go
    // would never open again.
    crate::trainer::library::ensure_no_left_over_rides(state)?;

    let mut lock = crypto::read_vault_lock(&state.vault_path)?
        .ok_or_else(|| CommandError::coded("encryption.notEnabled", "Encryption is not enabled"))?;

    let key = derive_and_verify(password, &lock)?;
    if *state.db_locked.lock().map_err(|e| e.to_string())? {
        return Err(CommandError::coded("vault.locked", "The vault is locked — unlock it first"));
    }

    // Before anything changes: is the database encrypted? The file says, not
    // the lock: a failed Disable that could not write the scopes back leaves
    // them off over an encrypted vault.db, and removing the lock then would
    // lose the salt (INV-1). A file that cannot be read now stops it here.
    let db_encrypted = db::dbcrypt::is_encrypted(&state.vault_path.join("vault.db"))?;
    // What a failed Disable goes back to. One that did not finish before
    // left the scopes off and kept them in `disabling` (#329): the file
    // scopes from there, the database by the file.
    let orig_scopes = match lock.disabling {
        Some(before) => crypto::EncryptionScopes { database: db_encrypted, ..before },
        None => lock.scopes,
    };

    // A file that does not open would stop the sweep half-way. Refuse, naming
    // every such file (#211).
    let unreadable = crypto::unreadable_files(&key, &state.vault_path);
    if !unreadable.is_empty() {
        return Err(unreadable_refusal(&unreadable));
    }

    // Plugin secrets next, while everything else is still as it was: a
    // row that does not open under this key leaves the vault exactly as
    // enabled as before, with the plugin named so the user can sign out
    // of it or uninstall it and try again. (The slot is held: no plugin
    // writes a secret meanwhile. If a later step fails and the vault
    // settles LOCKED, the unlock resume pass seals these rows again.)
    {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        crate::plugins::secrets::decrypt_all(&conn, &key).map_err(secrets_refusal)?;
        crate::maps::satellite::unseal_key(&conn, &key)?;
    }

    // Turn every scope OFF in the lock up front (keeping it on disk for its
    // salt/verifier so a crash mid-disable is still resumable). encryption_key_for
    // now returns None, so a concurrent attach/import writes PLAINTEXT — without
    // this a writer waking after the decrypt sweep but before the lock is
    // removed would see scopes still on + the key still loaded, encrypt a NEW
    // .enc, and that file becomes unrecoverable the moment the key is discarded.
    // The database scope too, though vault.db is decrypted last: after a crash,
    // "off" over an encrypted database heals at unlock, while "on" over a
    // plaintext one would never open.
    if let Err(e) = begin_disable(&state.vault_path, &mut lock, orig_scopes) {
        reseal_after_failed_disable(state, &key, &mut lock, orig_scopes);
        return Err(e.into());
    }

    // Files before the database: a sweep that fails (a full disk, a file that
    // went bad since the check above) must not leave vault.db in plaintext.
    // Scope-agnostic: decrypts every .enc regardless of scope.
    let sweep = {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        decrypt_all_vault_files(&conn, &state.vault_path, &key)
    };
    if let Err(e) = sweep {
        // Some .enc remain, so the lock and the key stay (INV-1). Nothing but
        // files has changed: put them back, and Disable can be tried again.
        reseal_after_failed_disable(state, &key, &mut lock, orig_scopes);
        return Err(e.into());
    }

    // Database: turn the connection back to plaintext (uses the still-held key).
    if db_encrypted {
        if let Err(e) = decrypt_database_in_place(&state, &key) {
            settle_after_failed_decrypt(state, &key, &mut lock, orig_scopes);
            return Err(e.into());
        }
    }

    // Remove vault.lock only after everything is back to plaintext — while it
    // exists, a partial disable can always be resumed with the password. If the
    // remove fails, propagate the error and KEEP the key: returning Ok while a
    // stray lock lingers (and the key was cleared) would flip status to
    // encrypted+locked over a fully-plaintext vault and pop the UnlockModal.
    // With the key kept, status stays enabled+unlocked and a retry completes.
    crypto::remove_vault_lock(&state.vault_path)?;

    let mut key_guard = state.encryption_key.lock().map_err(|e| e.to_string())?;
    *key_guard = None;

    Ok(())
}

/// The lock as a Disable under way leaves it: every scope off, and what they
/// were beside them for a crash before the end (#329). The tests make their
/// crashes with it too.
fn begin_disable(
    vault_path: &Path,
    lock: &mut crypto::VaultLock,
    scopes: crypto::EncryptionScopes,
) -> Result<(), String> {
    lock.scopes = crypto::EncryptionScopes { activities: false, database: false, photos: false };
    lock.disabling = Some(scopes);
    crypto::write_vault_lock(vault_path, lock)
}

/// A step of a failed Disable's way back: the next unlock tries again what
/// fails here.
fn best_effort<T>(what: &str, result: Result<T, String>) {
    if let Err(e) = result {
        eprintln!("disable: {what} not put back: {e}");
    }
}

/// A Disable that stopped with the database untouched: the lock's scopes as
/// they were, then the files and plugin secrets already decrypted sealed again.
fn reseal_after_failed_disable(
    state: &AppState,
    key: &[u8; 32],
    lock: &mut crypto::VaultLock,
    scopes: crypto::EncryptionScopes,
) {
    lock.scopes = scopes;
    lock.disabling = None;
    best_effort("the lock's scopes", crypto::write_vault_lock(&state.vault_path, lock));
    best_effort("files", resume_file_encryption(state, key, lock));
    best_effort("plugin secrets", seal_plain_secrets(state, key));
}

/// A Disable whose database step failed. The connection is a dead placeholder,
/// over a database still encrypted or (only the reopen failed) already plain:
/// settle to LOCKED with the ORIGINAL file scopes, and unlock opens either.
/// The files are plaintext by now, so encrypt them again at once. There is no
/// database to repoint their rows in; the unlock's reconcile does that, going
/// by the scopes in the lock — so not when the lock could not be written.
fn settle_after_failed_decrypt(
    state: &AppState,
    key: &[u8; 32],
    lock: &mut crypto::VaultLock,
    scopes: crypto::EncryptionScopes,
) {
    if !settle_locked_encrypted(state, lock, scopes) {
        return;
    }
    let mut no_rows = |_: &str, _: &str| Ok(());
    if scopes.activities {
        best_effort("raw files", crypto::encrypt_all_raw_files(key, &state.vault_path, &mut no_rows));
    }
    if scopes.photos {
        // No database to tell the vault's photos behind a link from anything
        // else there: those wait for the unlock's resume, which has one.
        best_effort("photos", crypto::encrypt_all_photos(key, &state.vault_path, &|_| false, &mut no_rows));
    }
}

/// The vault's photo files, full size and thumbnails, by the paths their
/// rows give — what the photo sweep may encrypt behind a link (#353).
fn known_photos(conn: &rusqlite::Connection) -> Result<std::collections::HashSet<String>, String> {
    let paths = db::photos::all_paths(conn).map_err(|e| format!("Failed to read photo paths: {e}"))?;
    Ok(paths.into_iter().collect())
}

/// How many unreadable files the refusal names; the rest are a "+N".
const UNREADABLE_NAMED: usize = 10;

/// Why Disable refused to start: the files and folders that do not open, by
/// name — the first ones in the text, every one in `all` (#331), for the
/// screen to hand over whole.
fn unreadable_refusal(unreadable: &[String]) -> CommandError {
    let mut files = unreadable[..unreadable.len().min(UNREADABLE_NAMED)].join(", ");
    if unreadable.len() > UNREADABLE_NAMED {
        files.push_str(&format!(", … (+{})", unreadable.len() - UNREADABLE_NAMED));
    }
    CommandError::coded(
        "encryption.unreadableFiles",
        format!(
            "Nothing was changed. These files or folders in the vault could not be opened: {files}. Make sure they are downloaded and readable, and that the drive they are on is connected, or put good copies of just these in their place, then try again. You can also move them out of the vault. Keep a copy of vault.lock with them, and keep your password: both are needed to decrypt them. Do not put that vault.lock back into this vault once encryption is off"
        ),
    )
    .param("files", files)
    .param("all", unreadable.to_vec())
}

#[tauri::command]
pub fn restart_watcher<R: tauri::Runtime>(
    app_handle: tauri::AppHandle<R>,
    state: State<AppState>,
) -> Result<(), CommandError> {
    // Stop existing watcher (drop it)
    {
        let mut wh = state.watcher_handle.lock().map_err(|e| e.to_string())?;
        *wh = None;
    }

    // Read current watch folders
    let paths = watcher::get_watch_paths_from_db(&app_handle);

    if paths.is_empty() {
        return Ok(());
    }

    // Start new watcher
    let w = watcher::start_watching(app_handle, paths)?;
    let mut wh = state.watcher_handle.lock().map_err(|e| e.to_string())?;
    *wh = Some(w);

    Ok(())
}

/// Manual update check (Settings → About). The only network call happens
/// on the user's click — see `crate::updates` for the privacy contract.
#[tauri::command]
pub async fn check_for_updates() -> Result<crate::models::update::UpdateCheck, CommandError> {
    tauri::async_runtime::spawn_blocking(crate::updates::check)
        .await
        .map_err(|e| format!("Update check task failed: {}", e))?
}

/// Download the signed update bundle, install it and restart. Only reachable
/// from the Settings row after an explicit manual check — this never runs on
/// its own. The updater plugin re-reads `latest.json` itself and verifies the
/// minisign signature against the public key baked into tauri.conf.json
/// before touching the installed app; on success `restart()` never returns.
#[tauri::command]
pub async fn install_update<R: tauri::Runtime>(app: AppHandle<R>) -> Result<(), CommandError> {
    use tauri::Emitter;
    use tauri_plugin_updater::UpdaterExt;
    // It ends with a restart: not under a ride.
    crate::commands::training::ensure_no_ride(&app)?;
    let update = app
        .updater()
        .map_err(|e| format!("Updater unavailable: {}", e))?
        .check()
        .await
        .map_err(lookup_failed)?
        // The Settings row only shows the install button after the manual
        // check saw a newer release on api.github.com; the updater re-checks
        // against latest.json, which can lag a freshly published release.
        .ok_or_else(not_downloadable_yet)?;
    let progress = app.clone();
    let mut downloaded: u64 = 0;
    update
        .download_and_install(
            move |chunk, total| {
                downloaded += chunk as u64;
                let _ = progress.emit(
                    "update:progress",
                    serde_json::json!({ "downloaded": downloaded, "total": total }),
                );
            },
            || {},
        )
        .await
        .map_err(install_failed)?;
    // A ride begun while the update downloaded: it stays installed for the
    // next start, the ride goes on.
    restart_app(app)
}

/// A plugin secret that does not open stops Disable in coded words, the
/// plugin and the secret named; the database's failure is its own words.
fn secrets_refusal(e: crate::plugins::secrets::DecryptAllError) -> CommandError {
    use crate::plugins::secrets::DecryptAllError;
    match e {
        DecryptAllError::Unopenable { plugin, name } => CommandError::coded(
            "encryption.pluginSecrets",
            format!(
                "Plugin secrets could not be decrypted — secret \"{name}\" of plugin {plugin}. Sign out of that plugin or uninstall it, then try again"
            ),
        )
        .param("plugin", plugin)
        .param("name", name),
        DecryptAllError::Db(e) => e.into(),
    }
}

/// The updater could not read `latest.json`: the network's or GitHub's words.
fn lookup_failed(e: impl std::fmt::Display) -> CommandError {
    CommandError::coded("updates.lookupFailed", format!("Update lookup failed: {e}")).param("detail", e.to_string())
}

/// Why `download_and_install` refused. A signature that names no version,
/// or another than the feed announces, means a tampered feed (#322: every
/// release is signed for its version, the release workflow sees to it):
/// said in the user's words — the plugin's own ("re-sign and re-publish…")
/// are a publisher's.
fn install_failed(e: tauri_plugin_updater::Error) -> CommandError {
    use tauri_plugin_updater::Error;
    match e {
        Error::SignedVersionMismatch { .. } | Error::MissingSignedVersion => CommandError::coded(
            "updates.signedVersion",
            "This update is not the version it claims to be, so it was not installed. Download Syzify from its release page instead.",
        ),
        other => install_error(other),
    }
}

/// The download or the signature check failed.
fn install_error(e: impl std::fmt::Display) -> CommandError {
    CommandError::coded("updates.installFailed", format!("Update install failed: {e}")).param("detail", e.to_string())
}

fn not_downloadable_yet() -> CommandError {
    CommandError::coded(
        "updates.notDownloadable",
        "The update isn't downloadable yet — retry in a few minutes, or use the release page",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::raw_file::RawFile;
    use crate::test_support::ScratchDir;
    use sha2::{Digest, Sha256};
    use std::sync::{Arc, Mutex};

    fn test_state(vault: &Path) -> AppState {
        test_state_with(vault, crate::db::test_db())
    }

    /// A scan lists what its folders hold and skips a folder that is not
    /// there (device unplugged) or holds nothing, without a failure.
    #[test]
    fn scan_targets_lists_files_and_skips_absent_and_empty_folders() {
        let root = ScratchDir::new("scan");
        fs::create_dir_all(root.join("garmin/Activity")).unwrap();
        fs::write(root.join("garmin/Activity/1.fit"), b"x").unwrap();
        fs::write(root.join("garmin/Activity/readme.txt"), b"x").unwrap();
        fs::create_dir_all(root.join("empty")).unwrap();
        let folders = vec![
            root.join("garmin").to_str().unwrap().to_string(),
            root.join("empty").to_str().unwrap().to_string(),
            root.join("unplugged").to_str().unwrap().to_string(),
        ];
        let (files, failed) = scan_targets(&folders);
        assert_eq!(files, vec![root.join("garmin/Activity/1.fit").to_str().unwrap().to_string()]);
        assert!(failed.is_empty());
    }

    /// A folder the app cannot read is a named failure of the scan, so the
    /// import summary counts it instead of pretending it was empty.
    #[cfg(unix)]
    #[test]
    fn scan_targets_names_an_unreadable_folder() {
        use std::os::unix::fs::PermissionsExt;
        let root = ScratchDir::new("scan-locked");
        fs::set_permissions(&root, fs::Permissions::from_mode(0o000)).unwrap();
        let lock_holds = fs::read_dir(&root).is_err();
        let (files, failed) = scan_targets(&[root.to_str().unwrap().to_string()]);
        fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
        if lock_holds {
            assert!(files.is_empty());
            assert_eq!(failed.len(), 1);
            assert_eq!(failed[0].path, root.to_str().unwrap());
            assert!(failed[0].reason.starts_with("Failed to read folder"), "{}", failed[0].reason);
        }
    }

    /// The two watch-folder commands end to end on a mock app: a scan of
    /// an empty folder imports nothing; a preview marks a file the vault
    /// does not hold as new; a scan reports a file it cannot parse.
    #[test]
    fn watch_folder_commands_scan_and_preview_on_a_mock_app() {
        let vault = ScratchDir::new("watch-cmds");
        let watched = vault.join("watched");
        fs::create_dir_all(&watched).unwrap();
        let state = test_state(&vault);
        {
            let conn = state.db.lock().unwrap();
            db::watch_folders::add(&conn, watched.to_str().unwrap()).unwrap();
        }
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        app.manage(state);
        let handle = app.handle().clone();

        let empty = tauri::async_runtime::block_on(scan_watch_folders(handle.clone())).unwrap();
        assert!(empty.new_files.is_empty());
        assert!(empty.import_result.is_none());

        fs::write(watched.join("ride.fit"), b"not a fit file").unwrap();
        let preview = tauri::async_runtime::block_on(preview_watch_folders(handle.clone())).unwrap();
        assert_eq!((preview.total_files, preview.new_files), (1, 1));
        assert_eq!(preview.folders[0].files[0].filename, "ride.fit");
        assert!(preview.folders[0].files[0].is_new);

        let scanned = tauri::async_runtime::block_on(scan_watch_folders(handle)).unwrap();
        assert_eq!(scanned.new_files.len(), 1);
        let result = scanned.import_result.unwrap();
        assert_eq!(result.imported, 0);
        assert_eq!(result.failed.len(), 1);
        assert!(result.failed[0].path.ends_with("ride.fit"), "{}", result.failed[0].path);
    }

    fn raw_file_with_hash(hash: &str) -> RawFile {
        RawFile {
            id: format!("rf-{hash}"),
            activity_id: None,
            path_in_vault: format!("raw/{hash}.fit"),
            original_path: None,
            format: "fit".into(),
            hash_sha256: hash.into(),
            imported_at: String::new(),
            parse_status: "ok".into(),
            failure_reason: None,
        }
    }

    fn mock_app_with(state: AppState) -> tauri::App<tauri::test::MockRuntime> {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        app.manage(state);
        app
    }

    fn mark(app: &tauri::App<tauri::test::MockRuntime>) -> Option<i64> {
        let state = app.state::<AppState>();
        let conn = state.db.lock().unwrap();
        catch_up::last_catch_up(&conn).unwrap()
    }

    fn set_mark(app: &tauri::App<tauri::test::MockRuntime>, at: i64) {
        let state = app.state::<AppState>();
        let conn = state.db.lock().unwrap();
        catch_up::mark_catch_up(&conn, at).unwrap();
    }

    /// The launch catch-up end to end on a mock app (#221):
    /// - the vault's first catch-up offers nothing from the watch folders and
    ///   sets the mark; a mounted device is checked against the vault alone;
    /// - after the mark, a file the vault holds stays quiet, a new one in a
    ///   watch folder and a new one on a mounted device are offered, and the
    ///   device's copy of the watch-folder file is not offered twice;
    /// - a watch-folder file that changed before the mark (less the slack)
    ///   is not offered again, even though the vault still lacks it (a
    ///   deleted activity, a file that never parses); a device's file is —
    ///   its FAT dates a ride by the watch, not by the copy.
    #[test]
    fn catch_up_offers_what_arrived_since_the_last_one() {
        let vault = ScratchDir::new("catch-up");
        let watched = vault.join("watched");
        let device = vault.join("GARMIN/Garmin/Activity");
        fs::create_dir_all(&watched).unwrap();
        fs::create_dir_all(&device).unwrap();
        fs::write(watched.join("old.fit"), b"old ride").unwrap();
        fs::write(watched.join("new.fit"), b"new ride").unwrap();
        fs::write(device.join("new.fit"), b"new ride").unwrap();
        fs::write(device.join("edge.fit"), b"edge ride").unwrap();
        let state = test_state(&vault);
        {
            let conn = state.db.lock().unwrap();
            db::watch_folders::add(&conn, watched.to_str().unwrap()).unwrap();
            let old = catch_up::content_hash(&watched.join("old.fit")).unwrap();
            db::raw_files::insert_raw_file(&conn, &raw_file_with_hash(&old)).unwrap();
        }
        let app = mock_app_with(state);
        let device_files = {
            let device = device.clone();
            move || {
                vec![
                    device.join("new.fit").to_str().unwrap().to_string(),
                    device.join("edge.fit").to_str().unwrap().to_string(),
                ]
            }
        };
        let run = |f: &(dyn Fn() -> Vec<String> + Sync), now: i64| {
            let files = f();
            let mut offered =
                tauri::async_runtime::block_on(catch_up_files(app.handle().clone(), move || files, now)).unwrap();
            offered.sort();
            offered
        };
        let path = |p: &Path| p.to_str().unwrap().to_string();
        let now = catch_up::now_secs();

        assert_eq!(
            run(&device_files, now),
            vec![path(&device.join("edge.fit")), path(&device.join("new.fit"))],
            "the first catch-up takes nothing from the watch folders"
        );
        assert_eq!(mark(&app), Some(now));

        set_mark(&app, 0);
        let mut expected = vec![path(&device.join("edge.fit")), path(&watched.join("new.fit"))];
        expected.sort();
        assert_eq!(run(&device_files, now), expected);
        assert_eq!(mark(&app), Some(now), "a catch-up moves the mark");

        // A mark from a clock that ran ahead is capped at now.
        set_mark(&app, now + 86_400);
        assert_eq!(run(&device_files, now), expected, "a future mark is capped at now");

        // The mark, not this launch's clock, sets the window.
        set_mark(&app, now - 60);
        assert_eq!(run(&device_files, now + 86_400), expected, "the window opens at the mark");

        // A day on: the files changed long before the mark.
        let later = now + 86_400;
        set_mark(&app, later);
        assert_eq!(
            run(&device_files, later),
            vec![path(&device.join("edge.fit")), path(&device.join("new.fit"))],
            "only the device is offered again"
        );
    }

    /// The command itself, on the machine's real mount points: whatever is
    /// plugged in, a fresh vault answers without an error and sets the mark.
    #[test]
    fn catch_up_command_runs_against_the_real_volumes() {
        let vault = ScratchDir::new("catch-up-cmd");
        let app = mock_app_with(test_state(&vault));
        assert!(tauri::async_runtime::block_on(catch_up_watch_files(app.handle().clone())).is_ok());
        assert!(mark(&app).is_some());
    }

    /// A locked vault is refused before anything is read or marked, and so
    /// is a vault that failed to open (its connection is a placeholder).
    #[test]
    fn catch_up_refuses_a_locked_or_failed_vault() {
        let vault = ScratchDir::new("catch-up-locked");
        crypto::write_vault_lock(&vault, &lock_with(true, false)).unwrap();
        let app = mock_app_with(test_state(&vault));
        let err = tauri::async_runtime::block_on(catch_up_files(app.handle().clone(), Vec::new, catch_up::now_secs()))
            .unwrap_err();
        assert_eq!(err.code, Some("vault.locked"));
        assert_eq!(mark(&app), None);

        let vault = ScratchDir::new("catch-up-failed");
        let state = test_state(&vault);
        *state.vault_error.lock().unwrap() = Some("migrations failed".into());
        let app = mock_app_with(state);
        let err = tauri::async_runtime::block_on(catch_up_files(app.handle().clone(), Vec::new, catch_up::now_secs()))
            .unwrap_err();
        assert_eq!(err, CommandError::coded("vault.notOpen", "The vault is not open"));
    }

    /// A preview hashes what it can read and leaves the unreadable marked
    /// as "no hash" (new), per folder, absent folders skipped.
    #[test]
    fn preview_files_hashes_per_folder() {
        let root = ScratchDir::new("preview");
        fs::create_dir_all(root.join("w")).unwrap();
        fs::write(root.join("w/ride.fit"), b"hello").unwrap();
        let folders = vec![root.join("w").to_str().unwrap().to_string(), root.join("gone").to_str().unwrap().to_string()];
        let out = preview_files(&folders);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].0, folders[0]);
        let (path, name, hash) = &out[0].1[0];
        assert!(path.ends_with("w/ride.fit"));
        assert_eq!(name, "ride.fit");
        assert_eq!(hash.as_deref(), Some(&*hex::encode(Sha256::digest(b"hello"))));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let locked = root.join("w/locked.fit");
            fs::write(&locked, b"secret").unwrap();
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
            let lock_holds = fs::read(&locked).is_err();
            let out = preview_files(&folders[..1]);
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o644)).unwrap();
            if lock_holds {
                let unreadable = out[0].1.iter().find(|(_, n, _)| n == "locked.fit").unwrap();
                assert!(unreadable.2.is_none());
            }
        }
    }

    /// The allowlist is the only path from a UI string to the filesystem —
    /// every id maps to a bundled resource, everything else is rejected.
    #[test]
    fn legal_doc_allowlist() {
        assert_eq!(legal_doc_file("license"), Some("LICENSE"));
        assert_eq!(legal_doc_file("exception"), Some("LICENSE-PLUGIN-EXCEPTION.md"));
        assert_eq!(legal_doc_file("antKey"), Some("LICENSE-ANT-KEY.md"));
        assert_eq!(legal_doc_file("notices"), Some("THIRD-PARTY-NOTICES.md"));
        // Each is bundled: the app carries what it says.
        let conf = include_str!("../../tauri.conf.json");
        for doc in ["license", "exception", "antKey", "notices"] {
            let file = legal_doc_file(doc).unwrap();
            assert!(conf.contains(&format!("\"../{file}\": \"{file}\"")), "{file} is a bundle resource");
        }
        assert_eq!(legal_doc_file("../../etc/passwd"), None);
        assert_eq!(legal_doc_file(""), None);
    }

    fn test_state_with(vault: &Path, conn: rusqlite::Connection) -> AppState {
        AppState {
            db: Arc::new(Mutex::new(conn)),
            vault_path: vault.to_path_buf(),
            encryption_key: Mutex::new(None),
            watcher_handle: Mutex::new(None),
            db_locked: Mutex::new(false),
            vault_error: Mutex::new(None),
            services_started: Mutex::new(false),
            geocoding_flight: crate::state::SingleFlight::default(),
            vault_flight: crate::state::SingleFlight::default(),
        }
    }

    /// The thin commands, through `State`: settings, watch folders, the
    /// vault's path and boot error, devices and the encryption status — and
    /// a missing watch folder refused in coded words (#236).
    #[test]
    fn the_commands_answer_through_their_state() {
        let vault = ScratchDir::new("settings_state");
        let app = mock_app_with(test_state(&vault));
        set_setting("units".into(), "imperial".into(), app.state()).unwrap();
        assert_eq!(get_setting("units".into(), app.state()).unwrap().as_deref(), Some("imperial"));

        let folder = vault.join("garmin");
        fs::create_dir_all(&folder).unwrap();
        let added = add_watch_folder(folder.to_str().unwrap().into(), app.state()).unwrap();
        assert_eq!(get_watch_folders(app.state()).unwrap().len(), 1);
        remove_watch_folder(added.id, app.state()).unwrap();
        assert!(get_watch_folders(app.state()).unwrap().is_empty());
        let missing = vault.join("unplugged").to_str().unwrap().to_string();
        let Err(err) = add_watch_folder(missing.clone(), app.state()) else { panic!("a missing folder was added") };
        assert_eq!(
            err,
            CommandError::coded("watch.noDirectory", format!("Directory does not exist: {missing}"))
                .param("path", missing.as_str())
        );

        assert_eq!(get_vault_path(app.state()).unwrap(), vault.to_string_lossy());
        assert_eq!(get_vault_error(app.state()).unwrap(), None);
        // The reason comes back coded, params and all (#244).
        fs::write(vault.join("vault.db"), b"").unwrap();
        let nested = vault::ensure_not_nested(&vault.join("raw/inner")).unwrap_err();
        assert_eq!(nested.code, Some("vault.nested"));
        *app.state::<AppState>().vault_error.lock().unwrap() = Some(nested.clone());
        assert_eq!(get_vault_error(app.state()).unwrap(), Some(nested));
        *app.state::<AppState>().vault_error.lock().unwrap() = None;
        assert!(get_detected_devices(app.state()).unwrap().is_empty());
        let status = get_encryption_status(app.state()).unwrap();
        assert!(!status.enabled && !status.locked);
    }

    /// The commands that take the app handle, through a mock app: an
    /// unknown legal text, a disable on a plaintext vault, a move while
    /// another vault operation runs.
    #[test]
    fn the_handle_commands_refuse_in_their_words() {
        let vault = ScratchDir::new("settings_handle");
        let app = mock_app_with(test_state(&vault));
        let handle = app.handle().clone();
        assert_eq!(
            get_legal_text("eula".into(), handle.clone()).unwrap_err(),
            CommandError::from("Unknown legal document: eula")
        );
        // A known text the mock app has no resources for: the path
        // resolver's words, uncoded (the read itself is never reached).
        assert_eq!(get_legal_text("license".into(), handle.clone()).unwrap_err().code, None);
        assert_eq!(
            tauri::async_runtime::block_on(disable_encryption("pw".into(), handle.clone())).unwrap_err(),
            CommandError::coded("encryption.notEnabled", "Encryption is not enabled")
        );
        let nothing = crypto::EncryptionScopes { activities: false, database: false, photos: false };
        assert_eq!(
            tauri::async_runtime::block_on(enable_encryption("pw".into(), nothing, handle.clone())).unwrap_err(),
            CommandError::coded("encryption.noScope", "Select at least one thing to encrypt")
        );
        let state = app.state::<AppState>();
        let _running = state.vault_flight.try_begin().unwrap();
        let dest = vault.join("moved").to_str().unwrap().to_string();
        assert_eq!(
            tauri::async_runtime::block_on(relocate_vault(dest.clone(), handle.clone(), app.state())).unwrap_err(),
            vault_busy()
        );
        assert_eq!(tauri::async_runtime::block_on(switch_vault(dest, false, handle)).unwrap_err(), vault_busy());
    }

    /// No watch folders, no watcher; one folder, one watcher.
    #[test]
    fn restart_watcher_watches_what_the_settings_list() {
        let vault = ScratchDir::new("settings_watcher");
        let app = mock_app_with(test_state(&vault));
        let state = app.state::<AppState>();
        restart_watcher(app.handle().clone(), app.state()).unwrap();
        assert!(state.watcher_handle.lock().unwrap().is_none());

        db::watch_folders::add(&state.db.lock().unwrap(), vault.to_str().unwrap()).unwrap();
        restart_watcher(app.handle().clone(), app.state()).unwrap();
        assert!(state.watcher_handle.lock().unwrap().take().is_some());
    }

    /// What the updater says is wrapped in coded words, its own kept as
    /// the detail.
    #[test]
    fn updater_failures_are_coded() {
        assert_eq!(
            lookup_failed("offline"),
            CommandError::coded("updates.lookupFailed", "Update lookup failed: offline").param("detail", "offline")
        );
        assert_eq!(
            install_error("bad signature"),
            CommandError::coded("updates.installFailed", "Update install failed: bad signature")
                .param("detail", "bad signature")
        );
        // A signature for another version, or for none: a tampered feed,
        // said so (#322); any other refusal keeps the plugin's words.
        use tauri_plugin_updater::Error;
        let mismatch = Error::SignedVersionMismatch { signed: "0.14.0".into(), announced: "0.20.0".into() };
        for refused in [mismatch, Error::MissingSignedVersion] {
            let e = install_failed(refused);
            assert_eq!(e.code, Some("updates.signedVersion"), "{e}");
            assert!(e.to_string().contains("release page"), "{e}");
        }
        assert_eq!(install_failed(Error::EmptyEndpoints).code, Some("updates.installFailed"));
        assert_eq!(
            not_downloadable_yet(),
            CommandError::coded(
                "updates.notDownloadable",
                "The update isn't downloadable yet — retry in a few minutes, or use the release page"
            )
        );
    }

    /// A lock whose salt or nonce has the wrong length is damaged, not a
    /// wrong password: said in the code's own words, uncoded.
    #[test]
    fn a_damaged_lock_is_not_a_wrong_password() {
        let lock = |salt: usize, nonce: usize| crypto::VaultLock {
            salt: "00".repeat(salt),
            verifier: String::new(),
            nonce: "00".repeat(nonce),
            created_at: String::new(),
            scopes: crypto::EncryptionScopes::default(),
            disabling: None,
        };
        let err = derive_and_verify("pw", &lock(16, 12)).unwrap_err();
        assert_eq!(err, CommandError::from("Invalid salt length in vault.lock"));
        let err = derive_and_verify("pw", &lock(32, 6)).unwrap_err();
        assert_eq!(err, CommandError::from("Invalid nonce length in vault.lock"));
    }

    /// The live connection answers a schema query (i.e. it's not a dead
    /// placeholder and, for an encrypted DB, the key matched).
    fn db_usable(state: &AppState) -> bool {
        state
            .db
            .lock()
            .unwrap()
            .query_row("SELECT count(*) FROM sqlite_master", [], |r| r.get::<_, i64>(0))
            .is_ok()
    }

    /// vault.db opens and reads WITHOUT a key — i.e. it is plaintext SQLite.
    fn plaintext_db_opens(vault: &Path) -> bool {
        match rusqlite::Connection::open(vault.join("vault.db")) {
            Ok(c) => c
                .query_row("SELECT count(*) FROM sqlite_master", [], |r| r.get::<_, i64>(0))
                .is_ok(),
            Err(_) => false,
        }
    }

    fn lock_with(activities: bool, photos: bool) -> crypto::VaultLock {
        crypto::VaultLock {
            salt: String::new(),
            verifier: String::new(),
            nonce: String::new(),
            created_at: String::new(),
            scopes: crypto::EncryptionScopes { activities, database: false, photos },
            disabling: None,
        }
    }

    /// resume_file_encryption finishes a crashed enable: a plaintext raw file
    /// left on disk gets encrypted and its DB row repointed, and a second run
    /// is a no-op (idempotent).
    #[test]
    fn resume_encrypts_leftover_plaintext_and_is_idempotent() {
        let vault = ScratchDir::new("resume_test");
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        std::fs::write(vault.join("raw/a.fit"), b"workout").unwrap();

        let state = test_state(&vault);
        {
            let conn = state.db.lock().unwrap();
            crate::db::raw_files::insert_raw_file(
                &conn,
                &RawFile {
                    id: "rf-1".into(),
                    activity_id: None,
                    path_in_vault: "raw/a.fit".into(),
                    original_path: None,
                    format: "fit".into(),
                    hash_sha256: "h".into(),
                    imported_at: String::new(),
                    parse_status: "ok".into(),
                    failure_reason: None,
                },
            )
            .unwrap();
        }

        let key = crypto::derive_key("pw", &[1u8; 32]);
        resume_file_encryption(&state, &key, &lock_with(true, false)).unwrap();

        // File encrypted on disk, DB row repointed to the .enc path.
        assert!(!vault.join("raw/a.fit").exists());
        assert!(vault.join("raw/a.fit.enc").exists());
        let stored: String = state
            .db
            .lock()
            .unwrap()
            .query_row("SELECT path_in_vault FROM raw_file WHERE id='rf-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(stored, "raw/a.fit.enc");

        // Second run: nothing new to encrypt.
        resume_file_encryption(&state, &key, &lock_with(true, false)).unwrap();
        assert!(vault.join("raw/a.fit.enc").exists());
    }

    /// The disable sweep decrypts ALL ciphertext regardless of what the lock's
    /// scopes claim: an out-of-scope `.enc` (left by an older build that
    /// encrypted without gating on scope) must not survive the key being
    /// discarded forever.
    #[test]
    fn decrypt_all_vault_files_ignores_lock_scopes() {
        let vault = ScratchDir::new("disable_sweep_test");
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        std::fs::create_dir_all(vault.join("photos/act-1")).unwrap();

        let key = [4u8; 32];

        // Ciphertext on disk: a raw file (with its DB row on the .enc path)
        // and a photo.
        std::fs::write(vault.join("raw/a.fit"), b"workout").unwrap();
        crypto::encrypt_file(&key, &vault.join("raw/a.fit")).unwrap();
        std::fs::write(vault.join("photos/act-1/p.jpg"), b"pixels").unwrap();
        crypto::encrypt_file(&key, &vault.join("photos/act-1/p.jpg")).unwrap();

        let state = test_state(&vault);
        let conn = state.db.lock().unwrap();
        crate::db::raw_files::insert_raw_file(
            &conn,
            &RawFile {
                id: "rf-1".into(),
                activity_id: None,
                path_in_vault: "raw/a.fit.enc".into(),
                original_path: None,
                format: "fit".into(),
                hash_sha256: "h".into(),
                imported_at: String::new(),
                parse_status: "ok".into(),
                failure_reason: None,
            },
        )
        .unwrap();

        decrypt_all_vault_files(&conn, &vault, &key).unwrap();

        // Everything is plaintext again and the raw_file row is repointed.
        assert_eq!(std::fs::read(vault.join("raw/a.fit")).unwrap(), b"workout");
        assert!(!vault.join("raw/a.fit.enc").exists());
        assert_eq!(std::fs::read(vault.join("photos/act-1/p.jpg")).unwrap(), b"pixels");
        assert!(!vault.join("photos/act-1/p.jpg.enc").exists());
        let stored: String = conn
            .query_row("SELECT path_in_vault FROM raw_file WHERE id='rf-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(stored, "raw/a.fit");

        drop(conn);
    }

    fn test_plugin(id: &str) -> crate::models::plugin::Plugin {
        crate::models::plugin::Plugin {
            id: id.to_string(),
            name: "Sync".to_string(),
            version: "0.1.0".to_string(),
            author: None,
            description: None,
            enabled: true,
            signed: false,
            manifest: "{}".to_string(),
            source: format!("plugins/{id}"),
            installed_at: String::new(),
            updated_at: String::new(),
        }
    }

    /// A secret sealed under another key stops Disable before the lock is
    /// removed: the vault stays enabled, a retry is possible, nothing lost.
    #[test]
    fn disable_keeps_the_lock_when_a_secret_does_not_open() {
        let vault = ScratchDir::new("disable_secret_stuck");
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        let conn = crate::init_vault(&vault).unwrap();
        let state = test_state_with(&vault, conn);
        let scopes = crypto::EncryptionScopes { activities: true, database: false, photos: false };
        enable_encryption_core("pw", scopes, &state).unwrap();
        {
            let conn = state.db.lock().unwrap();
            db::plugins::upsert_plugin(&conn, &test_plugin("com.test.sync")).unwrap();
            crate::plugins::secrets::set(&conn, Some(&[42u8; 32]), "com.test.sync", "token", "foreign").unwrap();
        }
        assert_eq!(
            disable_encryption_core("pw", &state).unwrap_err(),
            CommandError::coded(
                "encryption.pluginSecrets",
                "Plugin secrets could not be decrypted — secret \"token\" of plugin com.test.sync. Sign out of that plugin or uninstall it, then try again"
            )
            .param("plugin", "com.test.sync")
            .param("name", "token")
        );
        // The database refusing is its own words, uncoded.
        assert_eq!(
            secrets_refusal(crate::plugins::secrets::DecryptAllError::Db("disk I/O error".into())),
            CommandError::from("disk I/O error")
        );
        // The vault is exactly as enabled as before: lock with its scopes,
        // key held, files still ciphertext, status unchanged.
        let lock = crypto::read_vault_lock(&vault).unwrap().unwrap();
        assert_eq!(lock.scopes, scopes, "scopes untouched");
        assert!(state.encryption_key.lock().unwrap().is_some(), "key kept");
        // Drop the stuck row and the retry completes.
        {
            let conn = state.db.lock().unwrap();
            db::plugins::secret_delete(&conn, "com.test.sync", "token").unwrap();
        }
        disable_encryption_core("pw", &state).unwrap();
        assert!(crypto::read_vault_lock(&vault).unwrap().is_none());
    }

    /// With no file scopes enabled, resume touches nothing.
    #[test]
    fn resume_noop_when_no_file_scopes() {
        let vault = ScratchDir::new("resume_noop_test");
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        std::fs::write(vault.join("raw/b.fit"), b"data").unwrap();

        let state = test_state(&vault);
        let key = crypto::derive_key("pw", &[2u8; 32]);
        resume_file_encryption(&state, &key, &lock_with(false, false)).unwrap();

        // Untouched — database-only scope leaves raw files alone.
        assert!(vault.join("raw/b.fit").exists());
        assert!(!vault.join("raw/b.fit.enc").exists());
    }

    /// With only the photos scope on, resume encrypts photos and leaves raw.
    #[test]
    fn resume_goes_by_each_file_scope() {
        let vault = ScratchDir::new("resume_photos_only");
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        std::fs::create_dir_all(vault.join("photos/act")).unwrap();
        std::fs::write(vault.join("raw/b.fit"), b"data").unwrap();
        std::fs::write(vault.join("photos/act/p.jpg"), b"pixels").unwrap();
        resume_file_encryption(&test_state(&vault), &[2; 32], &lock_with(false, true)).unwrap();
        assert!(vault.join("photos/act/p.jpg.enc").exists());
        assert!(vault.join("raw/b.fit").exists() && !vault.join("raw/b.fit.enc").exists());
    }

    /// Full enable → disable orchestration against a real on-disk vault with
    /// all three scopes: lock lifecycle, file ciphertext, SQLCipher swap of
    /// the live connection, key storage, and the guard clauses around them.
    #[test]
    fn enable_disable_orchestration_roundtrip_all_scopes() {
        let vault = ScratchDir::new("orch_roundtrip");
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        std::fs::create_dir_all(vault.join("photos/act-1")).unwrap();
        std::fs::write(vault.join("raw/a.fit"), b"workout").unwrap();
        std::fs::write(vault.join("photos/act-1/p.jpg"), b"pixels").unwrap();

        // A real vault.db file — the database scope encrypts it in place.
        let conn = crate::init_vault(&vault).unwrap();
        let state = test_state_with(&vault, conn);
        let scopes =
            crypto::EncryptionScopes { activities: true, database: true, photos: true };

        // No scopes selected → rejected before anything is written.
        let none =
            crypto::EncryptionScopes { activities: false, database: false, photos: false };
        assert!(enable_encryption_core("pw", none, &state).is_err());
        assert!(crypto::read_vault_lock(&vault).unwrap().is_none());

        // A plugin secret stored in the clear before encryption existed.
        let secret_row = |state: &AppState| -> (Vec<u8>, bool) {
            let conn = state.db.lock().unwrap();
            db::plugins::secret_get(&conn, "com.test.sync", "token").unwrap().unwrap()
        };
        {
            let conn = state.db.lock().unwrap();
            db::plugins::upsert_plugin(&conn, &test_plugin("com.test.sync")).unwrap();
            crate::plugins::secrets::set(&conn, None, "com.test.sync", "token", "oauth-1").unwrap();
            // And the user's satellite key (#418).
            crate::maps::satellite::keep_key(&conn, None, "esri-1").unwrap();
        }
        assert_eq!(secret_row(&state), (b"oauth-1".to_vec(), false));
        let satellite = |state: &AppState, key: Option<&[u8; 32]>| crate::maps::satellite::key(&state.db.lock().unwrap(), key).unwrap();

        enable_encryption_core("pw", scopes, &state).unwrap();

        // Lock has all scopes (database flipped only after the actual swap).
        let lock = crypto::read_vault_lock(&vault).unwrap().unwrap();
        assert!(lock.scopes.activities && lock.scopes.database && lock.scopes.photos);

        // The secret is sealed under the key and reads back through it.
        let key = state.encryption_key.lock().unwrap().unwrap();
        let (blob, sealed) = secret_row(&state);
        assert!(sealed && !blob.windows(5).any(|w| w == b"oauth"));
        assert_eq!((satellite(&state, None), satellite(&state, Some(&key)).as_deref()), (None, Some("esri-1")));
        {
            let conn = state.db.lock().unwrap();
            assert_eq!(
                crate::plugins::secrets::get(&conn, Some(&key), "com.test.sync", "token").unwrap().as_deref(),
                Some("oauth-1")
            );
            // A row left plain (a crash, a write during the enable) is
            // sealed by the unlock resume pass.
            db::plugins::secret_set(&conn, "com.test.sync", "late", b"oauth-2", false).unwrap();
        }
        unlock_vault_core("pw", &state).unwrap();
        {
            let conn = state.db.lock().unwrap();
            assert!(db::plugins::secret_get(&conn, "com.test.sync", "late").unwrap().unwrap().1);
        }
        // Files are ciphertext, the DB no longer opens plaintext, yet the live
        // (keyed) connection still works and the key is held for new writes.
        assert!(vault.join("raw/a.fit.enc").exists());
        assert!(!vault.join("raw/a.fit").exists());
        assert!(vault.join("photos/act-1/p.jpg.enc").exists());
        assert!(!plaintext_db_opens(&vault));
        assert!(db_usable(&state));
        assert!(state.encryption_key.lock().unwrap().is_some());

        // Enabling twice is rejected.
        let err = enable_encryption_core("pw", scopes, &state).unwrap_err();
        assert_eq!(err, CommandError::coded("encryption.alreadyEnabled", "Encryption is already enabled"));

        // A wrong password can't disable, and tears nothing down.
        let err = disable_encryption_core("wrong", &state).unwrap_err();
        assert_eq!(err, CommandError::coded("vault.wrongPassword", "Wrong password"));
        assert!(crypto::read_vault_lock(&vault).unwrap().is_some());
        assert!(vault.join("raw/a.fit.enc").exists());

        disable_encryption_core("pw", &state).unwrap();

        // Secrets are back in the clear, readable without a key.
        assert_eq!(secret_row(&state), (b"oauth-1".to_vec(), false));
        assert_eq!(satellite(&state, None).as_deref(), Some("esri-1"));
        {
            let conn = state.db.lock().unwrap();
            assert_eq!(
                crate::plugins::secrets::get(&conn, None, "com.test.sync", "late").unwrap().as_deref(),
                Some("oauth-2")
            );
        }

        // Everything is plaintext again, the lock is gone, the key discarded.
        assert!(crypto::read_vault_lock(&vault).unwrap().is_none());
        assert_eq!(std::fs::read(vault.join("raw/a.fit")).unwrap(), b"workout");
        assert!(!vault.join("raw/a.fit.enc").exists());
        assert_eq!(
            std::fs::read(vault.join("photos/act-1/p.jpg")).unwrap(),
            b"pixels"
        );
        assert!(plaintext_db_opens(&vault));
        assert!(db_usable(&state));
        assert!(state.encryption_key.lock().unwrap().is_none());
    }

    /// enable/disable rename every raw/photo file and rewrite vault.db — they
    /// share the vault-wide gate with backup/restore/relocate, are refused
    /// side-effect-free while it's held, and proceed once it frees.
    #[test]
    fn encryption_toggles_are_refused_while_another_vault_operation_runs() {
        let vault = ScratchDir::new("toggle_flight");
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        std::fs::write(vault.join("raw/a.fit"), b"workout").unwrap();
        let conn = crate::init_vault(&vault).unwrap();
        let state = test_state_with(&vault, conn);
        let scopes =
            crypto::EncryptionScopes { activities: true, database: false, photos: false };

        {
            let _running = state.vault_flight.try_begin().unwrap();
            let err = enable_encryption_core("pw", scopes, &state).unwrap_err();
            assert_eq!(err.code, Some("vault.busy"));
            // Side-effect-free refusal: no lock, no key, file untouched.
            assert!(crypto::read_vault_lock(&vault).unwrap().is_none());
            assert!(state.encryption_key.lock().unwrap().is_none());
            assert!(vault.join("raw/a.fit").exists());
        }
        // Gate freed — enable proceeds, and disable hits the same gate.
        enable_encryption_core("pw", scopes, &state).unwrap();
        {
            let _running = state.vault_flight.try_begin().unwrap();
            let err = disable_encryption_core("pw", &state).unwrap_err();
            assert_eq!(err.code, Some("vault.busy"));
            // Still fully enabled: lock intact, ciphertext untouched.
            assert!(crypto::read_vault_lock(&vault).unwrap().is_some());
            assert!(vault.join("raw/a.fit.enc").exists());
        }
        disable_encryption_core("pw", &state).unwrap();
        assert!(crypto::read_vault_lock(&vault).unwrap().is_none());
        assert!(vault.join("raw/a.fit").exists());
    }

    /// A pre-restore-* quarantine is a complete copy of a replaced vault that
    /// no encryption pass manages: enable must refuse while one exists —
    /// otherwise the "encrypted" vault carries the old data in plaintext —
    /// and proceed normally once the user has dealt with it.
    #[test]
    fn enable_refuses_while_a_pre_restore_dir_exists() {
        let vault = ScratchDir::new("enable_prerestore");
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        let conn = crate::init_vault(&vault).unwrap();
        let state = test_state_with(&vault, conn);
        let scopes =
            crypto::EncryptionScopes { activities: true, database: false, photos: false };

        // The quarantine a restore left behind, holding the old vault.
        let quarantine = vault.join("pre-restore-20260708-090000");
        std::fs::create_dir_all(&quarantine).unwrap();
        std::fs::write(quarantine.join("vault.db"), b"old plaintext vault").unwrap();

        let err = enable_encryption_core("pw", scopes, &state).unwrap_err();
        assert_eq!(err.code, Some("encryption.preRestoreLeftovers"));
        assert_eq!(err.params["folders"].as_str(), Some("pre-restore-20260708-090000"));
        assert!(err.message.contains("preserved by a restore"), "got: {}", err);
        // Nothing was enabled: no lock, no key, quarantine untouched.
        assert!(crypto::read_vault_lock(&vault).unwrap().is_none());
        assert!(state.encryption_key.lock().unwrap().is_none());
        assert!(quarantine.join("vault.db").exists());

        // User moved it out — enable proceeds.
        std::fs::remove_dir_all(&quarantine).unwrap();
        enable_encryption_core("pw", scopes, &state).unwrap();
        assert!(crypto::read_vault_lock(&vault).unwrap().is_some());
    }

    /// The crash window enable defends against: the DB got encrypted but the
    /// lock's database flag never flipped, and the app rebooted locked with a
    /// placeholder connection. Unlock must open the keyed DB, self-heal the
    /// flag, finish leftover file encryption, and be idempotent.
    #[test]
    fn unlock_heals_crashed_enable_and_resumes_files() {
        let vault = ScratchDir::new("orch_unlock_heal");
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        std::fs::write(vault.join("raw/a.fit"), b"workout").unwrap();

        let conn = crate::init_vault(&vault).unwrap();
        let state = test_state_with(&vault, conn);
        let scopes =
            crypto::EncryptionScopes { activities: true, database: true, photos: false };
        enable_encryption_core("pw", scopes, &state).unwrap();

        // Simulate the crash + locked reboot: flag rolled back, in-memory
        // placeholder connection, no key in memory, plus a plaintext straggler
        // the crashed enable never reached.
        let mut lock = crypto::read_vault_lock(&vault).unwrap().unwrap();
        lock.scopes.database = false;
        crypto::write_vault_lock(&vault, &lock).unwrap();
        *state.db.lock().unwrap() = rusqlite::Connection::open_in_memory().unwrap();
        *state.db_locked.lock().unwrap() = true;
        *state.encryption_key.lock().unwrap() = None;
        std::fs::write(vault.join("raw/late.fit"), b"late").unwrap();

        // Wrong password: still locked, still no key.
        let err = unlock_vault_core("nope", &state).unwrap_err();
        assert_eq!(err.code, Some("vault.wrongPassword"));
        assert!(*state.db_locked.lock().unwrap());
        assert!(state.encryption_key.lock().unwrap().is_none());

        unlock_vault_core("pw", &state).unwrap();

        // Keyed DB swapped in, flag healed, straggler encrypted, key held.
        assert!(!*state.db_locked.lock().unwrap());
        assert!(db_usable(&state));
        assert!(crypto::read_vault_lock(&vault).unwrap().unwrap().scopes.database);
        assert!(!vault.join("raw/late.fit").exists());
        assert!(vault.join("raw/late.fit.enc").exists());
        assert!(state.encryption_key.lock().unwrap().is_some());

        // A second unlock is a no-op, not a re-encryption or an error.
        unlock_vault_core("pw", &state).unwrap();
        assert!(db_usable(&state));
    }

    /// Unlock on a vault that was never encrypted fails cleanly.
    #[test]
    fn unlock_requires_vault_lock() {
        let vault = ScratchDir::new("orch_unlock_nolock");

        let state = test_state(&vault);
        let err = unlock_vault_core("pw", &state).unwrap_err();
        assert_eq!(err, CommandError::coded("vault.noLock", "No vault.lock found — encryption is not enabled"));
        // Disable says the same in its own words.
        let err = disable_encryption_core("pw", &state).unwrap_err();
        assert_eq!(err, CommandError::coded("encryption.notEnabled", "Encryption is not enabled"));
        // And enable wants something to encrypt.
        let none = crypto::EncryptionScopes { activities: false, database: false, photos: false };
        let err = enable_encryption_core("pw", none, &state).unwrap_err();
        assert_eq!(err, CommandError::coded("encryption.noScope", "Select at least one thing to encrypt"));
    }

    fn user_version(conn: &rusqlite::Connection) -> i64 {
        conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap()
    }

    const DATABASE_ONLY: crypto::EncryptionScopes =
        crypto::EncryptionScopes { activities: false, database: true, photos: false };

    /// A move reopens the vault it lands on as that vault is: plain, keyed,
    /// refused without its key, and refused in coded words when a newer
    /// build migrated it (#244).
    #[test]
    fn reopen_vault_opens_each_vault_as_it_is() {
        let plain = ScratchDir::new("reopen_plain");
        let conn = reopen_vault(&plain, None).unwrap();
        let latest = user_version(&conn);
        assert!(latest > 0);
        conn.pragma_update(None, "user_version", latest + 1).unwrap();
        drop(conn);
        let err = reopen_vault(&plain, None).unwrap_err();
        assert_eq!(err.code, Some("vault.tooNew"));
        assert_eq!(err.params["vault"], latest + 1);
        assert_eq!(err.params["app"], latest);

        let keyed = ScratchDir::new("reopen_keyed");
        let state = test_state_with(&keyed, crate::init_vault(&keyed).unwrap());
        enable_encryption_core("pw", DATABASE_ONLY, &state).unwrap();
        let key = state.encryption_key.lock().unwrap().unwrap();
        // Let go of the keyed connection, as relocate does before the move.
        *state.db.lock().unwrap() = rusqlite::Connection::open_in_memory().unwrap();
        let conn = reopen_vault(&keyed, Some(key)).unwrap();
        assert_eq!(user_version(&conn), latest);
        drop(conn);
        assert_eq!(reopen_vault(&keyed, None).unwrap_err(), CommandError::from("Vault is locked"));
    }

    /// A keyed vault a newer build migrated: its open is refused in coded
    /// words, and unlock leaves the session as locked as it found it — no
    /// key held, the placeholder still in place (#244).
    #[test]
    fn unlock_refuses_a_too_new_keyed_vault_and_stays_locked() {
        let vault = ScratchDir::new("unlock_too_new");
        let state = test_state_with(&vault, crate::init_vault(&vault).unwrap());
        enable_encryption_core("pw", DATABASE_ONLY, &state).unwrap();
        let key = state.encryption_key.lock().unwrap().unwrap();
        let latest = {
            let conn = state.db.lock().unwrap();
            let v = user_version(&conn);
            conn.pragma_update(None, "user_version", v + 1).unwrap();
            v
        };
        // The locked reboot: a placeholder connection, no key in memory.
        *state.db.lock().unwrap() = rusqlite::Connection::open_in_memory().unwrap();
        *state.db_locked.lock().unwrap() = true;
        *state.encryption_key.lock().unwrap() = None;

        let err = crate::init_vault_encrypted(&vault, &key).unwrap_err();
        assert_eq!(err.code, Some("vault.tooNew"));
        assert_eq!(err.params["vault"], latest + 1);
        assert_eq!(err.params["app"], latest);

        let err = unlock_vault_core("pw", &state).unwrap_err();
        assert_eq!(err.code, Some("vault.tooNew"));
        assert!(*state.db_locked.lock().unwrap());
        assert!(state.encryption_key.lock().unwrap().is_none());
        assert!(state.db.lock().unwrap().path().is_none_or(|p| p.is_empty()), "the placeholder was swapped out");
    }

    /// Enable makes the key available through encryption_key_for the moment the
    /// scope is on — never scope-on-but-key-None, which would make a concurrent
    /// writer treat the vault as plaintext and leak an unencrypted file.
    #[test]
    fn enable_exposes_key_for_writers_under_its_scope() {
        let vault = ScratchDir::new("enable_keyfor");
        std::fs::create_dir_all(vault.join("photos")).unwrap();
        let conn = crate::init_vault(&vault).unwrap();
        let state = test_state_with(&vault, conn);

        enable_encryption_core(
            "pw",
            crypto::EncryptionScopes { activities: false, database: false, photos: true },
            &state,
        )
        .unwrap();

        // A photo writer gets the key (scope on + key present); a raw-file
        // writer, whose scope is off, must get None (else it strands ciphertext).
        assert!(state.encryption_key_for(|s| s.photos).unwrap().is_some());
        assert!(state.encryption_key_for(|s| s.activities).unwrap().is_none());

        // After disable every scope reads None and the key is gone.
        disable_encryption_core("pw", &state).unwrap();
        assert!(state.encryption_key_for(|s| s.photos).unwrap().is_none());
        assert!(state.encryption_key.lock().unwrap().is_none());
        assert!(crypto::read_vault_lock(&vault).unwrap().is_none());
    }

    /// If the database step fails, enable rolls back to a clean disabled state:
    /// no lock, no key, and the already-encrypted files decrypted again — so
    /// the status reads disabled and the user can retry.
    #[test]
    fn enable_rolls_back_when_the_database_step_fails() {
        let vault = ScratchDir::new("enable_rollback");
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        std::fs::write(vault.join("raw/a.fit"), b"workout").unwrap();
        let conn = crate::init_vault(&vault).unwrap();
        let state = test_state_with(&vault, conn);
        {
            let c = state.db.lock().unwrap();
            crate::db::raw_files::insert_raw_file(
                &c,
                &RawFile {
                    id: "rf-1".into(),
                    activity_id: None,
                    path_in_vault: "raw/a.fit".into(),
                    original_path: None,
                    format: "fit".into(),
                    hash_sha256: "h".into(),
                    imported_at: String::new(),
                    parse_status: "ok".into(),
                    failure_reason: None,
                },
            )
            .unwrap();
        }

        // Force the DB export to fail while leaving the ORIGINAL vault.db a
        // valid, plaintext-readable SQLite file: block the temp export path by
        // pre-creating "vault.db.migrating" as a directory. plaintext_db_readable
        // stays true, so this is the safe-to-fully-roll-back branch.
        std::fs::create_dir(vault.join("vault.db.migrating")).unwrap();

        let err = enable_encryption_core(
            "pw",
            crypto::EncryptionScopes { activities: true, database: true, photos: false },
            &state,
        )
        .unwrap_err();
        assert!(!err.message.is_empty());

        // Rolled back to a clean disabled state: lock gone, key gone, the raw
        // file never got encrypted (DB is first, so files were untouched).
        assert!(crypto::read_vault_lock(&vault).unwrap().is_none());
        assert!(state.encryption_key.lock().unwrap().is_none());
        assert!(vault.join("raw/a.fit").exists());
        assert!(!vault.join("raw/a.fit.enc").exists());
        assert!(crate::plaintext_db_readable(&vault), "vault.db stays plaintext");
    }

    /// A DB-encrypt failure that leaves vault.db PLAINTEXT must undo to a
    /// plaintext state (no lock) — never settle to LOCKED, which would then
    /// reject every unlock (SQLCipher over a plaintext file) and lock the user
    /// out of intact data. The discriminator is the disk state, not whether the
    /// reopen happens to succeed.
    #[test]
    fn enable_db_fail_over_plaintext_never_locks_out() {
        let vault = ScratchDir::new("enable_plaintext_nolock");
        let conn = crate::init_vault(&vault).unwrap();
        let state = test_state_with(&vault, conn);

        // Block the encrypt export so vault.db stays plaintext.
        std::fs::create_dir(vault.join("vault.db.migrating")).unwrap();

        let _ = enable_encryption_core(
            "pw",
            crypto::EncryptionScopes { activities: false, database: true, photos: false },
            &state,
        )
        .unwrap_err();

        // PLAINTEXT terminal: no lock (no bogus locked status), key cleared, and
        // the DB still opens as plaintext with a working live connection.
        assert!(crypto::read_vault_lock(&vault).unwrap().is_none());
        assert!(state.encryption_key.lock().unwrap().is_none());
        assert!(crate::plaintext_db_readable(&vault));
        assert!(db_usable(&state), "live connection still serves the plaintext DB");
    }

    /// disable whose database decrypt fails must settle to the LOCKED terminal
    /// state (vault.lock kept with database=true, db_locked, key cleared) — not
    /// a half-disabled vault with a plaintext-claiming lock over an encrypted DB.
    #[test]
    fn disable_settles_locked_when_the_db_decrypt_fails() {
        let vault = ScratchDir::new("disable_settle");
        let conn = crate::init_vault(&vault).unwrap();
        let state = test_state_with(&vault, conn);

        // Encrypt the file scopes and the database, so the DB-decrypt-fail
        // recovery must preserve the file scopes too.
        std::fs::create_dir_all(vault.join("photos/act")).unwrap();
        std::fs::write(vault.join("photos/act/p.jpg"), b"pixels").unwrap();
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        std::fs::write(vault.join("raw/a.fit"), b"workout").unwrap();
        {
            let c = state.db.lock().unwrap();
            crate::db::raw_files::insert_raw_file(
                &c,
                &RawFile {
                    id: "rf-1".into(),
                    activity_id: None,
                    path_in_vault: "raw/a.fit".into(),
                    original_path: None,
                    format: "fit".into(),
                    hash_sha256: "h".into(),
                    imported_at: String::new(),
                    parse_status: "ok".into(),
                    failure_reason: None,
                },
            )
            .unwrap();
        }
        enable_encryption_core(
            "pw",
            crypto::EncryptionScopes { activities: true, database: true, photos: true },
            &state,
        )
        .unwrap();
        assert!(!crate::plaintext_db_readable(&vault));
        assert!(vault.join("photos/act/p.jpg.enc").exists());

        // Block the decrypt export path so decrypt_database fails while vault.db
        // stays SQLCipher-encrypted.
        std::fs::create_dir(vault.join("vault.db.migrating")).unwrap();

        let _ = disable_encryption_core("pw", &state).unwrap_err();

        // LOCKED terminal: lock kept + database AND the file scope preserved
        // (the .enc raw file is still on disk), booted locked, key cleared.
        let lock = crypto::read_vault_lock(&vault).unwrap().expect("lock kept");
        assert!(lock.scopes.database);
        assert!(lock.scopes.activities, "file scope preserved, not lost");
        assert!(*state.db_locked.lock().unwrap());
        assert!(state.encryption_key.lock().unwrap().is_none());
        assert!(!crate::plaintext_db_readable(&vault), "DB stays encrypted");
        // The files, decrypted before the database, are encrypted again at once.
        assert!(vault.join("raw/a.fit.enc").exists() && !vault.join("raw/a.fit").exists());
        assert!(vault.join("photos/act/p.jpg.enc").exists() && !vault.join("photos/act/p.jpg").exists());

        // Locked, Disable refuses by itself, before it touches anything.
        assert_eq!(disable_encryption_core("pw", &state).unwrap_err().code, Some("vault.locked"));

        // Unlock opens it all, with the row on the file; Disable then completes.
        std::fs::remove_dir(vault.join("vault.db.migrating")).unwrap();
        unlock_vault_core("pw", &state).unwrap();
        assert_eq!(raw_paths(&state), ["raw/a.fit.enc"]);
        disable_encryption_core("pw", &state).unwrap();
        assert_eq!(raw_paths(&state), ["raw/a.fit"]);
        assert_eq!(std::fs::read(vault.join("raw/a.fit")).unwrap(), b"workout");
    }

    fn raw_paths(state: &AppState) -> Vec<String> {
        let mut paths = db::raw_files::all_paths(&state.db.lock().unwrap()).unwrap();
        paths.sort();
        paths
    }

    /// A sweep that fails half-way (here b.fit cannot be written) puts the
    /// vault back as it was, the database never in plaintext, names the file
    /// in the library's words — and a retry completes.
    #[test]
    fn disable_puts_everything_back_when_the_sweep_fails() {
        let vault = ScratchDir::new("disable_sweep_fail");
        let conn = crate::init_vault(&vault).unwrap();
        let state = test_state_with(&vault, conn);
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        for name in ["a", "b"] {
            std::fs::write(vault.join(format!("raw/{name}.fit")), b"workout").unwrap();
            crate::db::raw_files::insert_raw_file(
                &state.db.lock().unwrap(),
                &RawFile {
                    id: name.into(),
                    activity_id: None,
                    path_in_vault: format!("raw/{name}.fit"),
                    original_path: None,
                    format: "fit".into(),
                    hash_sha256: name.into(),
                    imported_at: String::new(),
                    parse_status: "ok".into(),
                    failure_reason: None,
                },
            )
            .unwrap();
        }
        let scopes = crypto::EncryptionScopes { activities: true, database: true, photos: true };
        enable_encryption_core("pw", scopes, &state).unwrap();
        let key = state.encryption_key.lock().unwrap().unwrap();
        {
            let conn = state.db.lock().unwrap();
            db::plugins::upsert_plugin(&conn, &test_plugin("com.test.sync")).unwrap();
            crate::plugins::secrets::set(&conn, Some(&key), "com.test.sync", "token", "t").unwrap();
        }
        std::fs::create_dir(vault.join("raw/b.fit")).unwrap();

        let err = disable_encryption_core("pw", &state).unwrap_err();

        assert_eq!(err.code, None, "{err}");
        assert!(err.to_string().starts_with("raw/b.fit.enc: "), "{err}");
        assert_eq!(crypto::read_vault_lock(&vault).unwrap().expect("lock kept").scopes, scopes);
        assert_eq!(*state.encryption_key.lock().unwrap(), Some(key), "key kept");
        assert!(!crate::plaintext_db_readable(&vault), "the database stays encrypted");
        assert!(!vault.join("raw/a.fit").exists(), "a.fit is encrypted again");
        assert_eq!(raw_paths(&state), ["raw/a.fit.enc", "raw/b.fit.enc"]);
        let plain = db::plugins::secrets_where(&state.db.lock().unwrap(), false).unwrap();
        assert!(plain.is_empty(), "the plugin secret is sealed again");

        // Fixed, and with the scopes never written back: the encrypted file,
        // not the lock, says the database still has to be decrypted.
        std::fs::remove_dir(vault.join("raw/b.fit")).unwrap();
        let mut lock = crypto::read_vault_lock(&vault).unwrap().unwrap();
        lock.scopes = crypto::EncryptionScopes { activities: false, database: false, photos: false };
        crypto::write_vault_lock(&vault, &lock).unwrap();
        assert!(reopen_vault(&vault, Some(key)).is_ok(), "a move reopens it keyed too");
        disable_encryption_core("pw", &state).unwrap();
        assert!(crypto::read_vault_lock(&vault).unwrap().is_none());
        assert!(crate::plaintext_db_readable(&vault));
        assert_eq!(raw_paths(&state), ["raw/a.fit", "raw/b.fit"]);
    }

    /// A vault with raw files a and b (and their rows), encrypted in `scopes`.
    fn vault_with_two_raw_files(vault: &Path, scopes: crypto::EncryptionScopes) -> AppState {
        let state = test_state_with(vault, crate::init_vault(vault).unwrap());
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        for name in ["a", "b"] {
            std::fs::write(vault.join(format!("raw/{name}.fit")), b"workout").unwrap();
            crate::db::raw_files::insert_raw_file(
                &state.db.lock().unwrap(),
                &RawFile {
                    id: name.into(),
                    activity_id: None,
                    path_in_vault: format!("raw/{name}.fit"),
                    original_path: None,
                    format: "fit".into(),
                    hash_sha256: name.into(),
                    imported_at: String::new(),
                    parse_status: "ok".into(),
                    failure_reason: None,
                },
            )
            .unwrap();
        }
        enable_encryption_core("pw", scopes, &state).unwrap();
        state
    }

    /// Where a Disable that crashed after turning the scopes off leaves the
    /// lock: all off, what they were beside them (#329).
    fn crash_mid_disable(vault: &Path, scopes: crypto::EncryptionScopes) {
        let mut lock = crypto::read_vault_lock(vault).unwrap().unwrap();
        begin_disable(vault, &mut lock, scopes).unwrap();
    }

    /// The case #329 is about: a Disable crashed after it had decrypted the
    /// files but before the database. The next unlock puts the file scopes
    /// back and encrypts the files again; a new import is encrypted.
    #[test]
    fn unlock_after_a_crash_mid_disable_encrypts_the_files_again() {
        let vault = ScratchDir::new("disable_crash_unlock");
        let scopes = crypto::EncryptionScopes { activities: true, database: true, photos: true };
        let state = vault_with_two_raw_files(&vault, scopes);
        let key = state.encryption_key.lock().unwrap().unwrap();
        crash_mid_disable(&vault, scopes);
        {
            let conn = state.db.lock().unwrap();
            decrypt_all_vault_files(&conn, &vault, &key).unwrap();
        }
        assert_eq!(raw_paths(&state), ["raw/a.fit", "raw/b.fit"]);
        // The locked reboot: a placeholder, no key; an import meanwhile.
        *state.db.lock().unwrap() = rusqlite::Connection::open_in_memory().unwrap();
        *state.db_locked.lock().unwrap() = true;
        *state.encryption_key.lock().unwrap() = None;
        std::fs::write(vault.join("raw/late.fit"), b"late").unwrap();

        assert_eq!(unlock_vault_core("pw", &state).unwrap(), false);

        let lock = crypto::read_vault_lock(&vault).unwrap().unwrap();
        assert_eq!(lock.scopes, scopes);
        assert_eq!(lock.disabling, None);
        assert_eq!(raw_paths(&state), ["raw/a.fit.enc", "raw/b.fit.enc"]);
        assert!(vault.join("raw/late.fit.enc").exists() && !vault.join("raw/late.fit").exists());
        assert!(state.encryption_key_for(|s| s.activities).unwrap().is_some(), "a new import is encrypted");
        assert!(state.encryption_key_for(|s| s.photos).unwrap().is_some());
    }

    /// Crashed after the database too: it is plain now, so the database
    /// scope stays off — "on" would never open it — and the file scopes
    /// come back.
    #[test]
    fn unlock_after_a_crash_past_the_database_keeps_it_plain() {
        let vault = ScratchDir::new("disable_crash_db");
        let scopes = crypto::EncryptionScopes { activities: true, database: false, photos: false };
        let state = vault_with_two_raw_files(&vault, scopes);
        crash_mid_disable(&vault, crypto::EncryptionScopes { database: true, ..scopes });
        *state.encryption_key.lock().unwrap() = None;

        // The files are still ciphertext: not finished, encrypted again.
        assert_eq!(unlock_vault_core("pw", &state).unwrap(), false);

        let lock = crypto::read_vault_lock(&vault).unwrap().unwrap();
        assert_eq!(lock.scopes, scopes);
        assert_eq!(lock.disabling, None);
        assert!(crate::plaintext_db_readable(&vault));
        assert!(db_usable(&state));
    }

    /// The satellite key (#418) is neither shown nor set past its own command.
    #[test]
    fn the_satellite_key_is_no_setting_to_read_or_write() {
        let vault = ScratchDir::new("settings_secret");
        let app = crate::test_support::mock_app_at(&vault);
        let name = crate::maps::satellite::SETTING;
        crate::maps::satellite::keep_key(&app.state::<AppState>().db.lock().unwrap(), None, "esri-1").unwrap();
        assert!(get_setting(name.into(), app.state()).is_err());
        assert!(set_setting(name.into(), "plain:mine".into(), app.state()).is_err());
        set_setting("theme".into(), "dark".into(), app.state()).unwrap();
        assert_eq!(get_setting("theme".into(), app.state()).unwrap().as_deref(), Some("dark"));
        let key = crate::maps::satellite::key(&app.state::<AppState>().db.lock().unwrap(), None).unwrap();
        assert_eq!(key.as_deref(), Some("esri-1"));
    }

    /// The 3D world's places turned off in Settings take what was kept of
    /// them at that moment (#441), not at the next opening of the world.
    #[test]
    fn turning_the_places_off_takes_their_tiles_at_once() {
        use crate::maps::{places, tile_cache};
        let vault = ScratchDir::new("settings_places");
        let app = crate::test_support::mock_app_at(&vault);
        let tiles = vault.join("tiles");
        let set = |value: &str| set_setting(places::SETTING.into(), value.into(), app.state());
        set("true").unwrap();
        assert_eq!(get_setting(places::SETTING.into(), app.state()).unwrap().as_deref(), Some("true"));
        for layer in [places::LAYER, "osm"] {
            tile_cache::save_tile(&tiles, layer, 14, 1, 2, b"tile").unwrap();
        }
        set("false").unwrap();
        assert_eq!(get_setting(places::SETTING.into(), app.state()).unwrap().as_deref(), Some("false"));
        assert!(!tiles.join(places::LAYER).exists() && tile_cache::get_cached_tile(&tiles, "osm", 14, 1, 2).is_some());
        // Tiles that cannot be removed are said: the places are off all the same.
        set("true").unwrap();
        std::fs::write(tiles.join(places::LAYER), b"a file").unwrap();
        let err = set("false").unwrap_err();
        assert_eq!(err.code, Some("world.placesNotRemoved"));
        assert!(err.params.get("detail").and_then(|d| d.as_str()).is_some_and(|d| !d.is_empty()));
        assert_eq!(get_setting(places::SETTING.into(), app.state()).unwrap().as_deref(), Some("false"));
    }

    /// The case #351 is about: a Disable crashed with everything decrypted
    /// and only the lock left. The unlock finishes it, and says so.
    #[test]
    fn unlock_finishes_a_disable_that_had_only_the_lock_left() {
        let vault = ScratchDir::new("disable_finish");
        let scopes = crypto::EncryptionScopes { activities: true, database: true, photos: true };
        let state = vault_with_two_raw_files(&vault, scopes);
        let key = state.encryption_key.lock().unwrap().unwrap();
        crash_mid_disable(&vault, scopes);
        {
            let conn = state.db.lock().unwrap();
            decrypt_all_vault_files(&conn, &vault, &key).unwrap();
        }
        decrypt_database_in_place(&state, &key).unwrap();
        // The reboot: a plain database opens at boot; no key.
        *state.encryption_key.lock().unwrap() = None;

        // A wrong password finishes nothing.
        assert_eq!(unlock_vault_core("nope", &state).unwrap_err().code, Some("vault.wrongPassword"));
        assert!(crypto::read_vault_lock(&vault).unwrap().is_some());

        assert_eq!(unlock_vault_core("pw", &state).unwrap(), true);
        assert!(crypto::read_vault_lock(&vault).unwrap().is_none());
        assert!(state.encryption_key.lock().unwrap().is_none());
        assert!(crate::plaintext_db_readable(&vault));
        assert_eq!(raw_paths(&state), ["raw/a.fit", "raw/b.fit"]);
        assert!(state.encryption_key_for(|s| s.activities).unwrap().is_none(), "imports are plain");
    }

    /// Unlocked a second time in the session, over a database still
    /// encrypted: the Disable got nowhere near the end, so it is not finished.
    #[test]
    fn unlock_does_not_finish_a_disable_over_an_encrypted_database() {
        let vault = ScratchDir::new("disable_finish_db_encrypted");
        let scopes = crypto::EncryptionScopes { activities: true, database: true, photos: false };
        let state = vault_with_two_raw_files(&vault, scopes);
        let key = state.encryption_key.lock().unwrap().unwrap();
        crash_mid_disable(&vault, scopes);
        {
            let conn = state.db.lock().unwrap();
            decrypt_all_vault_files(&conn, &vault, &key).unwrap();
        }
        assert!(!*state.db_locked.lock().unwrap(), "open, and encrypted");

        assert_eq!(unlock_vault_core("pw", &state).unwrap(), false);
        assert_eq!(crypto::read_vault_lock(&vault).unwrap().unwrap().scopes, scopes);
        assert_eq!(raw_paths(&state), ["raw/a.fit.enc", "raw/b.fit.enc"]);
    }

    /// A ride's journal or a plugin secret sealed under the key keeps the
    /// lock: removing it would lose them (INV-1). A secret that opens is
    /// decrypted, as Disable would, and the Disable is finished.
    #[test]
    fn unlock_finishes_a_disable_only_with_nothing_left_under_the_key() {
        let vault = ScratchDir::new("disable_finish_secrets");
        let scopes = crypto::EncryptionScopes { activities: true, database: false, photos: false };
        let state = vault_with_two_raw_files(&vault, scopes);
        let key = state.encryption_key.lock().unwrap().unwrap();
        {
            let conn = state.db.lock().unwrap();
            db::plugins::upsert_plugin(&conn, &test_plugin("com.test.sync")).unwrap();
            crate::plugins::secrets::set(&conn, Some(&key), "com.test.sync", "token", "t").unwrap();
            crate::maps::satellite::keep_key(&conn, Some(&key), "esri-1").unwrap();
        }
        crash_mid_disable(&vault, scopes);
        {
            let conn = state.db.lock().unwrap();
            decrypt_all_vault_files(&conn, &vault, &key).unwrap();
        }
        *state.encryption_key.lock().unwrap() = None;

        // A ride left unfinished: not finished, the encryption comes back.
        std::fs::create_dir_all(vault.join("rides")).unwrap();
        std::fs::write(vault.join("rides/1700000000.journal"), b"sealed").unwrap();
        assert!(!unlock_vault_core("pw", &state).unwrap());
        assert!(crypto::read_vault_lock(&vault).unwrap().is_some());
        std::fs::remove_file(vault.join("rides/1700000000.journal")).unwrap();

        // Crashed again, with a secret that does not open under this key.
        crash_mid_disable(&vault, scopes);
        {
            let conn = state.db.lock().unwrap();
            decrypt_all_vault_files(&conn, &vault, &key).unwrap();
            crate::plugins::secrets::set(&conn, Some(&[9u8; 32]), "com.test.sync", "stranger", "x").unwrap();
        }
        *state.encryption_key.lock().unwrap() = None;
        assert!(!unlock_vault_core("pw", &state).unwrap());
        assert!(crypto::read_vault_lock(&vault).unwrap().is_some());

        // Without it, finished: the secret that opens is plain.
        {
            let conn = state.db.lock().unwrap();
            conn.execute("DELETE FROM plugin_secret WHERE key = 'stranger'", []).unwrap();
        }
        crash_mid_disable(&vault, scopes);
        {
            let conn = state.db.lock().unwrap();
            decrypt_all_vault_files(&conn, &vault, &key).unwrap();
        }
        *state.encryption_key.lock().unwrap() = None;
        std::fs::write(vault.join("raw/half.fit.syzify-part"), b"half").unwrap();
        assert!(unlock_vault_core("pw", &state).unwrap());
        assert!(crypto::read_vault_lock(&vault).unwrap().is_none());
        assert_eq!(plain_secrets(&state), 1);
        // The satellite key too (#418): its vault key is gone with the lock.
        assert_eq!(crate::maps::satellite::key(&state.db.lock().unwrap(), None).unwrap().as_deref(), Some("esri-1"));
        assert!(!vault.join("raw/half.fit.syzify-part").exists(), "a half-written file goes");
    }

    /// A plain database the boot could not read for a moment is held locked:
    /// finishing then would leave the placeholder in its place. The unlock
    /// opens it and puts the encryption back instead.
    #[test]
    fn unlock_does_not_finish_a_disable_over_a_database_held_locked() {
        let vault = ScratchDir::new("disable_finish_db_held");
        let scopes = crypto::EncryptionScopes { activities: true, database: false, photos: false };
        let state = vault_with_two_raw_files(&vault, scopes);
        let key = state.encryption_key.lock().unwrap().unwrap();
        crash_mid_disable(&vault, scopes);
        {
            let conn = state.db.lock().unwrap();
            decrypt_all_vault_files(&conn, &vault, &key).unwrap();
        }
        *state.db.lock().unwrap() = rusqlite::Connection::open_in_memory().unwrap();
        *state.db_locked.lock().unwrap() = true;
        *state.encryption_key.lock().unwrap() = None;

        assert!(!unlock_vault_core("pw", &state).unwrap());
        assert!(db_usable(&state));
        assert_eq!(crypto::read_vault_lock(&vault).unwrap().unwrap().scopes, scopes);
        assert_eq!(raw_paths(&state), ["raw/a.fit.enc", "raw/b.fit.enc"]);
    }

    /// Something in the files that cannot be looked into may be ciphertext:
    /// the Disable is not finished, the encryption comes back.
    #[cfg(unix)]
    #[test]
    fn unlock_does_not_finish_a_disable_past_what_it_cannot_see() {
        use std::os::unix::fs::PermissionsExt;
        let vault = ScratchDir::new("disable_finish_unseen");
        let scopes = crypto::EncryptionScopes { activities: true, database: false, photos: true };
        let state = vault_with_two_raw_files(&vault, scopes);
        let key = state.encryption_key.lock().unwrap().unwrap();
        crash_mid_disable(&vault, scopes);
        {
            let conn = state.db.lock().unwrap();
            decrypt_all_vault_files(&conn, &vault, &key).unwrap();
        }
        *state.encryption_key.lock().unwrap() = None;
        std::fs::create_dir_all(vault.join("photos/closed")).unwrap();
        let closed = |mode| std::fs::set_permissions(vault.join("photos/closed"), std::fs::Permissions::from_mode(mode)).unwrap();
        closed(0o000);

        let unlocked = unlock_vault_core("pw", &state);
        closed(0o755);
        assert_eq!(unlocked.unwrap(), false);
        let lock = crypto::read_vault_lock(&vault).unwrap().unwrap();
        assert_eq!((lock.scopes, lock.disabling), (scopes, None));
        assert_eq!(raw_paths(&state), ["raw/a.fit.enc", "raw/b.fit.enc"]);
    }

    /// A second Disable after such a crash that fails too goes back to the
    /// scopes the vault had, not to the ones the crash left off: the files
    /// it decrypted and the one imported meanwhile are encrypted again.
    #[test]
    fn a_failed_disable_after_a_crash_puts_the_original_scopes_back() {
        let vault = ScratchDir::new("disable_crash_twice");
        let scopes = crypto::EncryptionScopes { activities: true, database: false, photos: true };
        let state = vault_with_two_raw_files(&vault, scopes);
        let key = state.encryption_key.lock().unwrap().unwrap();
        crash_mid_disable(&vault, scopes);
        *state.encryption_key.lock().unwrap() = None;
        std::fs::write(vault.join("raw/late.fit"), b"late").unwrap();
        // b.fit cannot be written: the sweep fails after a.fit.
        std::fs::create_dir(vault.join("raw/b.fit")).unwrap();

        let err = disable_encryption_core("pw", &state).unwrap_err();

        assert!(err.to_string().starts_with("raw/b.fit.enc: "), "{err}");
        let lock = crypto::read_vault_lock(&vault).unwrap().unwrap();
        assert_eq!(lock.scopes, scopes);
        assert_eq!(lock.disabling, None);
        assert_eq!(raw_paths(&state), ["raw/a.fit.enc", "raw/b.fit.enc"]);
        assert!(vault.join("raw/late.fit.enc").exists() && !vault.join("raw/late.fit").exists());

        // Fixed, it completes.
        std::fs::remove_dir(vault.join("raw/b.fit")).unwrap();
        *state.encryption_key.lock().unwrap() = Some(key);
        disable_encryption_core("pw", &state).unwrap();
        assert!(crypto::read_vault_lock(&vault).unwrap().is_none());
    }

    /// Crashed past the database, a second Disable that fails goes back to
    /// the database as the file is — plain — not as it was: "on" over it
    /// would never open again.
    #[test]
    fn a_failed_disable_after_a_crash_past_the_database_keeps_it_openable() {
        let vault = ScratchDir::new("disable_crash_db_twice");
        let scopes = crypto::EncryptionScopes { activities: true, database: true, photos: false };
        let state = vault_with_two_raw_files(&vault, scopes);
        let key = state.encryption_key.lock().unwrap().unwrap();
        crash_mid_disable(&vault, scopes);
        decrypt_database_in_place(&state, &key).unwrap();
        *state.encryption_key.lock().unwrap() = None;
        std::fs::create_dir(vault.join("raw/b.fit")).unwrap();

        disable_encryption_core("pw", &state).unwrap_err();
        let lock = crypto::read_vault_lock(&vault).unwrap().unwrap();
        assert!(!lock.scopes.database, "the database is plain");
        assert!(lock.scopes.activities);

        // The next boot opens it.
        *state.db.lock().unwrap() = rusqlite::Connection::open_in_memory().unwrap();
        *state.db_locked.lock().unwrap() = true;
        unlock_vault_core("pw", &state).unwrap();
        assert!(db_usable(&state));
    }

    /// A Disable under way says what the scopes were in the lock; one that
    /// fails takes it out again, and one that settles locked does too.
    #[test]
    fn a_disable_keeps_the_scopes_beside_the_lock_until_it_is_over() {
        let vault = ScratchDir::new("disable_keeps_scopes");
        let scopes = crypto::EncryptionScopes { activities: true, database: true, photos: false };
        let state = vault_with_two_raw_files(&vault, scopes);
        std::fs::create_dir(vault.join("raw/b.fit")).unwrap();
        disable_encryption_core("pw", &state).unwrap_err();
        let lock = crypto::read_vault_lock(&vault).unwrap().unwrap();
        assert_eq!((lock.scopes, lock.disabling), (scopes, None));

        let mut lock = lock;
        lock.disabling = Some(scopes);
        assert!(settle_locked_encrypted(&state, &mut lock, scopes));
        assert_eq!(crypto::read_vault_lock(&vault).unwrap().unwrap().disabling, None);
    }

    /// Turning encryption on and off with photos behind a link out of the
    /// vault: the photo its row names is encrypted and its row repointed, a
    /// file of the user's beside it is not touched (#353).
    #[cfg(unix)]
    #[test]
    fn encryption_behind_a_photos_link_takes_only_the_vaults_photos() {
        use std::os::unix::fs::symlink;
        let vault = ScratchDir::new("enc_photos_link");
        let home = ScratchDir::new("enc_photos_link_home");
        let state = test_state_with(&vault, crate::init_vault(&vault).unwrap());
        std::fs::create_dir_all(vault.join("photos")).unwrap();
        std::fs::write(home.join("p.jpg"), b"pixels").unwrap();
        std::fs::create_dir_all(home.join("Documents")).unwrap();
        std::fs::write(home.join("Documents/thesis.doc"), b"mine").unwrap();
        symlink(&*home, vault.join("photos/act")).unwrap();
        {
            let conn = state.db.lock().unwrap();
            conn.execute("INSERT INTO activity (id, start_time, sport_type) VALUES ('act', '2026-01-01T08:00:00Z', 'run')", []).unwrap();
            conn.execute(
                "INSERT INTO photo (id, activity_id, path_in_vault, mime_type, size_bytes, hash_sha256)
                 VALUES ('p', 'act', 'photos/act/p.jpg', 'image/jpeg', 6, 'h')",
                [],
            )
            .unwrap();
        }
        let photo_path = |state: &AppState| -> String {
            state.db.lock().unwrap().query_row("SELECT path_in_vault FROM photo", [], |r| r.get(0)).unwrap()
        };
        let scopes = crypto::EncryptionScopes { activities: true, database: false, photos: true };

        enable_encryption_core("pw", scopes, &state).unwrap();
        assert!(home.join("p.jpg.enc").exists());
        assert_eq!(photo_path(&state), "photos/act/p.jpg.enc");
        assert_eq!(std::fs::read(home.join("Documents/thesis.doc")).unwrap(), b"mine");

        // Settling locked after a failed Disable has no rows to go by: it
        // encrypts nothing behind the link, the user's files least of all.
        let key = state.encryption_key.lock().unwrap().unwrap();
        crypto::decrypt_file(&key, &home.join("p.jpg.enc")).unwrap();
        let mut lock = crypto::read_vault_lock(&vault).unwrap().unwrap();
        settle_after_failed_decrypt(&state, &key, &mut lock, scopes);
        assert!(home.join("p.jpg").exists(), "left for the unlock's resume");
        assert_eq!(std::fs::read(home.join("Documents/thesis.doc")).unwrap(), b"mine");
        // The unlock, with rows, puts it back.
        *state.db.lock().unwrap() = crate::init_vault(&vault).unwrap();
        *state.db_locked.lock().unwrap() = false;
        unlock_vault_core("pw", &state).unwrap();
        assert!(home.join("p.jpg.enc").exists());
        assert_eq!(std::fs::read(home.join("Documents/thesis.doc")).unwrap(), b"mine");

        disable_encryption_core("pw", &state).unwrap();
        assert_eq!(std::fs::read(home.join("p.jpg")).unwrap(), b"pixels");
        assert_eq!(photo_path(&state), "photos/act/p.jpg");
        assert_eq!(std::fs::read(home.join("Documents/thesis.doc")).unwrap(), b"mine");
    }

    /// A vault with a plugin secret and one raw file, encrypted in `scopes`.
    fn encrypted_vault(vault: &Path, scopes: crypto::EncryptionScopes) -> AppState {
        let state = test_state_with(vault, crate::init_vault(vault).unwrap());
        std::fs::write(vault.join("raw/a.fit"), b"workout").unwrap();
        enable_encryption_core("pw", scopes, &state).unwrap();
        let key = state.encryption_key.lock().unwrap().unwrap();
        {
            let conn = state.db.lock().unwrap();
            db::plugins::upsert_plugin(&conn, &test_plugin("com.test.sync")).unwrap();
            crate::plugins::secrets::set(&conn, Some(&key), "com.test.sync", "token", "t").unwrap();
        }
        state
    }

    fn plain_secrets(state: &AppState) -> usize {
        db::plugins::secrets_where(&state.db.lock().unwrap(), false).unwrap().len()
    }

    /// A plain database that cannot be read for a moment (an antivirus, no
    /// file handles left) is not an encrypted one: taken for it, the lock
    /// would claim a database that then never opens.
    #[cfg(unix)]
    #[test]
    fn disable_with_a_database_it_cannot_read_changes_nothing() {
        use std::os::unix::fs::PermissionsExt;
        let vault = ScratchDir::new("disable_db_busy");
        let scopes = crypto::EncryptionScopes { activities: true, database: false, photos: false };
        let state = encrypted_vault(&vault, scopes);
        let db = vault.join("vault.db");
        std::fs::set_permissions(&db, std::fs::Permissions::from_mode(0o000)).unwrap();

        let err = disable_encryption_core("pw", &state).unwrap_err();

        std::fs::set_permissions(&db, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(err.to_string().contains("vault.db"), "{err}");
        assert_eq!(crypto::read_vault_lock(&vault).unwrap().unwrap().scopes, scopes);
        assert!(!*state.db_locked.lock().unwrap() && db_usable(&state), "still open");
        assert!(vault.join("raw/a.fit.enc").exists());
        assert_eq!(plain_secrets(&state), 0);
        disable_encryption_core("pw", &state).unwrap();
        assert!(crypto::read_vault_lock(&vault).unwrap().is_none());
    }

    /// The database was decrypted and only its reopening failed (here a file
    /// in place of tiles/): the lock must not claim it encrypted, or no
    /// password opens the vault again. Unlock opens it, Disable completes.
    #[test]
    fn disable_whose_reopen_fails_still_unlocks() {
        let vault = ScratchDir::new("disable_reopen");
        let scopes = crypto::EncryptionScopes { activities: true, database: true, photos: false };
        let state = encrypted_vault(&vault, scopes);
        std::fs::remove_dir_all(vault.join("tiles")).unwrap();
        std::fs::write(vault.join("tiles"), b"").unwrap();

        disable_encryption_core("pw", &state).unwrap_err();

        assert!(crate::plaintext_db_readable(&vault), "decrypted before it failed");
        let lock = crypto::read_vault_lock(&vault).unwrap().expect("lock kept");
        assert!(lock.scopes.activities && !lock.scopes.database);
        assert!(*state.db_locked.lock().unwrap() && state.encryption_key.lock().unwrap().is_none());
        assert!(vault.join("raw/a.fit.enc").exists(), "encrypted again");

        std::fs::remove_file(vault.join("tiles")).unwrap();
        unlock_vault_core("pw", &state).unwrap();
        assert!(db_usable(&state));
        assert!(!crypto::read_vault_lock(&vault).unwrap().unwrap().scopes.database, "not claimed");
        assert_eq!(plain_secrets(&state), 0, "the secret is sealed again");
        disable_encryption_core("pw", &state).unwrap();
        assert!(crypto::read_vault_lock(&vault).unwrap().is_none());
    }

    /// A lock that says "encrypted" does not open a plain database put in its
    /// place: only both together make it plain.
    #[test]
    fn unlock_refuses_a_plain_database_under_an_encrypted_scope() {
        let vault = ScratchDir::new("unlock_swapped");
        let scopes = crypto::EncryptionScopes { activities: false, database: true, photos: false };
        let state = encrypted_vault(&vault, scopes);
        let key = state.encryption_key.lock().unwrap().unwrap();
        *state.db.lock().unwrap() = rusqlite::Connection::open_in_memory().unwrap();
        db::dbcrypt::decrypt_database(&vault.join("vault.db"), &key).unwrap();
        *state.db_locked.lock().unwrap() = true;
        unlock_vault_core("pw", &state).unwrap_err();
        assert!(*state.db_locked.lock().unwrap());
    }

    /// The lock cannot be written (a folder in its part's place): nothing has
    /// changed, and the plugin secret, decrypted by then, is sealed again.
    #[test]
    fn disable_that_cannot_write_the_lock_seals_the_secrets_again() {
        let vault = ScratchDir::new("disable_lock_write");
        let scopes = crypto::EncryptionScopes { activities: true, database: true, photos: false };
        let state = encrypted_vault(&vault, scopes);
        let part = vault.join("vault.lock.syzify-part");
        std::fs::create_dir(&part).unwrap();

        disable_encryption_core("pw", &state).unwrap_err();

        assert_eq!(plain_secrets(&state), 0);
        assert_eq!(crypto::read_vault_lock(&vault).unwrap().unwrap().scopes, scopes);
        assert!(vault.join("raw/a.fit.enc").exists());
        assert!(!crate::plaintext_db_readable(&vault));
        std::fs::remove_dir(&part).unwrap();
        disable_encryption_core("pw", &state).unwrap();
    }

    /// A folder in raw/ that cannot be looked into keeps nothing else in
    /// plaintext, at Enable or at unlock (a photo too), and Disable refuses
    /// before it changes anything, naming it.
    #[cfg(unix)]
    #[test]
    fn a_closed_folder_does_not_keep_the_vault_plain() {
        use std::os::unix::fs::PermissionsExt;
        let vault = ScratchDir::new("closed_folder");
        std::fs::create_dir_all(vault.join("raw/closed")).unwrap();
        let chmod = |mode| {
            std::fs::set_permissions(vault.join("raw/closed"), std::fs::Permissions::from_mode(mode)).unwrap()
        };
        chmod(0o000);
        let scopes = crypto::EncryptionScopes { activities: true, database: true, photos: true };
        let state = encrypted_vault(&vault, scopes);
        let raw_encrypted = vault.join("raw/a.fit.enc").exists();
        std::fs::create_dir_all(vault.join("photos/act")).unwrap();
        std::fs::write(vault.join("photos/act/p.jpg"), b"pixels").unwrap();
        let unlocked = unlock_vault_core("pw", &state);
        let refused = disable_encryption_core("pw", &state);
        chmod(0o755);

        assert!(raw_encrypted, "at Enable");
        unlocked.unwrap();
        assert!(vault.join("photos/act/p.jpg.enc").exists(), "at unlock");
        let refused = refused.unwrap_err();
        assert_eq!(refused.code, Some("encryption.unreadableFiles"), "{refused}");
        assert_eq!(refused.params["files"], "raw/closed");
        assert!(vault.join("raw/a.fit.enc").exists() && !crate::plaintext_db_readable(&vault));
        assert_eq!(crypto::read_vault_lock(&vault).unwrap().unwrap().scopes, scopes);
        disable_encryption_core("pw", &state).unwrap();
    }

    /// Unlock waits its turn: a failed Disable is locked while it still
    /// encrypts its files again.
    #[test]
    fn unlock_is_refused_while_the_vault_is_busy() {
        let vault = ScratchDir::new("unlock_busy");
        let scopes = crypto::EncryptionScopes { activities: true, database: false, photos: false };
        let state = encrypted_vault(&vault, scopes);
        let flight = state.vault_flight.try_begin().unwrap();
        assert_eq!(unlock_vault_core("pw", &state).unwrap_err().code, Some("vault.busy"));
        drop(flight);
        unlock_vault_core("pw", &state).unwrap();
        assert!(state.vault_flight.try_begin().is_some(), "given back");
    }

    /// A vault.db that is not there is an error at unlock, whatever the lock
    /// says: no empty database takes its place.
    #[test]
    fn unlock_makes_no_database_in_place_of_a_missing_one() {
        for database in [true, false] {
            let vault = ScratchDir::new("unlock_missing_db");
            let scopes = crypto::EncryptionScopes { activities: true, database, photos: false };
            let state = encrypted_vault(&vault, scopes);
            *state.db.lock().unwrap() = rusqlite::Connection::open_in_memory().unwrap();
            *state.db_locked.lock().unwrap() = true;
            let db = vault.join("vault.db");
            std::fs::remove_file(&db).unwrap();
            let err = unlock_vault_core("pw", &state).unwrap_err();
            assert!(err.to_string().contains("vault.db"), "{err}");
            assert!(!db.exists() && *state.db_locked.lock().unwrap(), "database: {database}");
        }
    }

    /// With the scopes not written back, unlock would not repoint the rows:
    /// files encrypted then would be lost to the app, so they stay as they are.
    #[test]
    fn files_stay_plain_when_the_settled_lock_is_not_written() {
        let vault = ScratchDir::new("settle_no_lock");
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        std::fs::write(vault.join("raw/a.fit"), b"workout").unwrap();
        let state = test_state(&vault);
        let part = vault.join("vault.lock.syzify-part");
        std::fs::create_dir(&part).unwrap();
        let mut lock = lock_with(false, false);
        let scopes = lock_with(true, true).scopes;
        settle_after_failed_decrypt(&state, &[1; 32], &mut lock, scopes);
        assert!(vault.join("raw/a.fit").exists() && !vault.join("raw/a.fit.enc").exists());
        assert!(*state.db_locked.lock().unwrap());

        std::fs::remove_dir(&part).unwrap();
        settle_after_failed_decrypt(&state, &[1; 32], &mut lock, scopes);
        assert!(vault.join("raw/a.fit.enc").exists(), "written, they are encrypted");
    }

    /// The check and the sweep see the same files, a nested one too: none
    /// stays encrypted once the key is gone.
    #[test]
    fn disable_decrypts_a_nested_raw_file() {
        let vault = ScratchDir::new("disable_nested");
        let scopes = crypto::EncryptionScopes { activities: true, database: false, photos: false };
        let state = encrypted_vault(&vault, scopes);
        let key = state.encryption_key.lock().unwrap().unwrap();
        std::fs::create_dir(vault.join("raw/sub")).unwrap();
        std::fs::write(vault.join("raw/sub/n.fit"), b"nested").unwrap();
        crypto::encrypt_file(&key, &vault.join("raw/sub/n.fit")).unwrap();
        disable_encryption_core("pw", &state).unwrap();
        assert_eq!(std::fs::read(vault.join("raw/sub/n.fit")).unwrap(), b"nested");
        assert!(!vault.join("raw/sub/n.fit.enc").exists());
    }

    /// The refusal names ten files at most and counts the rest; every one
    /// is in `all`, for the screen to hand over whole (#331).
    #[test]
    fn the_unreadable_refusal_names_ten_files() {
        let files: Vec<String> = (1..=12).map(|i| format!("f{i}")).collect();
        let named = |n: usize| unreadable_refusal(&files[..n]).params["files"].clone();
        assert_eq!(named(2), "f1, f2");
        assert_eq!(named(10), "f1, f2, f3, f4, f5, f6, f7, f8, f9, f10");
        assert_eq!(named(12), "f1, f2, f3, f4, f5, f6, f7, f8, f9, f10, … (+2)");
        assert_eq!(unreadable_refusal(&files).params["all"], serde_json::json!(files));
        let text = unreadable_refusal(&files).to_string();
        assert!(text.contains("files or folders") && text.contains("drive they are on is connected"), "{text}");
    }

    /// What a crash left half-written goes at the next unlock.
    #[test]
    fn unlock_removes_half_written_files() {
        let vault = ScratchDir::new("unlock_parts");
        let conn = crate::init_vault(&vault).unwrap();
        let state = test_state_with(&vault, conn);
        let scopes = crypto::EncryptionScopes { activities: true, database: false, photos: false };
        enable_encryption_core("pw", scopes, &state).unwrap();
        std::fs::create_dir_all(vault.join("photos/act")).unwrap();
        let parts = ["raw/a.fit.syzify-part", "photos/act/p.jpg.syzify-part"];
        for part in parts {
            std::fs::write(vault.join(part), b"half").unwrap();
        }
        unlock_vault_core("pw", &state).unwrap();
        for part in parts {
            assert!(!vault.join(part).exists(), "{part}");
            assert!(!vault.join(format!("{part}.enc")).exists(), "{part} is not a vault file");
        }
    }

    /// #211: one file that does not open must not leave the database readable
    /// on disk: Disable refuses before it changes anything, and names the file.
    #[test]
    fn disable_with_an_unreadable_file_changes_nothing() {
        let vault = ScratchDir::new("disable_unreadable");
        let conn = crate::init_vault(&vault).unwrap();
        let state = test_state_with(&vault, conn);
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        for name in ["a.fit", "b.fit", "c.fit"] {
            std::fs::write(vault.join("raw").join(name), b"workout").unwrap();
        }
        let scopes = crypto::EncryptionScopes { activities: true, database: true, photos: true };
        enable_encryption_core("pw", scopes, &state).unwrap();
        std::fs::write(vault.join("raw/b.fit.enc"), b"not ciphertext").unwrap();
        std::fs::create_dir_all(vault.join("photos/act")).unwrap();
        std::fs::write(vault.join("photos/act/p.jpg.enc"), b"short").unwrap();

        let err = disable_encryption_core("pw", &state).unwrap_err();

        assert!(!crate::plaintext_db_readable(&vault), "the database stays encrypted");
        assert!(vault.join("raw/a.fit.enc").exists(), "the file before the bad one stays encrypted");
        assert_eq!(err.code, Some("encryption.unreadableFiles"), "{err}");
        assert_eq!(err.params["files"], "raw/b.fit.enc, photos/act/p.jpg.enc", "every bad file is named");
        let lock = crypto::read_vault_lock(&vault).unwrap().expect("lock kept");
        assert_eq!(lock.scopes, scopes, "scopes untouched");

        // The bad files moved out of the vault, Disable completes.
        std::fs::remove_file(vault.join("raw/b.fit.enc")).unwrap();
        std::fs::remove_file(vault.join("photos/act/p.jpg.enc")).unwrap();
        disable_encryption_core("pw", &state).unwrap();
        assert!(crypto::read_vault_lock(&vault).unwrap().is_none());
        assert!(crate::plaintext_db_readable(&vault));
        assert!(vault.join("raw/a.fit").exists() && vault.join("raw/c.fit").exists());
    }

    /// The critical data-loss guard: if the DB was encrypted but the reopen
    /// failed, enable must NOT delete vault.lock — that lock holds the only copy
    /// of the salt, and removing it makes the encrypted database unrecoverable.
    /// Here the DB IS unreadable-as-plaintext, so the lock is preserved and the
    /// vault is left locked for a restart+unlock to heal.
    #[test]
    fn enable_keeps_the_lock_when_the_db_is_encrypted_but_unreadable() {
        let vault = ScratchDir::new("enable_keeplock");
        let conn = crate::init_vault(&vault).unwrap();
        let state = test_state_with(&vault, conn);

        // Simulate "encrypted on disk but not openable as plaintext" by making
        // vault.db a directory (Connection::open fails → plaintext_db_readable
        // is false), the same branch a post-encryption reopen failure takes.
        std::fs::remove_file(vault.join("vault.db")).unwrap();
        std::fs::create_dir(vault.join("vault.db")).unwrap();

        let _ = enable_encryption_core(
            "pw",
            crypto::EncryptionScopes { activities: false, database: true, photos: false },
            &state,
        )
        .unwrap_err();

        // The lock (salt) is PRESERVED — never discarded, so the data stays
        // recoverable — and the vault is locked. What vault.db is cannot be
        // told, so the scope is not claimed: unlock heals it.
        let lock = crypto::read_vault_lock(&vault).unwrap().expect("lock preserved");
        assert!(!lock.scopes.database);
        assert!(*state.db_locked.lock().unwrap());
        // The in-memory key is cleared so status reports locked=true (UnlockModal
        // appears) rather than unlocked-over-a-dead-placeholder.
        assert!(state.encryption_key.lock().unwrap().is_none());
    }

    /// A file-scope encryption failure must NOT roll back / delete the lock:
    /// the vault is genuinely enabled and any straggler is retried on unlock —
    /// deleting the lock while ciphertext remained was permanent data loss.
    #[cfg(unix)]
    #[test]
    fn enable_file_failure_keeps_the_vault_enabled() {
        use std::os::unix::fs::PermissionsExt;
        let vault = ScratchDir::new("enable_file_besteffort");
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        std::fs::write(vault.join("raw/ok.fit"), b"a").unwrap();
        // An unreadable raw file the bulk pass will choke on.
        let bad = vault.join("raw/bad.fit");
        std::fs::write(&bad, b"b").unwrap();
        std::fs::set_permissions(&bad, std::fs::Permissions::from_mode(0o000)).unwrap();
        let conn = crate::init_vault(&vault).unwrap();
        let state = test_state_with(&vault, conn);

        // Activities-only enable (no DB scope) — the branch that used to delete
        // the lock on a file failure.
        let _ = enable_encryption_core(
            "pw",
            crypto::EncryptionScopes { activities: true, database: false, photos: false },
            &state,
        );

        // Enabled and intact: lock present with the scope on, key still held.
        let lock = crypto::read_vault_lock(&vault).unwrap().expect("lock kept");
        assert!(lock.scopes.activities);
        assert!(state.encryption_key.lock().unwrap().is_some());

        let _ = std::fs::set_permissions(&bad, std::fs::Permissions::from_mode(0o644));
    }

    /// A single unreadable file must not turn every unlock into a lockout: the
    /// password is verified and the DB opens, so unlock SUCCEEDS and the
    /// best-effort resume just logs the straggler for next time.
    #[cfg(unix)]
    #[test]
    fn unlock_is_best_effort_when_a_file_cant_be_read() {
        use std::os::unix::fs::PermissionsExt;
        let vault = ScratchDir::new("unlock_besteffort");
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        let conn = crate::init_vault(&vault).unwrap();
        let state = test_state_with(&vault, conn);

        // Enable the activities scope, then drop in an unreadable plaintext file
        // the next resume pass will choke on.
        enable_encryption_core(
            "pw",
            crypto::EncryptionScopes { activities: true, database: false, photos: false },
            &state,
        )
        .unwrap();
        let bad = vault.join("raw/locked.fit");
        std::fs::write(&bad, b"workout").unwrap();
        std::fs::set_permissions(&bad, std::fs::Permissions::from_mode(0o000)).unwrap();

        // Clear the in-memory key so unlock runs its resume pass for real.
        *state.encryption_key.lock().unwrap() = None;
        // Unlock still succeeds despite the unreadable straggler.
        unlock_vault_core("pw", &state).unwrap();
        assert!(state.encryption_key.lock().unwrap().is_some());

        let _ = std::fs::set_permissions(&bad, std::fs::Permissions::from_mode(0o644));
    }

    fn switch_fixture(name: &str) -> (ScratchDir, PathBuf, PathBuf) {
        let tmp = ScratchDir::new(&format!("switch_{name}"));
        let current = tmp.join("current");
        let other = tmp.join("other");
        for v in [&current, &other] {
            std::fs::create_dir_all(v).unwrap();
            std::fs::write(v.join("vault.db"), b"db").unwrap();
        }
        (tmp, current, other)
    }

    /// Switching only ever writes the marker — and keeps the vault-operation
    /// slot taken afterwards, so nothing mutates the old vault before the
    /// restart that follows.
    #[test]
    fn switch_vault_writes_marker_and_holds_the_flight_slot() {
        let (tmp, current, other) = switch_fixture("ok");
        let cfg = tmp.join("cfg");
        let state = test_state(&current);

        let root = switch_vault_core(&other, true, &cfg, &state).unwrap();
        assert_eq!(root, std::fs::canonicalize(&other).unwrap());
        assert_eq!(vault::read_location(&cfg), Some(root));
        assert!(state.vault_flight.try_begin().is_none(), "slot must stay taken");
        // Both vaults untouched.
        assert!(current.join("vault.db").exists());
        assert!(other.join("vault.db").exists());
    }

    /// Every refusal is side-effect-free: no marker, slot released.
    #[test]
    fn switch_vault_refusals_leave_no_marker() {
        let (tmp, current, other) = switch_fixture("refuse");
        let cfg = tmp.join("cfg");
        let state = test_state(&current);

        {
            let _running = state.vault_flight.try_begin().unwrap();
            let err = switch_vault_core(&other, true, &cfg, &state).unwrap_err();
            assert_eq!(err.code, Some("vault.busy"));
        }
        let err = switch_vault_core(&current, true, &cfg, &state).unwrap_err();
        assert_eq!(err, CommandError::coded("vault.alreadyCurrent", "This is already the current vault"));
        // Spelled through a symlink it is still the current vault.
        #[cfg(unix)]
        {
            let alias = tmp.join("alias");
            std::os::unix::fs::symlink(&current, &alias).unwrap();
            let err = switch_vault_core(&alias, true, &cfg, &state).unwrap_err();
            assert_eq!(err.code, Some("vault.alreadyCurrent"));
        }
        let empty = tmp.join("empty");
        std::fs::create_dir(&empty).unwrap();
        let err = switch_vault_core(&empty, true, &cfg, &state).unwrap_err();
        assert_eq!(err.code, Some("vault.noVaultFound"), "the vault module's code reaches the command");
        let err = switch_vault_core(&current.join("nested"), false, &cfg, &state).unwrap_err();
        assert_eq!(err.code, Some("vault.insideVault"));

        // A root the marker can't hold verbatim (trailing space is legal on
        // unix filesystems) is refused after the write — and rolled back.
        #[cfg(unix)]
        {
            let trailing = tmp.join("trailing ");
            std::fs::create_dir(&trailing).unwrap();
            std::fs::write(trailing.join("vault.db"), b"db").unwrap();
            let err = switch_vault_core(&trailing, true, &cfg, &state).unwrap_err();
            assert_eq!(err.code, Some("vault.unstorableName"));
        }

        assert_eq!(vault::read_location(&cfg), None);
        assert!(state.vault_flight.try_begin().is_some(), "slot must be free");
    }

    /// The parent of a vault (the usual one-level-up miss) opens the vault in
    /// its `Syzify` subfolder; a fresh vault in an empty folder is allowed.
    #[test]
    fn switch_vault_resolves_parent_pick_and_fresh_folder() {
        let (tmp, current, _other) = switch_fixture("parent");
        let cfg = tmp.join("cfg");
        let home = tmp.join("home");
        std::fs::create_dir_all(home.join("Syzify")).unwrap();
        std::fs::write(home.join("Syzify/vault.db"), b"db").unwrap();
        std::fs::write(home.join("notes.txt"), b"x").unwrap();
        let state = test_state(&current);
        let root = switch_vault_core(&home, true, &cfg, &state).unwrap();
        assert_eq!(root, std::fs::canonicalize(home.join("Syzify")).unwrap());

        let state = test_state(&current);
        let fresh = tmp.join("fresh");
        let root = switch_vault_core(&fresh, false, &cfg, &state).unwrap();
        assert_eq!(root, std::fs::canonicalize(&tmp).unwrap().join("fresh"));
        assert_eq!(vault::read_location(&cfg), Some(root));
    }
}
