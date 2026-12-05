use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit, OsRng};
use aes_gcm::{Aes256Gcm, Nonce};
use pbkdf2::pbkdf2_hmac;
use rand::RngCore;
use sha2::Sha256;

const PBKDF2_ITERATIONS: u32 = 600_000;
const VERIFIER_PLAINTEXT: &[u8] = b"syzify-verifier-v1";

/// Which parts of the vault a given lock encrypts. Independent toggles so the
/// user can protect e.g. the GPS database without also encrypting raw imports.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct EncryptionScopes {
    /// Raw imported workout files under `raw/` (the original feature).
    pub activities: bool,
    /// The SQLite database (`vault.db`) — encrypted transparently via SQLCipher.
    pub database: bool,
    /// Photo attachments and thumbnails under `photos/`.
    pub photos: bool,
}

impl EncryptionScopes {
    /// Historical default for a vault.lock written before scopes existed:
    /// activities-only, matching the original behavior.
    pub fn activities_only() -> Self {
        Self { activities: true, database: false, photos: false }
    }

    pub fn any(&self) -> bool {
        self.activities || self.database || self.photos
    }
}

impl Default for EncryptionScopes {
    fn default() -> Self {
        Self::activities_only()
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct VaultLock {
    pub salt: String,           // hex-encoded 32-byte salt
    pub verifier: String,       // hex-encoded encrypted verifier
    pub nonce: String,          // hex-encoded 12-byte nonce for verifier
    pub created_at: String,     // ISO 8601 timestamp
    /// Missing in locks written before multi-scope support → activities-only.
    #[serde(default)]
    pub scopes: EncryptionScopes,
    /// The scopes the vault had when a Disable began; there only while one
    /// is under way (#329). Disable turns `scopes` off before it decrypts, so
    /// a crash in between would lose them: unlock puts the file scopes back
    /// from here and encrypts again what was decrypted. Written only when
    /// set, so a lock without a Disable under way is as before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabling: Option<EncryptionScopes>,
}

pub fn derive_key(password: &str, salt: &[u8; 32]) -> [u8; 32] {
    let mut key = [0u8; 32];
    pbkdf2_hmac::<Sha256>(password.as_bytes(), salt, PBKDF2_ITERATIONS, &mut key);
    key
}

pub fn generate_salt() -> [u8; 32] {
    let mut salt = [0u8; 32];
    OsRng.fill_bytes(&mut salt);
    salt
}

pub fn create_verifier(key: &[u8; 32]) -> Result<(Vec<u8>, [u8; 12]), String> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| format!("Failed to create cipher: {}", e))?;
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ciphertext = cipher
        .encrypt(nonce, VERIFIER_PLAINTEXT)
        .map_err(|e| format!("Failed to encrypt verifier: {}", e))?;
    Ok((ciphertext, nonce_bytes))
}

pub fn verify_password(key: &[u8; 32], verifier: &[u8], nonce: &[u8; 12]) -> bool {
    let cipher = match Aes256Gcm::new_from_slice(key) {
        Ok(c) => c,
        Err(_) => return false,
    };
    let nonce = Nonce::from_slice(nonce);
    match cipher.decrypt(nonce, verifier) {
        Ok(plaintext) => plaintext == VERIFIER_PLAINTEXT,
        Err(_) => false,
    }
}

/// Seal bytes under the vault key: `[12-byte nonce][ciphertext+tag]`, with
/// `aad` bound into the tag — the row identity for a plugin secret, so a
/// ciphertext copied to another row does not open there.
pub fn seal(key: &[u8; 32], aad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| format!("Failed to create cipher: {}", e))?;
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), aes_gcm::aead::Payload { msg: plaintext, aad })
        .map_err(|e| format!("Failed to seal: {}", e))?;
    let mut out = Vec::with_capacity(12 + ciphertext.len());
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

/// Reverse of [`seal`]; fails on a wrong key, a wrong `aad` or a changed byte.
pub fn open(key: &[u8; 32], aad: &[u8], blob: &[u8]) -> Result<Vec<u8>, String> {
    if blob.len() < 12 + 16 {
        return Err("sealed value is too short".to_string());
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| format!("Failed to create cipher: {}", e))?;
    cipher
        .decrypt(Nonce::from_slice(&blob[..12]), aes_gcm::aead::Payload { msg: &blob[12..], aad })
        .map_err(|_| "sealed value does not open: wrong key or tampered".to_string())
}

/// What a file is called while it is being written (see [`replace_file`]).
const PART: &str = ".syzify-part";

/// Write `path` whole or not at all: the bytes go to a file beside it, which
/// then takes its name. A plain `fs::write` that runs out of space leaves a
/// cut file under the real name — a cut `x` next to a good `x.enc` would be
/// encrypted over it by the next sweep, and a cut vault.lock loses the salt.
fn replace_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut part = path.as_os_str().to_owned();
    part.push(PART);
    let part = PathBuf::from(part);
    let sync = |f: fs::File| f.sync_all().or_else(|e| if cannot_sync(&e) { Ok(()) } else { Err(e) });
    let written = fs::File::create(&part)
        .and_then(|mut f| f.write_all(bytes).and_then(|_| sync(f)))
        .and_then(|_| fs::rename(&part, path));
    if written.is_err() {
        let _ = fs::remove_file(&part);
    }
    written
}

/// Whether a sync failed because the drive cannot sync at all, as some network
/// drives cannot (the write itself went through), rather than lost the data.
/// macOS's ENOTSUP (45) has no `ErrorKind` of its own.
fn cannot_sync(e: &std::io::Error) -> bool {
    e.kind() == ErrorKind::Unsupported || (cfg!(target_os = "macos") && e.raw_os_error() == Some(45))
}

/// Delete what a crash left half-written under `raw/` and `photos/`: a part
/// may be plain text, and what it was made from is still there. Best-effort
/// (every unlock tries again). The caller holds the vault slot (no sweep runs)
/// and the database lock, and has not published the key, so no writer's part
/// is in use.
pub fn remove_parts(vault_path: &Path) {
    for subdir in ["raw", "photos"] {
        for (abs, _) in walk(vault_path, subdir).files.iter().filter(|(_, rel)| rel.ends_with(PART)) {
            let _ = fs::remove_file(abs);
        }
    }
}

/// Encrypt a file in-place: reads file, writes [12-byte nonce][ciphertext+tag],
/// renames to .enc extension. Returns new path relative to vault.
pub fn encrypt_file(key: &[u8; 32], path: &Path) -> Result<PathBuf, String> {
    let plaintext = fs::read(path)
        .map_err(|e| format!("Failed to read file for encryption: {}", e))?;

    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| format!("Failed to create cipher: {}", e))?;

    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);

    let ciphertext = cipher
        .encrypt(nonce, plaintext.as_ref())
        .map_err(|e| format!("Failed to encrypt file: {}", e))?;

    // Write: [12-byte nonce][ciphertext+GCM tag]
    let mut output = Vec::with_capacity(12 + ciphertext.len());
    output.extend_from_slice(&nonce_bytes);
    output.extend_from_slice(&ciphertext);

    let enc_path = PathBuf::from(format!("{}.enc", path.display()));
    replace_file(&enc_path, &output)
        .map_err(|e| format!("Failed to write encrypted file: {}", e))?;

    // Remove original
    fs::remove_file(path)
        .map_err(|e| format!("Failed to remove original file: {}", e))?;

    Ok(enc_path)
}

/// Decrypt a .enc file: reads [12-byte nonce][ciphertext], writes plaintext,
/// removes .enc file. Returns new path (without .enc).
pub fn decrypt_file(key: &[u8; 32], path: &Path) -> Result<PathBuf, String> {
    let data = fs::read(path)
        .map_err(|e| format!("Failed to read encrypted file: {}", e))?;

    let plaintext = decrypt_bytes(key, &data)?;

    // Remove .enc extension
    let path_str = path.to_string_lossy();
    let dec_path = match path_str.strip_suffix(".enc") {
        Some(stem) => PathBuf::from(stem),
        None => PathBuf::from(format!("{}.dec", path_str)),
    };

    replace_file(&dec_path, &plaintext)
        .map_err(|e| format!("Failed to write decrypted file: {}", e))?;

    fs::remove_file(path)
        .map_err(|e| format!("Failed to remove encrypted file: {}", e))?;

    Ok(dec_path)
}

/// Decrypt a file to memory (for GPX export without writing to disk)
pub fn decrypt_file_to_memory(key: &[u8; 32], path: &Path) -> Result<Vec<u8>, String> {
    let data = fs::read(path)
        .map_err(|e| format!("Failed to read encrypted file: {}", e))?;

    decrypt_bytes(key, &data)
}

/// The plaintext of an encrypted file's bytes: [12-byte nonce][ciphertext+tag].
fn decrypt_bytes(key: &[u8; 32], data: &[u8]) -> Result<Vec<u8>, String> {
    if data.len() < 12 {
        return Err("Encrypted file too short".to_string());
    }

    let (nonce_bytes, ciphertext) = data.split_at(12);
    let nonce = Nonce::from_slice(nonce_bytes);

    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| format!("Failed to create cipher: {}", e))?;

    cipher
        .decrypt(nonce, ciphertext)
        .map_err(|_| "Decryption failed — wrong password or corrupted file".to_string())
}

/// [`encrypt_file`] for a sweep. An `x.enc` already there that opens is
/// whole, while the `x` beside it may be what an interrupted decrypt of an
/// older version left cut short: keep the `.enc` and drop `x`. One that cannot
/// be read now may be whole too, so it is an error; only one that was read
/// and does not open is made again from `x`.
fn encrypt_or_keep(key: &[u8; 32], path: &Path) -> Result<(), String> {
    match fs::read(format!("{}.enc", path.display())) {
        Ok(data) if decrypt_bytes(key, &data).is_ok() => {
            fs::remove_file(path).map_err(|e| format!("Failed to remove original file: {}", e))
        }
        Err(e) if e.kind() != ErrorKind::NotFound => Err(format!("Failed to read encrypted file: {}", e)),
        _ => encrypt_file(key, path).map(|_| ()),
    }
}

/// What stands in the way of decrypting the whole vault (vault-relative): the
/// `.enc` files under `raw/` and `photos/` that do not open under `key` —
/// damaged, no permission, or not downloaded (older macOS leaves
/// `.x.enc.icloud` in place of `x.enc`) — and whatever the walk could not look
/// into. Reads every file, changes nothing, and walks as the sweeps do.
pub fn unreadable_files(key: &[u8; 32], vault_path: &Path) -> Vec<String> {
    let mut unreadable = Vec::new();
    for subdir in ["raw", "photos"] {
        let Walk { files, unseen, .. } = vault_files(vault_path, subdir);
        let mut found: Vec<String> = unseen.into_iter().map(|(rel, _)| rel).collect();
        for (abs, rel) in files {
            let damaged = || rel.ends_with(".enc") && decrypt_file_to_memory(key, &abs).is_err();
            if rel.ends_with(".enc.icloud") || damaged() {
                found.push(rel);
            }
        }
        found.sort();
        unreadable.extend(found);
    }
    unreadable
}

/// Encrypt every plaintext file under `raw/`. `on_file(old, new)` runs right
/// after each file is rewritten — the caller pairs the fs change with its DB
/// row update, so a mid-run failure leaves at most zero drift (everything done
/// so far is already consistent). A file that fails, or a folder that cannot
/// be looked into, does not keep the others in plaintext: everything else is
/// encrypted, then the first failure is the error. Only a failed row update
/// stops the sweep. Already-encrypted files are skipped, which also makes
/// reruns resume where a failed run stopped.
pub fn encrypt_all_raw_files(
    key: &[u8; 32],
    vault_path: &Path,
    on_file: &mut dyn FnMut(&str, &str) -> Result<(), String>,
) -> Result<usize, String> {
    encrypt_tree(key, vault_path, "raw", &|_| true, on_file)
}

/// Decrypt every `.enc` file under `raw/`; same per-file pairing contract as
/// [`encrypt_all_raw_files`].
pub fn decrypt_all_raw_files(
    key: &[u8; 32],
    vault_path: &Path,
    on_file: &mut dyn FnMut(&str, &str) -> Result<(), String>,
) -> Result<usize, String> {
    decrypt_tree(key, vault_path, "raw", on_file)
}

/// [`encrypt_all_raw_files`] for `photos/`. Links there are followed, and
/// what a link leads to may be the user's own files (a link to the home
/// folder): behind one, only the files `known` names — the vault's photos and
/// thumbnails, by their rows — are encrypted (#353).
pub fn encrypt_all_photos(
    key: &[u8; 32],
    vault_path: &Path,
    known: &dyn Fn(&str) -> bool,
    on_file: &mut dyn FnMut(&str, &str) -> Result<(), String>,
) -> Result<usize, String> {
    encrypt_tree(key, vault_path, "photos", known, on_file)
}

/// [`decrypt_all_raw_files`] for `photos/`.
pub fn decrypt_all_photos(
    key: &[u8; 32],
    vault_path: &Path,
    on_file: &mut dyn FnMut(&str, &str) -> Result<(), String>,
) -> Result<usize, String> {
    decrypt_tree(key, vault_path, "photos", on_file)
}

/// Encrypt the files under `subdir`; of those reached through a link, only
/// the ones `known` names.
fn encrypt_tree(
    key: &[u8; 32],
    vault_path: &Path,
    subdir: &str,
    known: &dyn Fn(&str) -> bool,
    on_file: &mut dyn FnMut(&str, &str) -> Result<(), String>,
) -> Result<usize, String> {
    let Walk { files, unseen, linked } = vault_files(vault_path, subdir);
    let mut failed = unseen.first().map(|(rel, e)| format!("{rel}: {e}"));
    let mut count = 0;
    for (abs, rel) in files {
        // `.x.icloud` stands for a file that is not downloaded: encrypting it
        // would save the placeholder and delete it.
        // Known by either name: a row already says `.enc` when a decrypt
        // stopped half-way and left the plain copy beside it.
        let known = || known(&rel) || known(&format!("{rel}.enc"));
        if rel.ends_with(".enc") || rel.ends_with(".icloud") || (linked.contains(&rel) && !known()) {
            continue;
        }
        if let Err(e) = encrypt_or_keep(key, &abs) {
            failed.get_or_insert(format!("{rel}: {e}"));
            continue;
        }
        on_file(&rel, &format!("{rel}.enc"))?;
        count += 1;
    }
    failed.map_or(Ok(count), Err)
}

fn decrypt_tree(
    key: &[u8; 32],
    vault_path: &Path,
    subdir: &str,
    on_file: &mut dyn FnMut(&str, &str) -> Result<(), String>,
) -> Result<usize, String> {
    // The key goes after this: decrypt nothing unless all of it was seen —
    // behind links too, whatever is there (INV-1).
    let Walk { files, unseen, .. } = vault_files(vault_path, subdir);
    if let Some((rel, e)) = unseen.first() {
        return Err(format!("{rel}: {e}"));
    }
    let mut count = 0;
    for (abs, rel) in files {
        if let Some(plain) = rel.strip_suffix(".enc") {
            decrypt_file(key, &abs).map_err(|e| format!("{rel}: {e}"))?;
            on_file(&rel, plain)?;
            count += 1;
        }
    }
    Ok(count)
}

/// Whether the vault's file scopes may still hold ciphertext: a `.enc` in
/// `raw/` or `photos/`, or anything there that could not be looked into.
/// While they may, the lock and its salt must stay (INV-1).
pub fn holds_ciphertext(vault_path: &Path) -> bool {
    ["raw", "photos"].iter().any(|subdir| {
        let walk = vault_files(vault_path, subdir);
        !walk.unseen.is_empty() || walk.files.iter().any(|(_, rel)| rel.ends_with(".enc"))
    })
}

/// What a walk of a vault subtree found.
#[derive(Default)]
struct Walk {
    /// Every file, as (absolute, vault-relative).
    files: Vec<(PathBuf, String)>,
    /// The files reached through a link (vault-relative): in a folder a link
    /// led to, or a link to a file itself. What is there may not be the
    /// vault's (#353).
    linked: std::collections::HashSet<String>,
    /// What could not be looked into (vault-relative), and why. There may be
    /// ciphertext behind it, so Disable refuses; encrypting goes on without it.
    unseen: Vec<(String, String)>,
}

/// The vault's files under `subdir` — a [`walk`] without the parts — in a
/// deterministic order. The one list every sweep and the check before Disable
/// go by: a file only some of them saw would outlive its key.
fn vault_files(vault_path: &Path, subdir: &str) -> Walk {
    let mut walk = walk(vault_path, subdir);
    walk.files.retain(|(_, rel)| !rel.ends_with(PART));
    walk.files.sort_by(|a, b| a.1.cmp(&b.1));
    walk
}

/// Walk a vault subtree, recursively; empty when there is no such folder.
///
/// Under `raw/` a link to a folder is not followed: what it leads to is not
/// the vault's, and encrypting it would replace the user's own files. Under
/// `photos/` links always were followed, so there may be ciphertext behind
/// one; they still are, and one that leads nowhere (a drive that is not
/// connected) is `unseen`.
///
/// A folder is entered once (#330): a link that leads back (`photos/loop` →
/// `photos/`) would go round until the system gave up, and two such links
/// multiply. The links are followed after the folders themselves, so a
/// folder reached both ways is listed by its own path — the one its photos'
/// rows name. The vault's own folder counts as entered from the start: a
/// link to it, or to a folder above it, must not lead a photos sweep to
/// `vault.lock`, whose salt is the only way into the vault.
fn walk(vault_path: &Path, subdir: &str) -> Walk {
    let root = fs::canonicalize(vault_path).unwrap_or_else(|_| vault_path.to_path_buf());
    let mut walker = Walker {
        vault_path,
        follow: subdir != "raw",
        walk: Walk::default(),
        entered: std::collections::HashSet::from([root.clone()]),
        links: std::collections::VecDeque::new(),
        root,
        // Where the walked trees really are: photos/ may be a link to
        // another drive.
        trees: ["raw", "photos"].iter().filter_map(|t| fs::canonicalize(vault_path.join(t)).ok()).collect(),
    };
    // The folder itself, a link to another drive or not, is the vault's own.
    walker.collect(&vault_path.join(subdir), false);
    while let Some(link) = walker.links.pop_front() {
        walker.collect(&link, true);
    }
    walker.walk
}

/// A [`walk`] under way.
struct Walker<'a> {
    vault_path: &'a Path,
    /// Whether links to folders are followed (`photos/`, not `raw/`).
    follow: bool,
    walk: Walk,
    /// The folders entered, as the system resolves them.
    entered: std::collections::HashSet<PathBuf>,
    /// Links to folders, for after the folders themselves.
    links: std::collections::VecDeque<PathBuf>,
    /// The vault's folder, as the system resolves it.
    root: PathBuf,
    /// raw/ and photos/, as the system resolves them.
    trees: Vec<PathBuf>,
}

impl Walker<'_> {
    fn rel_of(&self, p: &Path) -> String {
        p.strip_prefix(self.vault_path).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_default()
    }

    /// An entry's path. One that cannot be read is unseen, by its folder:
    /// there may be ciphertext there too.
    fn entry_path(&mut self, dir: &Path, entry: std::io::Result<fs::DirEntry>) -> Option<PathBuf> {
        match entry {
            Ok(e) => Some(e.path()),
            Err(e) => {
                self.walk.unseen.push((self.rel_of(dir), e.to_string()));
                None
            }
        }
    }

    /// Whether `link` is another name for something the sweeps reach by its
    /// own path, or must not touch (#353):
    /// - anything in raw/ or photos/, where they really are: a link to a file
    ///   there, encrypted by its own path, would be left dangling and stop
    ///   Disable;
    /// - a file elsewhere in the vault (`vault.lock`): no photo is there.
    ///
    /// A folder elsewhere in the vault is not: it is walked as behind a link,
    /// so an older version's ciphertext there is still decrypted (INV-1).
    /// Where a link leads is resolved without following it to the end, so
    /// one that dangles counts too.
    fn is_alias(&self, link: &Path) -> bool {
        let Ok(target) = fs::read_link(link) else { return false };
        let target = link.parent().map_or(target.clone(), |dir| dir.join(&target));
        let resolved = match (target.parent().map(fs::canonicalize), target.file_name()) {
            (Some(Ok(dir)), Some(name)) => dir.join(name),
            _ => fs::canonicalize(&target).unwrap_or(target),
        };
        self.trees.iter().any(|tree| resolved.starts_with(tree))
            || (resolved.starts_with(&self.root) && !fs::metadata(link).is_ok_and(|m| m.is_dir()))
    }

    /// Collect `dir`, which a link led to when `linked`.
    fn collect(&mut self, dir: &Path, linked: bool) {
        let is_link = |p: &Path| fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink());
        // Once each. A folder that does not resolve is let through: reading
        // it fails below, and says why.
        if !self.entered.insert(fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf())) {
            return;
        }
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(e) => {
                // No such folder is nothing to see; a link to a missing one is not.
                if e.kind() != ErrorKind::NotFound || is_link(dir) {
                    self.walk.unseen.push((self.rel_of(dir), e.to_string()));
                }
                return;
            }
        };
        // In order: which of two links to one folder names it is then the
        // same on every machine.
        let mut paths: Vec<PathBuf> = entries.filter_map(|entry| self.entry_path(dir, entry)).collect();
        paths.sort();
        for path in paths {
            if is_link(&path) && self.is_alias(&path) {
                continue;
            }
            let rel = self.rel_of(&path);
            match fs::metadata(&path) {
                Ok(m) if m.is_dir() => {
                    if !is_link(&path) {
                        self.collect(&path, linked);
                    } else if self.follow {
                        self.links.push_back(path);
                    }
                }
                // A `.enc` that cannot be looked at is listed: it will not open.
                found if found.as_ref().map_or(rel.ends_with(".enc"), |m| m.is_file()) => {
                    if linked || is_link(&path) {
                        self.walk.linked.insert(rel.clone());
                    }
                    self.walk.files.push((path, rel))
                }
                // Deleted since it was listed, or (raw/) a dangling link, which
                // would not be followed anyway: nothing to see.
                Err(e) if e.kind() != ErrorKind::NotFound || (self.follow && is_link(&path)) => {
                    self.walk.unseen.push((rel, e.to_string()));
                }
                _ => {}
            }
        }
    }
}

/// Self-healing for crash drift: for every DB path whose file is missing but
/// whose sibling under the other extension (`x` ↔ `x.enc`) exists, return the
/// (old, new) fix the caller should apply to the DB. Read-only on disk.
pub fn reconcile_paths(vault_path: &Path, db_paths: &[String]) -> Vec<(String, String)> {
    let mut fixes = Vec::new();
    for db_path in db_paths {
        if vault_path.join(db_path).exists() {
            continue;
        }
        let sibling = match db_path.strip_suffix(".enc") {
            Some(stem) => stem.to_string(),
            None => format!("{}.enc", db_path),
        };
        if vault_path.join(&sibling).exists() {
            fixes.push((db_path.clone(), sibling));
        }
    }
    fixes
}

pub fn read_vault_lock(vault_path: &Path) -> Result<Option<VaultLock>, String> {
    let lock_path = vault_path.join("vault.lock");
    if !lock_path.exists() {
        return Ok(None);
    }
    let data = fs::read_to_string(&lock_path)
        .map_err(|e| format!("Failed to read vault.lock: {}", e))?;
    let lock: VaultLock = serde_json::from_str(&data)
        .map_err(|e| format!("Failed to parse vault.lock: {}", e))?;
    Ok(Some(lock))
}

pub fn write_vault_lock(vault_path: &Path, lock: &VaultLock) -> Result<(), String> {
    let lock_path = vault_path.join("vault.lock");
    let data = serde_json::to_string_pretty(lock)
        .map_err(|e| format!("Failed to serialize vault.lock: {}", e))?;
    replace_file(&lock_path, data.as_bytes())
        .map_err(|e| format!("Failed to write vault.lock: {}", e))?;
    Ok(())
}

pub fn remove_vault_lock(vault_path: &Path) -> Result<(), String> {
    let lock_path = vault_path.join("vault.lock");
    if lock_path.exists() {
        fs::remove_file(&lock_path)
            .map_err(|e| format!("Failed to remove vault.lock: {}", e))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn seal_and_open_bind_the_associated_data() {
        let key = [3u8; 32];
        let blob = super::seal(&key, b"row-1", b"token").unwrap();
        assert_ne!(super::seal(&key, b"row-1", b"token").unwrap(), blob, "a fresh nonce every time");
        assert_eq!(super::open(&key, b"row-1", &blob).unwrap(), b"token");
        assert!(super::open(&key, b"row-2", &blob).is_err(), "another row");
        assert!(super::open(&[4u8; 32], b"row-1", &blob).is_err(), "another key");
        let mut bent = blob.clone();
        bent[15] ^= 1;
        assert!(super::open(&key, b"row-1", &bent).is_err(), "a changed byte");
        assert!(super::open(&key, b"row-1", &blob[..20]).unwrap_err().contains("too short"));
        assert_eq!(super::open(&key, b"", &super::seal(&key, b"", b"").unwrap()).unwrap(), b"");
    }

    use super::*;
    use crate::test_support::ScratchDir;
    use std::fs;

    #[test]
    fn derive_key_consistent() {
        let salt = [1u8; 32];
        let k1 = derive_key("password123", &salt);
        let k2 = derive_key("password123", &salt);
        assert_eq!(k1, k2);
    }

    #[test]
    fn derive_key_different_passwords() {
        let salt = [1u8; 32];
        let k1 = derive_key("password1", &salt);
        let k2 = derive_key("password2", &salt);
        assert_ne!(k1, k2);
    }

    #[test]
    fn derive_key_different_salts() {
        let salt1 = [1u8; 32];
        let salt2 = [2u8; 32];
        let k1 = derive_key("password", &salt1);
        let k2 = derive_key("password", &salt2);
        assert_ne!(k1, k2);
    }

    #[test]
    fn verifier_correct_password() {
        let salt = generate_salt();
        let key = derive_key("correct-password", &salt);
        let (verifier, nonce) = create_verifier(&key).unwrap();
        assert!(verify_password(&key, &verifier, &nonce));
    }

    #[test]
    fn verifier_wrong_password() {
        let salt = generate_salt();
        let key = derive_key("correct-password", &salt);
        let (verifier, nonce) = create_verifier(&key).unwrap();

        let wrong_key = derive_key("wrong-password", &salt);
        assert!(!verify_password(&wrong_key, &verifier, &nonce));
    }

    #[test]
    fn encrypt_decrypt_file_roundtrip() {
        let tmp = ScratchDir::new("crypto_roundtrip");

        let original = b"Hello, this is a test GPX file content!";
        let file_path = tmp.join("test.gpx");
        fs::write(&file_path, original).unwrap();

        let key = derive_key("test-password", &[42u8; 32]);

        // Encrypt
        let enc_path = encrypt_file(&key, &file_path).unwrap();
        assert!(enc_path.to_string_lossy().ends_with(".gpx.enc"));
        assert!(!file_path.exists()); // original removed
        assert!(enc_path.exists());

        // Encrypted content should differ from original
        let enc_data = fs::read(&enc_path).unwrap();
        assert_ne!(&enc_data[12..], original); // skip nonce

        // Decrypt
        let dec_path = decrypt_file(&key, &enc_path).unwrap();
        assert!(dec_path.to_string_lossy().ends_with(".gpx"));
        assert!(!enc_path.exists()); // enc file removed

        let restored = fs::read(&dec_path).unwrap();
        assert_eq!(restored, original);
    }

    #[test]
    fn decrypt_file_to_memory_works() {
        let tmp = ScratchDir::new("crypto_memory");

        let original = b"GPX file data for memory test";
        let file_path = tmp.join("mem_test.gpx");
        fs::write(&file_path, original).unwrap();

        let key = derive_key("mem-test-pw", &[99u8; 32]);
        let enc_path = encrypt_file(&key, &file_path).unwrap();

        let result = decrypt_file_to_memory(&key, &enc_path).unwrap();
        assert_eq!(result, original);

        // File still exists (not removed)
        assert!(enc_path.exists());
    }

    #[test]
    fn encrypt_all_skips_already_encrypted() {
        let tmp = ScratchDir::new("crypto_bulk");
        let raw_dir = tmp.join("raw");
        fs::create_dir_all(&raw_dir).unwrap();

        // Create test files
        fs::write(raw_dir.join("file1.gpx"), b"gpx1").unwrap();
        fs::write(raw_dir.join("file2.fit"), b"fit2").unwrap();
        fs::write(raw_dir.join("file3.gpx.enc"), b"already encrypted").unwrap();

        let key = derive_key("bulk-test", &[7u8; 32]);
        let mut changes: Vec<(String, String)> = Vec::new();
        let count = encrypt_all_raw_files(&key, &tmp, &mut |old, new| {
            changes.push((old.to_string(), new.to_string()));
            Ok(())
        })
        .unwrap();

        assert_eq!(count, 2);
        assert_eq!(changes.len(), 2);
        // Deterministic (sorted) order.
        assert_eq!(changes[0].0, "raw/file1.gpx");
        assert_eq!(changes[1].0, "raw/file2.fit");
        // .enc file should be skipped
        assert!(raw_dir.join("file3.gpx.enc").exists());
        // original files should be encrypted
        assert!(raw_dir.join("file1.gpx.enc").exists());
        assert!(raw_dir.join("file2.fit.enc").exists());
        assert!(!raw_dir.join("file1.gpx").exists());
        assert!(!raw_dir.join("file2.fit").exists());
    }

    /// GCM is authenticated encryption: flipping any ciphertext byte must fail
    /// decryption outright, never yield garbage plaintext.
    #[test]
    fn tampered_ciphertext_fails() {
        let tmp = ScratchDir::new("crypto_tamper");

        let file_path = tmp.join("t.gpx");
        fs::write(&file_path, b"top secret track").unwrap();
        let key = derive_key("pw", &[3u8; 32]);
        let enc_path = encrypt_file(&key, &file_path).unwrap();

        // Flip one bit in the last ciphertext byte (inside the GCM tag zone).
        let mut data = fs::read(&enc_path).unwrap();
        let last = data.len() - 1;
        data[last] ^= 0x01;
        fs::write(&enc_path, &data).unwrap();

        assert!(decrypt_file(&key, &enc_path).is_err());
        assert!(decrypt_file_to_memory(&key, &enc_path).is_err());
        // Failure must be non-destructive: .enc stays, no plaintext appears.
        assert!(enc_path.exists());
        assert!(!file_path.exists());
    }

    #[test]
    fn tampered_nonce_fails() {
        let tmp = ScratchDir::new("crypto_tamper_nonce");

        let file_path = tmp.join("t.gpx");
        fs::write(&file_path, b"top secret track").unwrap();
        let key = derive_key("pw", &[4u8; 32]);
        let enc_path = encrypt_file(&key, &file_path).unwrap();

        let mut data = fs::read(&enc_path).unwrap();
        data[0] ^= 0x01; // first nonce byte
        fs::write(&enc_path, &data).unwrap();

        assert!(decrypt_file(&key, &enc_path).is_err());
        assert!(decrypt_file_to_memory(&key, &enc_path).is_err());
    }

    #[test]
    fn wrong_key_fails() {
        let tmp = ScratchDir::new("crypto_wrong_key");

        let file_path = tmp.join("t.gpx");
        fs::write(&file_path, b"secret").unwrap();
        let key_a = derive_key("password-a", &[5u8; 32]);
        let key_b = derive_key("password-b", &[5u8; 32]);
        let enc_path = encrypt_file(&key_a, &file_path).unwrap();

        assert!(decrypt_file(&key_b, &enc_path).is_err());
        assert!(decrypt_file_to_memory(&key_b, &enc_path).is_err());
        assert!(enc_path.exists());
        assert!(!file_path.exists());
        // The right key still works after the failed attempts.
        assert_eq!(decrypt_file_to_memory(&key_a, &enc_path).unwrap(), b"secret");
    }

    #[test]
    fn truncated_file_fails() {
        let tmp = ScratchDir::new("crypto_truncated");

        let enc_path = tmp.join("short.gpx.enc");
        fs::write(&enc_path, b"12345").unwrap(); // shorter than a nonce

        let key = derive_key("pw", &[6u8; 32]);
        assert!(decrypt_file(&key, &enc_path).unwrap_err().contains("too short"));
        assert!(decrypt_file_to_memory(&key, &enc_path)
            .unwrap_err()
            .contains("too short"));
    }

    /// What may still be ciphertext keeps the salt (#351): a `.enc` in raw/
    /// or photos/, or something there that cannot be looked into.
    #[cfg(unix)]
    #[test]
    fn holds_ciphertext_while_a_file_may_be_one() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let tmp = ScratchDir::new("crypto_holds");
        assert!(!holds_ciphertext(&tmp), "no folders");
        fs::create_dir_all(tmp.join("raw")).unwrap();
        fs::create_dir_all(tmp.join("photos/act")).unwrap();
        fs::write(tmp.join("raw/a.fit"), b"plain").unwrap();
        fs::write(tmp.join("photos/act/p.jpg"), b"plain").unwrap();
        assert!(!holds_ciphertext(&tmp));
        fs::write(tmp.join("photos/act/q.jpg.enc"), b"cipher").unwrap();
        assert!(holds_ciphertext(&tmp));
        fs::remove_file(tmp.join("photos/act/q.jpg.enc")).unwrap();
        fs::write(tmp.join("raw/b.fit.enc"), b"cipher").unwrap();
        assert!(holds_ciphertext(&tmp));
        fs::remove_file(tmp.join("raw/b.fit.enc")).unwrap();
        // A drive that is not there may hold some.
        symlink(Path::new("/nonexistent-syzify-drive/gone"), tmp.join("photos/drive")).unwrap();
        assert!(holds_ciphertext(&tmp));
        fs::remove_file(tmp.join("photos/drive")).unwrap();
        fs::create_dir(tmp.join("raw/closed")).unwrap();
        fs::set_permissions(tmp.join("raw/closed"), fs::Permissions::from_mode(0o000)).unwrap();
        let closed = holds_ciphertext(&tmp);
        fs::set_permissions(tmp.join("raw/closed"), fs::Permissions::from_mode(0o755)).unwrap();
        assert!(closed);
    }

    /// The scopes a Disable keeps beside the lock (#329): an older lock reads
    /// as none, and the field is written only while one is under way.
    #[test]
    fn vault_lock_disabling_is_written_only_when_set() {
        let tmp = ScratchDir::new("lock_disabling");
        // A lock from before #329 reads as no Disable under way.
        let older = r#"{"salt":"00","verifier":"00","nonce":"00","created_at":"x","scopes":{"activities":true,"database":false,"photos":true}}"#;
        fs::write(tmp.join("vault.lock"), older).unwrap();
        let mut lock = read_vault_lock(&tmp).unwrap().unwrap();
        assert_eq!(lock.disabling, None);
        write_vault_lock(&tmp, &lock).unwrap();
        assert!(!fs::read_to_string(tmp.join("vault.lock")).unwrap().contains("disabling"));

        lock.disabling = Some(lock.scopes);
        write_vault_lock(&tmp, &lock).unwrap();
        let back = read_vault_lock(&tmp).unwrap().unwrap();
        assert_eq!(back.disabling, Some(EncryptionScopes { activities: true, database: false, photos: true }));
    }

    /// A vault.lock written before scopes existed (no `scopes` field) must
    /// still load, defaulting to activities-only — no silent data exposure.
    #[test]
    fn vault_lock_without_scopes_defaults_to_activities() {
        let tmp = ScratchDir::new("crypto_legacy_lock");

        let legacy = r#"{"salt":"aa","verifier":"bb","nonce":"cc","created_at":"2025-01-01T00:00:00Z"}"#;
        fs::write(tmp.join("vault.lock"), legacy).unwrap();

        let loaded = read_vault_lock(&tmp).unwrap().unwrap();
        assert_eq!(loaded.scopes, EncryptionScopes::activities_only());
        assert!(loaded.scopes.activities);
        assert!(!loaded.scopes.database);
        assert!(!loaded.scopes.photos);
    }

    /// Mid-run failure during bulk encryption: files processed before the
    /// failure are fully paired with their callback (≙ DB update); the failing
    /// file and everything after stay untouched plaintext.
    #[test]
    #[cfg(unix)]
    fn bulk_encrypt_partial_failure_is_consistent() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = ScratchDir::new("crypto_partial_enc");
        let raw_dir = tmp.join("raw");
        fs::create_dir_all(&raw_dir).unwrap();

        fs::write(raw_dir.join("a.gpx"), b"first").unwrap();
        fs::write(raw_dir.join("b.gpx"), b"second").unwrap();
        // Sorted order guarantees `a` is processed first; an unreadable `b`
        // then fails the run.
        fs::set_permissions(raw_dir.join("b.gpx"), fs::Permissions::from_mode(0o000)).unwrap();

        let key = derive_key("partial", &[8u8; 32]);
        let mut changes: Vec<(String, String)> = Vec::new();
        let result = encrypt_all_raw_files(&key, &tmp, &mut |old, new| {
            changes.push((old.to_string(), new.to_string()));
            Ok(())
        });

        assert!(result.is_err());
        // `a` is encrypted AND reported; `b` is untouched and unreported.
        assert_eq!(changes, vec![("raw/a.gpx".into(), "raw/a.gpx.enc".into())]);
        assert!(raw_dir.join("a.gpx.enc").exists());
        assert!(!raw_dir.join("a.gpx").exists());
        assert!(raw_dir.join("b.gpx").exists());

        // Recovery: fix the file and rerun — resumes with the remaining one.
        fs::set_permissions(raw_dir.join("b.gpx"), fs::Permissions::from_mode(0o644)).unwrap();
        changes.clear();
        let count = encrypt_all_raw_files(&key, &tmp, &mut |old, new| {
            changes.push((old.to_string(), new.to_string()));
            Ok(())
        })
        .unwrap();
        assert_eq!(count, 1);
        assert_eq!(changes, vec![("raw/b.gpx".into(), "raw/b.gpx.enc".into())]);
    }

    /// Mid-run failure during bulk decryption (one corrupted .enc): the valid
    /// file before it is decrypted + reported, the corrupt one is left as-is.
    #[test]
    fn bulk_decrypt_partial_failure_is_consistent() {
        let tmp = ScratchDir::new("crypto_partial_dec");
        let raw_dir = tmp.join("raw");
        fs::create_dir_all(&raw_dir).unwrap();

        let key = derive_key("partial-dec", &[9u8; 32]);
        fs::write(raw_dir.join("a.gpx"), b"first").unwrap();
        encrypt_file(&key, &raw_dir.join("a.gpx")).unwrap();
        fs::write(raw_dir.join("b.gpx.enc"), b"12345").unwrap(); // corrupt: too short

        let mut changes: Vec<(String, String)> = Vec::new();
        let result = decrypt_all_raw_files(&key, &tmp, &mut |old, new| {
            changes.push((old.to_string(), new.to_string()));
            Ok(())
        });

        assert!(result.is_err());
        assert_eq!(changes, vec![("raw/a.gpx.enc".into(), "raw/a.gpx".into())]);
        assert_eq!(fs::read(raw_dir.join("a.gpx")).unwrap(), b"first");
        assert!(raw_dir.join("b.gpx.enc").exists());
    }

    /// A write that fails leaves the file it would have replaced, and nothing
    /// half-written beside it.
    #[test]
    fn a_failed_write_leaves_no_part() {
        let tmp = ScratchDir::new("crypto_replace");
        let target = tmp.join("x");
        fs::create_dir(&target).unwrap(); // a file cannot take a directory's name
        assert!(replace_file(&target, b"new").is_err());
        assert!(target.is_dir());
        assert!(!tmp.join("x.syzify-part").exists());
    }

    /// The bytes never go to the real name first: with the part's name taken,
    /// the write fails and the old file is whole.
    #[test]
    fn a_failed_write_keeps_the_old_file() {
        let tmp = ScratchDir::new("crypto_replace_old");
        fs::write(tmp.join("x"), b"old").unwrap();
        fs::create_dir(tmp.join("x.syzify-part")).unwrap();
        assert!(replace_file(&tmp.join("x"), b"new").is_err());
        assert_eq!(fs::read(tmp.join("x")).unwrap(), b"old");
    }

    /// A whole `.enc` that cannot be read for a moment is not a damaged one:
    /// the cut-short plaintext beside it must not replace it.
    #[cfg(unix)]
    #[test]
    fn a_sweep_leaves_a_pair_it_cannot_read() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = ScratchDir::new("crypto_pair_unreadable");
        let key = [7u8; 32];
        fs::create_dir_all(tmp.join("photos/act")).unwrap();
        let plain = tmp.join("photos/act/p.jpg");
        let enc = tmp.join("photos/act/p.jpg.enc");
        fs::write(&plain, b"whole photo").unwrap();
        encrypt_file(&key, &plain).unwrap();
        fs::write(&plain, b"whole").unwrap();
        fs::set_permissions(&enc, fs::Permissions::from_mode(0o000)).unwrap();

        let err = encrypt_all_photos(&key, &tmp, &|_| true, &mut |_, _| Ok(())).unwrap_err();
        fs::set_permissions(&enc, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(err.starts_with("photos/act/p.jpg: "), "{err}");
        assert_eq!(fs::read(&plain).unwrap(), b"whole");
        assert_eq!(decrypt_file_to_memory(&key, &enc).unwrap(), b"whole photo");

        // Readable again, the whole one stays and the cut one goes.
        encrypt_all_photos(&key, &tmp, &|_| true, &mut |_, _| Ok(())).unwrap();
        assert!(!plain.exists());
        assert_eq!(decrypt_file_to_memory(&key, &enc).unwrap(), b"whole photo");
    }

    /// Parts and iCloud placeholders are not the vault's files: no sweep
    /// touches them. The placeholder of an encrypted file does stop Disable.
    #[test]
    fn sweeps_leave_parts_and_placeholders() {
        let tmp = ScratchDir::new("crypto_not_files");
        let key = [7u8; 32];
        let names = ["x.enc.syzify-part", "x.syzify-part", ".a.fit.icloud", ".b.fit.enc.icloud"];
        for dir in ["raw", "photos"] {
            fs::create_dir_all(tmp.join(dir)).unwrap();
            for name in names {
                fs::write(tmp.join(dir).join(name), b"stub").unwrap();
            }
        }
        let mut none = |_: &str, _: &str| Ok(());
        assert_eq!(encrypt_all_raw_files(&key, &tmp, &mut none).unwrap(), 0);
        assert_eq!(encrypt_all_photos(&key, &tmp, &|_| true, &mut none).unwrap(), 0);
        for dir in ["raw", "photos"] {
            for name in names {
                assert_eq!(fs::read(tmp.join(dir).join(name)).unwrap(), b"stub", "{dir}/{name}");
            }
        }
        assert_eq!(
            unreadable_files(&key, &tmp),
            ["raw/.b.fit.enc.icloud", "photos/.b.fit.enc.icloud"]
        );
    }

    /// The decrypt sweeps name the file that stopped them.
    #[test]
    fn a_decrypt_sweep_names_the_bad_file() {
        let tmp = ScratchDir::new("crypto_named");
        fs::create_dir_all(tmp.join("photos/act")).unwrap();
        fs::write(tmp.join("photos/act/p.jpg.enc"), b"short").unwrap();
        let err = decrypt_all_photos(&[7u8; 32], &tmp, &mut |_, _| Ok(())).unwrap_err();
        assert!(err.starts_with("photos/act/p.jpg.enc: "), "{err}");
    }

    /// What the walk cannot look into is named, a dangling `.enc` is a file
    /// that does not open, and under raw/ another dangling link is nothing.
    #[cfg(unix)]
    #[test]
    fn the_walk_does_not_skip_what_it_cannot_see() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let tmp = ScratchDir::new("crypto_walk");
        let key = [7u8; 32];
        let raw_dir = tmp.join("raw");
        assert!(unreadable_files(&key, &tmp).is_empty(), "no folders yet");
        fs::create_dir_all(&raw_dir).unwrap();
        symlink(Path::new("/nonexistent-syzify-drive/gone"), raw_dir.join("a.fit.enc")).unwrap();
        symlink(Path::new("/nonexistent-syzify-drive/gone"), raw_dir.join("b.fit")).unwrap();
        assert_eq!(unreadable_files(&key, &tmp), ["raw/a.fit.enc"]);
        assert_eq!(encrypt_all_raw_files(&key, &tmp, &mut |_, _| Ok(())).unwrap(), 0);

        fs::create_dir(raw_dir.join("sub")).unwrap();
        let seen_with = |mode: u32| {
            fs::set_permissions(&raw_dir, fs::Permissions::from_mode(mode)).unwrap();
            let seen = unreadable_files(&key, &tmp);
            fs::set_permissions(&raw_dir, fs::Permissions::from_mode(0o755)).unwrap();
            seen
        };
        assert_eq!(seen_with(0o000), ["raw"], "not listed at all");
        assert_eq!(seen_with(0o400), ["raw/a.fit.enc", "raw/b.fit", "raw/sub"], "listed, not looked at");
    }

    /// A link from raw/ to a folder leads out of the vault: the user's own
    /// files there are left alone, and so is a link back into raw/.
    #[cfg(unix)]
    #[test]
    fn sweeps_do_not_follow_folder_links_out_of_raw() {
        use std::os::unix::fs::symlink;
        let tmp = ScratchDir::new("crypto_link_raw");
        let key = [7u8; 32];
        let (vault, outside) = (tmp.join("vault"), tmp.join("outside"));
        fs::create_dir_all(vault.join("raw")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("thesis.doc"), b"mine").unwrap();
        fs::write(outside.join("other.enc"), b"not ours").unwrap();
        fs::write(vault.join("raw/a.fit"), b"workout").unwrap();
        symlink(&outside, vault.join("raw/old")).unwrap();
        symlink(vault.join("raw"), vault.join("raw/loop")).unwrap();

        let mut none = |_: &str, _: &str| Ok(());
        assert_eq!(encrypt_all_raw_files(&key, &vault, &mut none).unwrap(), 1);
        assert!(vault.join("raw/a.fit.enc").exists());
        assert!(unreadable_files(&key, &vault).is_empty());
        assert_eq!(decrypt_all_raw_files(&key, &vault, &mut none).unwrap(), 1);
        assert_eq!(fs::read(outside.join("thesis.doc")).unwrap(), b"mine");
        assert_eq!(fs::read(outside.join("other.enc")).unwrap(), b"not ours");
    }

    /// Links in photos/ always were followed: what is behind one is encrypted
    /// and decrypted, and while it leads nowhere Disable is told of it — the
    /// ciphertext on that drive would outlive its key.
    #[cfg(unix)]
    #[test]
    fn a_photos_link_is_followed_and_missed_when_it_dangles() {
        use std::os::unix::fs::symlink;
        let key = [7u8; 32];
        for link in ["photos/act", "photos"] {
            let tmp = ScratchDir::new("crypto_link_photos");
            let (vault, drive, away) = (tmp.join("vault"), tmp.join("drive"), tmp.join("away"));
            fs::create_dir_all(vault.join(link).parent().unwrap()).unwrap();
            fs::create_dir_all(&drive).unwrap();
            fs::write(drive.join("p.jpg"), b"pixels").unwrap();
            symlink(&drive, vault.join(link)).unwrap();
            let mut none = |_: &str, _: &str| Ok(());
            assert_eq!(encrypt_all_photos(&key, &vault, &|_| true, &mut none).unwrap(), 1, "{link}");
            assert!(drive.join("p.jpg.enc").exists(), "{link}");

            fs::rename(&drive, &away).unwrap();
            assert_eq!(unreadable_files(&key, &vault), [link]);
            let err = decrypt_all_photos(&key, &vault, &mut none).unwrap_err();
            assert!(err.starts_with(&format!("{link}: ")), "{err}");

            fs::rename(&away, &drive).unwrap();
            assert_eq!(decrypt_all_photos(&key, &vault, &mut none).unwrap(), 1, "{link}");
            assert_eq!(fs::read(drive.join("p.jpg")).unwrap(), b"pixels", "{link}");
        }
    }

    /// A link in photos/ that leads back does not send the walk round (#330):
    /// with one loop or two, each photo is seen once, nothing is unseen, and
    /// a folder reached both ways is listed by its own path.
    #[cfg(unix)]
    #[test]
    fn a_photos_link_loop_is_walked_once() {
        use std::os::unix::fs::symlink;
        let key = [7u8; 32];
        let tmp = ScratchDir::new("crypto_link_loop");
        let vault = tmp.join("vault");
        for dir in ["photos/x/t", "photos/y/t"] {
            fs::create_dir_all(vault.join(dir)).unwrap();
        }
        fs::write(vault.join("photos/x/t/p.jpg"), b"pixels").unwrap();
        fs::write(vault.join("photos/y/t/q.jpg"), b"pixels").unwrap();
        symlink(vault.join("photos"), vault.join("photos/loop")).unwrap();
        symlink(vault.join("photos"), vault.join("photos/x/back")).unwrap();
        // Crossed: whichever of x and y is walked first, its link leads into
        // the other before that one's own folder — unless links wait.
        symlink(vault.join("photos/y/t"), vault.join("photos/x/l")).unwrap();
        symlink(vault.join("photos/x/t"), vault.join("photos/y/l")).unwrap();

        let started = std::time::Instant::now();
        let rels: Vec<String> = vault_files(&vault, "photos").files.into_iter().map(|(_, rel)| rel).collect();
        assert_eq!(rels, ["photos/x/t/p.jpg", "photos/y/t/q.jpg"]);
        assert!(unreadable_files(&key, &vault).is_empty());
        let mut none = |_: &str, _: &str| Ok(());
        assert_eq!(encrypt_all_photos(&key, &vault, &|_| true, &mut none).unwrap(), 2);
        assert_eq!(decrypt_all_photos(&key, &vault, &mut none).unwrap(), 2);
        assert_eq!(fs::read(vault.join("photos/y/t/q.jpg")).unwrap(), b"pixels");
        assert!(started.elapsed() < std::time::Duration::from_secs(2), "{:?}", started.elapsed());
    }

    /// An entry the system cannot read is unseen, by its folder.
    #[test]
    fn an_entry_that_cannot_be_read_is_unseen() {
        let vault = Path::new("/v");
        let mut walker = Walker {
            vault_path: vault,
            follow: true,
            walk: Walk::default(),
            entered: std::collections::HashSet::new(),
            links: std::collections::VecDeque::new(),
            root: vault.to_path_buf(),
            trees: Vec::new(),
        };
        let entry = Err(std::io::Error::other("bad sector"));
        assert_eq!(walker.entry_path(&vault.join("photos/a"), entry), None);
        assert_eq!(walker.walk.unseen, [("photos/a".to_string(), "bad sector".to_string())]);
    }

    /// A link from photos/ to the vault, or to a folder above it, does not
    /// lead a photos sweep to vault.lock: encrypted, its salt would be lost,
    /// and the vault with it.
    #[cfg(unix)]
    #[test]
    fn a_photos_link_to_the_vault_leaves_the_lock_alone() {
        use std::os::unix::fs::symlink;
        let key = [7u8; 32];
        let tmp = ScratchDir::new("crypto_link_vault");
        let vault = tmp.join("vault");
        fs::create_dir_all(vault.join("photos/act")).unwrap();
        fs::write(vault.join("photos/act/p.jpg"), b"pixels").unwrap();
        fs::write(vault.join("vault.lock"), b"{}").unwrap();
        symlink(&vault, vault.join("photos/up")).unwrap();
        symlink(&tmp, vault.join("photos/above")).unwrap();

        let rels: Vec<String> = vault_files(&vault, "photos").files.into_iter().map(|(_, rel)| rel).collect();
        assert_eq!(rels, ["photos/act/p.jpg"]);
        let mut none = |_: &str, _: &str| Ok(());
        assert_eq!(encrypt_all_photos(&key, &vault, &|_| true, &mut none).unwrap(), 1);
        assert_eq!(fs::read(vault.join("vault.lock")).unwrap(), b"{}");
    }

    /// Behind a link out of the vault, only the vault's own photos are
    /// encrypted (#353): the user's files there, and a link to a file, are
    /// left as they are. Decrypting still takes every `.enc`, wherever.
    #[cfg(unix)]
    #[test]
    fn a_photos_link_out_of_the_vault_encrypts_only_the_vaults_photos() {
        use std::os::unix::fs::symlink;
        let key = [7u8; 32];
        let tmp = ScratchDir::new("crypto_link_out");
        let (vault, home, elsewhere) = (tmp.join("vault"), tmp.join("home"), tmp.join("elsewhere"));
        for dir in [vault.join("photos/act"), home.clone(), elsewhere.clone()] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(vault.join("photos/act/p.jpg"), b"own").unwrap();
        fs::write(home.join("q.jpg"), b"vault photo on the drive").unwrap();
        fs::create_dir_all(home.join("Documents")).unwrap();
        fs::write(home.join("Documents/thesis.doc"), b"mine").unwrap();
        fs::write(elsewhere.join("f.jpg"), b"linked file").unwrap();
        symlink(&home, vault.join("photos/home")).unwrap();
        symlink(elsewhere.join("f.jpg"), vault.join("photos/act/f.jpg")).unwrap();

        let known = |rel: &str| rel == "photos/home/q.jpg";
        let mut none = |_: &str, _: &str| Ok(());
        assert_eq!(encrypt_all_photos(&key, &vault, &known, &mut none).unwrap(), 2);
        assert!(vault.join("photos/act/p.jpg.enc").exists(), "its own tree, as before");
        assert!(home.join("q.jpg.enc").exists(), "a photo its rows name");
        assert_eq!(fs::read(home.join("Documents/thesis.doc")).unwrap(), b"mine", "below the link too");
        assert!(fs::symlink_metadata(vault.join("photos/act/f.jpg")).unwrap().file_type().is_symlink());
        assert_eq!(fs::read(elsewhere.join("f.jpg")).unwrap(), b"linked file");
        assert!(unreadable_files(&key, &vault).is_empty(), "nothing dangles");

        assert_eq!(decrypt_all_photos(&key, &vault, &mut none).unwrap(), 2);
        assert_eq!(fs::read(home.join("q.jpg")).unwrap(), b"vault photo on the drive");
        assert_eq!(fs::read(home.join("Documents/thesis.doc")).unwrap(), b"mine");

        // A decrypt that stopped half-way: the row already says `.enc`, the
        // plain copy is beside it. Known by that name, the copy goes.
        encrypt_file(&key, &home.join("q.jpg")).unwrap();
        fs::write(home.join("q.jpg"), b"vault photo on the drive").unwrap();
        let known = |rel: &str| rel == "photos/home/q.jpg.enc";
        encrypt_all_photos(&key, &vault, &known, &mut none).unwrap();
        assert!(!home.join("q.jpg").exists() && home.join("q.jpg.enc").exists());
    }

    /// A folder elsewhere in the vault, reached by a link from photos/, is
    /// walked as behind a link: an older version's ciphertext there is still
    /// decrypted, nothing else of it is encrypted. A link to a file elsewhere
    /// in the vault — vault.lock — is not listed at all.
    #[cfg(unix)]
    #[test]
    fn a_link_to_elsewhere_in_the_vault() {
        use std::os::unix::fs::symlink;
        let key = [7u8; 32];
        let tmp = ScratchDir::new("crypto_link_elsewhere");
        let vault = tmp.join("vault");
        fs::create_dir_all(vault.join("photos")).unwrap();
        fs::create_dir_all(vault.join("extra/act")).unwrap();
        fs::write(vault.join("extra/act/p.jpg"), b"pixels").unwrap();
        encrypt_file(&key, &vault.join("extra/act/p.jpg")).unwrap();
        fs::write(vault.join("extra/act/notes.txt"), b"mine").unwrap();
        fs::write(vault.join("vault.lock"), b"{}").unwrap();
        symlink(vault.join("extra/act"), vault.join("photos/act")).unwrap();
        symlink(vault.join("vault.lock"), vault.join("photos/lock")).unwrap();

        assert!(unreadable_files(&key, &vault).is_empty());
        let mut none = |_: &str, _: &str| Ok(());
        assert_eq!(encrypt_all_photos(&key, &vault, &|_| true, &mut none).unwrap(), 1, "notes.txt, as told");
        assert_eq!(fs::read(vault.join("vault.lock")).unwrap(), b"{}");
        assert_eq!(decrypt_all_photos(&key, &vault, &mut none).unwrap(), 2);
        assert_eq!(fs::read(vault.join("extra/act/p.jpg")).unwrap(), b"pixels", "the old ciphertext");
        assert!(!holds_ciphertext(&vault));
    }

    /// photos/ moved whole to a drive: a link there to a photo beside it is
    /// another name for it too.
    #[cfg(unix)]
    #[test]
    fn a_link_to_a_photo_in_photos_moved_to_a_drive_is_left_out() {
        use std::os::unix::fs::symlink;
        let key = [7u8; 32];
        let tmp = ScratchDir::new("crypto_link_drive_alias");
        let (vault, drive) = (tmp.join("vault"), tmp.join("drive"));
        fs::create_dir_all(drive.join("act")).unwrap();
        fs::create_dir_all(&vault).unwrap();
        fs::write(drive.join("act/p.jpg"), b"pixels").unwrap();
        symlink("p.jpg", drive.join("act/z.jpg")).unwrap();
        symlink(&drive, vault.join("photos")).unwrap();
        let mut none = |_: &str, _: &str| Ok(());
        assert_eq!(encrypt_all_photos(&key, &vault, &|_| true, &mut none).unwrap(), 1);
        assert!(unreadable_files(&key, &vault).is_empty());
    }

    /// A link to a file inside the vault is another name for it: not listed,
    /// so encrypting the file by its own path leaves nothing dangling and
    /// Disable goes through — whichever name sorts first, the link dangling
    /// or not.
    #[cfg(unix)]
    #[test]
    fn a_link_to_a_file_in_the_vault_is_left_out() {
        use std::os::unix::fs::symlink;
        let key = [7u8; 32];
        for (link, target) in [("photos/act/a.jpg", "photos/act/p.jpg"), ("photos/act/z.jpg", "photos/act/p.jpg")] {
            let tmp = ScratchDir::new("crypto_link_inside");
            let vault = tmp.join("vault");
            fs::create_dir_all(vault.join("photos/act")).unwrap();
            fs::write(vault.join(target), b"pixels").unwrap();
            symlink("p.jpg", vault.join(link)).unwrap();
            let mut none = |_: &str, _: &str| Ok(());
            assert_eq!(encrypt_all_photos(&key, &vault, &|_| true, &mut none).unwrap(), 1, "{link}");
            assert!(vault.join("photos/act/p.jpg.enc").exists());
            assert!(unreadable_files(&key, &vault).is_empty(), "{link} dangles, but is not the vault's");
            assert_eq!(decrypt_all_photos(&key, &vault, &mut none).unwrap(), 1, "{link}");
            assert_eq!(fs::read(vault.join(link)).unwrap(), b"pixels", "{link} leads to it again");
        }
    }

    /// photos/ itself as a link to another drive is the vault's own folder:
    /// everything in it is encrypted, named in the rows or not.
    #[cfg(unix)]
    #[test]
    fn photos_moved_to_a_drive_whole_is_the_vaults_own() {
        use std::os::unix::fs::symlink;
        let key = [7u8; 32];
        let tmp = ScratchDir::new("crypto_link_root");
        let (vault, drive) = (tmp.join("vault"), tmp.join("drive"));
        fs::create_dir_all(drive.join("act")).unwrap();
        fs::create_dir_all(&vault).unwrap();
        fs::write(drive.join("act/p.jpg"), b"pixels").unwrap();
        symlink(&drive, vault.join("photos")).unwrap();
        let mut none = |_: &str, _: &str| Ok(());
        assert_eq!(encrypt_all_photos(&key, &vault, &|_| false, &mut none).unwrap(), 1);
        assert!(drive.join("act/p.jpg.enc").exists());
    }

    /// A folder outside the vault reached by several links is named by the
    /// first of them in order, on every machine.
    #[cfg(unix)]
    #[test]
    fn a_folder_behind_several_links_is_named_by_the_first() {
        use std::os::unix::fs::symlink;
        let tmp = ScratchDir::new("crypto_link_order");
        let (vault, drive) = (tmp.join("vault"), tmp.join("drive"));
        fs::create_dir_all(vault.join("photos")).unwrap();
        fs::create_dir_all(&drive).unwrap();
        fs::write(drive.join("p.jpg"), b"pixels").unwrap();
        for link in ["zz", "aa", "mm"] {
            symlink(&drive, vault.join("photos").join(link)).unwrap();
        }
        let rels: Vec<String> = vault_files(&vault, "photos").files.into_iter().map(|(_, rel)| rel).collect();
        assert_eq!(rels, ["photos/aa/p.jpg"]);
    }

    /// A link to itself is told of by its own name, not by a path of
    /// repeated folders.
    #[cfg(unix)]
    #[test]
    fn a_link_to_itself_is_told_of_by_its_name() {
        use std::os::unix::fs::symlink;
        let tmp = ScratchDir::new("crypto_link_self");
        let vault = tmp.join("vault");
        fs::create_dir_all(vault.join("photos")).unwrap();
        // A link to itself leads into the vault, to nothing: no ciphertext
        // can be there, so it does not stop Disable (#353).
        symlink(vault.join("photos/self"), vault.join("photos/self")).unwrap();
        assert!(unreadable_files(&[7u8; 32], &vault).is_empty());
        // One that leads out to itself is told of by its own name, not by a
        // path of repeated folders.
        let away = tmp.join("away");
        symlink(&away, &away).unwrap();
        symlink(&away, vault.join("photos/out")).unwrap();
        assert_eq!(unreadable_files(&[7u8; 32], &vault), ["photos/out"]);
    }

    /// A closed folder or file does not keep the rest in plaintext: it is
    /// encrypted, then the failure is told. Decrypting is all or nothing.
    #[cfg(unix)]
    #[test]
    fn encrypting_goes_on_past_what_fails_and_decrypting_does_not_start() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = ScratchDir::new("crypto_goes_on");
        let key = [7u8; 32];
        let raw_dir = tmp.join("raw");
        fs::create_dir_all(raw_dir.join("closed")).unwrap();
        for name in ["a.fit", "b.fit"] {
            fs::write(raw_dir.join(name), b"workout").unwrap();
        }
        let chmod = |name: &str, mode| fs::set_permissions(raw_dir.join(name), fs::Permissions::from_mode(mode)).unwrap();
        let mut none = |_: &str, _: &str| Ok(());

        chmod("a.fit", 0o000);
        let file = encrypt_all_raw_files(&key, &tmp, &mut none);
        chmod("a.fit", 0o644);
        assert!(file.unwrap_err().starts_with("raw/a.fit: "));
        assert!(raw_dir.join("b.fit.enc").exists(), "past the closed file");

        chmod("closed", 0o000);
        let encrypted = encrypt_all_raw_files(&key, &tmp, &mut none);
        let a_encrypted = raw_dir.join("a.fit.enc").exists();
        let decrypted = decrypt_all_raw_files(&key, &tmp, &mut none);
        chmod("closed", 0o755);
        assert!(encrypted.unwrap_err().starts_with("raw/closed: "));
        assert!(a_encrypted, "past the closed folder");
        assert!(decrypted.unwrap_err().starts_with("raw/closed: "));
        assert!(raw_dir.join("a.fit.enc").exists(), "nothing was decrypted");
    }

    /// A drive that cannot sync is told from a sync that lost the data.
    #[test]
    fn cannot_sync_is_not_a_failed_sync() {
        use std::io::Error;
        assert!(cannot_sync(&Error::from(ErrorKind::Unsupported)));
        assert_eq!(cannot_sync(&Error::from_raw_os_error(45)), cfg!(target_os = "macos"));
        assert!(!cannot_sync(&Error::from_raw_os_error(28)), "no space left");
    }

    /// Crash-drift repair: DB paths pointing at the "other" extension of a
    /// file that exists on disk get a fix; healthy and missing rows don't.
    #[test]
    fn reconcile_paths_fixes_extension_drift() {
        let tmp = ScratchDir::new("crypto_reconcile");
        let raw_dir = tmp.join("raw");
        fs::create_dir_all(&raw_dir).unwrap();

        fs::write(raw_dir.join("drifted.gpx.enc"), b"enc").unwrap(); // DB says plain
        fs::write(raw_dir.join("restored.gpx"), b"plain").unwrap(); // DB says .enc
        fs::write(raw_dir.join("healthy.gpx"), b"ok").unwrap(); // DB matches

        let db_paths = vec![
            "raw/drifted.gpx".to_string(),
            "raw/restored.gpx.enc".to_string(),
            "raw/healthy.gpx".to_string(),
            "raw/gone.gpx".to_string(), // missing entirely — nothing to fix
        ];
        let mut fixes = reconcile_paths(&tmp, &db_paths);
        fixes.sort();
        assert_eq!(
            fixes,
            vec![
                ("raw/drifted.gpx".to_string(), "raw/drifted.gpx.enc".to_string()),
                ("raw/restored.gpx.enc".to_string(), "raw/restored.gpx".to_string()),
            ]
        );
    }

    #[test]
    fn vault_lock_roundtrip() {
        let tmp = ScratchDir::new("crypto_lock");

        let lock = VaultLock {
            salt: "aabbccdd".to_string(),
            verifier: "eeff0011".to_string(),
            nonce: "112233".to_string(),
            created_at: "2025-06-01T00:00:00Z".to_string(),
            scopes: EncryptionScopes::activities_only(),
            disabling: None,
        };

        write_vault_lock(&tmp, &lock).unwrap();
        let loaded = read_vault_lock(&tmp).unwrap().unwrap();
        assert_eq!(loaded.salt, "aabbccdd");
        assert_eq!(loaded.verifier, "eeff0011");
        assert_eq!(loaded.scopes, EncryptionScopes::activities_only());

        remove_vault_lock(&tmp).unwrap();
        assert!(read_vault_lock(&tmp).unwrap().is_none());
    }
}
