use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use flate2::read::GzDecoder;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::db;
use crate::import::dedup;
use crate::import::gps_clean::{self, GpsCleaning};
use crate::models::trackpoint::ReplacedFigures;
use crate::models::activity::Activity;
use crate::models::raw_file::{FileFormat, ParseStatus, RawFile};
use crate::parser;
use rusqlite::Connection;

/// Cap on the decompressed size of a .gz import. Watch-folder scans feed
/// arbitrary files here, so an unbounded decompress would let a small crafted
/// archive (decompression bomb) exhaust memory. Real workout files decompress
/// to a few MB.
const MAX_GZ_DECOMPRESSED: u64 = 100 * 1024 * 1024;

/// Distinct entry names one zip archive may hold (the reader keys entries
/// by name; a later duplicate replaces an earlier one, silently). Garmin's
/// activity download is one FIT in a zip, a day of wellness a handful of
/// Monitor files.
pub const MAX_ZIP_ENTRIES: usize = 64;

/// Wall-clock budget for expanding one archive, checked between entries
/// (one entry's read is bounded by bytes, not time). The sandbox's epoch
/// deadline cuts wasm, not a host call, and the archive is expanded under
/// the vault slot and the DB lock — a backup meanwhile is refused, the UI
/// waits. A Garmin download expands in well under a second; the caller
/// passes what is left of the invocation's budget when that is less.
pub const ZIP_TIME_BUDGET: Duration = Duration::from_secs(30);

/// Cap on the on-disk size of any imported file — it is read into memory
/// whole (hashing + parsing), so without a bound a mispicked multi-GB file
/// exhausts RAM before the parser ever rejects it. Real workout files are a
/// few MB; the largest multi-day FIT logs stay well under this.
pub(crate) const MAX_IMPORT_BYTES: u64 = 512 * 1024 * 1024;

/// Pre-read size gate for [`MAX_IMPORT_BYTES`], split out for testing.
fn ensure_import_size(size: u64) -> Result<(), String> {
    if size > MAX_IMPORT_BYTES {
        return Err(format!(
            "File is {} MB — larger than the {} MB import limit",
            size / (1024 * 1024),
            MAX_IMPORT_BYTES / (1024 * 1024)
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct ImportResult {
    pub imported: usize,
    pub skipped: usize,
    pub failed: Vec<FailedFile>,
    /// Garmin Monitor files stored (ADR 0002) — separate from activities.
    pub monitoring_files: usize,
    /// Local days whose monitoring aggregates were (re)computed.
    pub monitoring_days: usize,
    /// First and last of those days, "YYYY-MM-DD".
    pub monitoring_range: Option<(String, String)>,
    /// Whether the NEWEST day the batch touched holds a valid night (≥120
    /// heart-rate readings 00:00–07:00 — the Recovery card's own test,
    /// read back from the recomputed day row, so earlier files, overlaps
    /// and the day's confirmed offset all count). A file closed at local
    /// midnight holds only the evening before, and the toast should say so
    /// rather than let a successful import look like nothing happened.
    pub monitoring_night: bool,
}

impl ImportResult {
    /// Tally one file's outcome; monitoring days accumulate in `batch` so
    /// each day is recomputed once at the end of the batch, not per file.
    pub fn record(
        &mut self,
        path: &str,
        outcome: Result<ImportOutcome, String>,
        batch: &mut MonitoringBatch,
    ) {
        match outcome {
            Ok(ImportOutcome::Imported) => {
                self.imported += 1;
                batch.activities = true;
            }
            Ok(ImportOutcome::Skipped) => self.skipped += 1,
            Ok(ImportOutcome::Monitoring { days }) => {
                self.monitoring_files += 1;
                batch.days.extend(days);
            }
            Err(reason) => self.failed.push(FailedFile { path: path.to_string(), reason }),
        }
    }
}

/// What a batch leaves for its end, done once by [`MonitoringBatch::finish`]
/// on every way in — a drop, a watch folder, a plugin's sync: the local
/// days its Monitor files touched, and whether activities came in.
#[derive(Debug, Default)]
pub struct MonitoringBatch {
    pub days: std::collections::BTreeSet<i64>,
    pub activities: bool,
}

impl MonitoringBatch {
    /// Whether [`MonitoringBatch::finish`] has anything to do.
    pub fn is_empty(&self) -> bool {
        self.days.is_empty() && !self.activities
    }

    /// Lend an FTP to the activities that came in without one (#224 — an
    /// older ride later in the batch lends to the newer ones; non-fatal,
    /// the files are in), then recompute the touched days' aggregates and
    /// fill the result's monitoring counts.
    pub fn finish(self, conn: &Connection, result: &mut ImportResult) -> Result<(), String> {
        if self.activities {
            if let Err(e) = crate::import::power_summary::lend_ftp(conn) {
                eprintln!("Could not lend FTPs at the end of the import: {e}");
            }
        }
        if self.days.is_empty() {
            return Ok(());
        }
        let days: Vec<i64> = self.days.iter().copied().collect();
        result.monitoring_days =
            db::monitoring::recompute_days(conn, &days).map_err(|e| e.to_string())?;
        let first = self.days.iter().next().and_then(|d| db::monitoring::date_of(*d));
        let last = self.days.iter().next_back().and_then(|d| db::monitoring::date_of(*d));
        result.monitoring_range = first.zip(last);
        result.monitoring_night = match &result.monitoring_range {
            Some((_, newest)) => db::monitoring::get_days(conn, newest, newest)
                .map_err(|e| e.to_string())?
                .iter()
                .any(|d| crate::recovery::night_complete(d.night_samples)),
            None => false,
        };
        Ok(())
    }
}

impl ImportResult {
    /// Take over what a batch's [`MonitoringBatch::finish`] computed into a
    /// separate result (the command runs it on a blocking thread) — every
    /// monitoring field, so none is forgotten on the main import path.
    pub fn merge_monitoring(&mut self, finished: ImportResult) {
        self.monitoring_days = finished.monitoring_days;
        self.monitoring_range = finished.monitoring_range;
        self.monitoring_night = finished.monitoring_night;
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct FailedFile {
    pub path: String,
    pub reason: String,
}

/// Limits of a dropped folder's expansion: how deep to look and how many
/// files one folder may yield. Garmin's `Monitor/` is flat with a few
/// hundred files; `Activity/` the same; anything deeper or larger is not a
/// device folder and is refused rather than crawled.
pub const FOLDER_MAX_DEPTH: usize = 3;
pub const FOLDER_MAX_FILES: usize = 2000;
/// Directory entries a folder walk may visit before giving up — a dropped
/// home folder or a `node_modules` tree is not a device folder either.
pub const FOLDER_MAX_ENTRIES: usize = 20_000;

/// The dropped paths with every folder replaced by the importable files
/// under it (recursively, within [`FOLDER_MAX_DEPTH`], symlinks inside
/// skipped, sorted for a stable order). Files are passed through
/// untouched, so an unsupported file still fails with its own reason
/// later. A folder is refused whole — as a failure naming it — when it is
/// unreadable, holds no importable file at all, or exceeds
/// [`FOLDER_MAX_FILES`] importable files / [`FOLDER_MAX_ENTRIES`] entries:
/// silence would leave the user with "Nothing imported" and no clue.
pub fn expand_paths(paths: &[String]) -> (Vec<String>, Vec<FailedFile>) {
    expand_paths_with(paths, FOLDER_MAX_DEPTH, FOLDER_MAX_FILES, FOLDER_MAX_ENTRIES)
}

fn expand_paths_with(
    paths: &[String],
    max_depth: usize,
    max_files: usize,
    max_entries: usize,
) -> (Vec<String>, Vec<FailedFile>) {
    let mut files = Vec::new();
    let mut failed = Vec::new();
    for p in paths {
        let path = Path::new(p);
        // The root was chosen by the user: a symlinked folder is resolved
        // (fs::metadata follows it). Loops are prevented below, where the
        // symlinks INSIDE the walk are skipped.
        let is_dir = fs::metadata(path).map(|m| m.is_dir()).unwrap_or(false);
        if !is_dir {
            files.push(p.clone());
            continue;
        }
        match walk_folder(path, max_depth, max_files, max_entries) {
            Err(reason) => failed.push(FailedFile { path: p.clone(), reason }),
            Ok(found) if found.is_empty() => failed.push(FailedFile {
                path: p.clone(),
                reason: "No workout or monitoring files in this folder".to_string(),
            }),
            Ok(found) => files.extend(found),
        }
    }
    (files, failed)
}

/// How deep a watch folder (or a device mount) is looked into: the root
/// and five levels below — a sync client's `Apps/Vendor/2026/09/ride.fit`
/// still counts. Deeper than a drop's [`FOLDER_MAX_DEPTH`], which doubles
/// as a "this is not a device folder" heuristic. The live watcher applies
/// the same limit ([`too_deep_for_walk`]), so what it reports and what a
/// scan finds are the same set of files.
pub const WATCH_FOLDER_MAX_DEPTH: usize = 6;

/// The importable files under a folder the user chose (a watch folder, a
/// device mount), within the app's bounds, sorted. An empty folder is an
/// empty list, not an error — a watch folder is usually empty between
/// rides; the drop path adds its own "nothing here" refusal on top.
pub fn folder_files(dir: &Path) -> Result<Vec<String>, String> {
    walk_folder(dir, WATCH_FOLDER_MAX_DEPTH, FOLDER_MAX_FILES, FOLDER_MAX_ENTRIES)
}

/// Whether `path` is under one of `roots` AND deeper than the folder walk
/// looks (`max_depth` levels, counted the walk's way: a file directly in
/// the root is one component below it, a file at the deepest visited
/// level is `max_depth` components below). Fails OPEN: a path that
/// matches no root — a spelling the caller did not normalise, a symlink
/// resolved one way and not the other — is not "too deep", because an
/// extra file reported by the watcher is a harmless import while a
/// dropped one is silent data loss. Callers compare like with like:
/// canonicalise both sides.
pub fn too_deep_for_walk(roots: &[PathBuf], path: &Path, max_depth: usize) -> bool {
    roots
        .iter()
        .find_map(|root| path.strip_prefix(root).ok())
        .is_some_and(|rel| rel.components().count() > max_depth)
}

fn walk_folder(
    dir: &Path,
    max_depth: usize,
    max_files: usize,
    max_entries: usize,
) -> Result<Vec<String>, String> {
    let mut walk = Walk { max_depth, max_files, max_entries, entries: 0, found: Vec::new() };
    // max_depth counts the root as a level: 0 looks at nothing.
    if max_depth > 0 {
        walk.run(dir, 0)?;
    }
    walk.found.sort();
    Ok(walk.found)
}

struct Walk {
    max_depth: usize,
    max_files: usize,
    max_entries: usize,
    entries: usize,
    found: Vec<String>,
}

impl Walk {
    /// Collect importable files under `dir`. `depth` is the folder's level
    /// below the dropped root (0 = the root itself); files are taken from
    /// levels 0 … max_depth − 1, i.e. the root and two nested levels for the
    /// default of 3.
    fn run(&mut self, dir: &Path, depth: usize) -> Result<(), String> {
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(e) if depth == 0 => return Err(format!("Failed to read folder: {}", e)),
            // A subfolder the app may not read (a volume's root-owned
            // `.Trashes`, a TCC-guarded folder, a dead mount point) is
            // skipped: the files next to it are still the user's files.
            // Logged, so a folder that holds every ride leaves a trace.
            Err(e) => {
                eprintln!("Skipping unreadable subfolder {}: {}", dir.display(), e);
                return Ok(());
            }
        };
        for entry in entries.flatten() {
            self.entries += 1;
            if self.entries > self.max_entries {
                return Err(format!(
                    "Folder is too large ({}+ entries); pick the device's Monitor or Activity \
                     folder itself",
                    self.max_entries
                ));
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else { continue };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                if depth + 1 < self.max_depth {
                    self.run(&path, depth + 1)?;
                }
            } else if meta.is_file() && is_importable_file(&path) {
                if self.found.len() >= self.max_files {
                    return Err(format!(
                        "Folder holds more than {} workout files; import it in smaller batches",
                        self.max_files
                    ));
                }
                match path.to_str() {
                    Some(s) => self.found.push(s.to_string()),
                    None => {
                        return Err(format!(
                            "A file name in the folder is not valid UTF-8: {}",
                            path.display()
                        ))
                    }
                }
            }
        }
        Ok(())
    }
}

/// A workout or monitoring file by extension: gpx / fit / tcx, optionally
/// gzipped ("ride.fit.gz"); case-insensitive. The one such test in the app:
/// the folder walk, the watcher and the watch-folder scan all use it.
pub fn is_importable_file(path: &Path) -> bool {
    match gz_inner_ext(path) {
        Ok(Some(inner)) => FileFormat::from_extension(&inner).is_some(),
        Ok(None) => path
            .extension()
            .and_then(|e| e.to_str())
            .and_then(FileFormat::from_extension)
            .is_some(),
        Err(_) => false,
    }
}

pub fn import_files<F>(
    conn: &Connection,
    vault_path: &Path,
    paths: &[String],
    encryption_key: Option<&[u8; 32]>,
    on_progress: F,
) -> ImportResult
where
    F: Fn(usize, usize, &str),
{
    let mut result = ImportResult::default();
    let mut batch = MonitoringBatch::default();

    let (paths, refused) = expand_paths(paths);
    result.failed.extend(refused);
    let total = paths.len();
    for (i, path_str) in paths.iter().enumerate() {
        let filename = Path::new(path_str)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(path_str);
        on_progress(i + 1, total, filename);

        let outcome = import_single_file(conn, vault_path, path_str, encryption_key);
        result.record(path_str, outcome, &mut batch);
    }
    if let Err(reason) = batch.finish(conn, &mut result) {
        result.failed.push(FailedFile { path: "(monitoring recompute)".to_string(), reason });
    }

    result
}

#[derive(Debug)]
pub enum ImportOutcome {
    Imported,
    Skipped,
    /// A Garmin Monitor file was stored; these local days need a recompute.
    Monitoring { days: std::collections::BTreeSet<i64> },
}

/// Whether a name announces a zip archive ("12345.zip"; case-insensitive).
pub fn is_zip(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("zip"))
}

/// Bounds on expanding one zip archive; [`Default`] is the app's.
#[derive(Debug, Clone, Copy)]
pub struct ArchiveLimits {
    /// Distinct entry names.
    pub entries: usize,
    /// Bytes read out of the archive, in total.
    pub bytes: u64,
    /// Wall clock for the archive, checked between entries.
    pub time: Duration,
}

impl Default for ArchiveLimits {
    fn default() -> Self {
        ArchiveLimits { entries: MAX_ZIP_ENTRIES, bytes: MAX_GZ_DECOMPRESSED, time: ZIP_TIME_BUDGET }
    }
}

/// Longest bare file name an import may be named by (a plugin's, or an
/// archive entry's) — Garmin names are ~30 characters.
pub const MAX_IMPORT_NAME: usize = 128;

/// One plain path component of ASCII letters, digits, '.', '-' and '_' —
/// "2026-09-06-18-05-31.fit", "M9500000.FIT", "12345_ACTIVITY.fit.gz" —
/// starting with a letter or digit, at most [`MAX_IMPORT_NAME`] bytes, no
/// `..`. The gate for every name that did not come from the user's own
/// file dialog: a plugin's `host_import_file` name and a zip entry's. It
/// becomes the raw file's `original_path` and decides the format.
pub fn validate_bare_name(name: &str) -> Result<(), String> {
    let bytes = name.as_bytes();
    let plain = !name.is_empty()
        && name.len() <= MAX_IMPORT_NAME
        && !name.contains("..")
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'));
    if plain {
        Ok(())
    } else {
        Err(format!(
            "invalid file name {:?}: use letters, digits, '.', '-', '_' only \
             (a bare file name, no path separators, no '..', at most {MAX_IMPORT_NAME} bytes)",
            shown_name(name)
        ))
    }
}

/// A name as an error message shows it: printable ASCII only, cut short —
/// a zip entry's name is whatever the archive says.
fn shown_name(name: &str) -> String {
    name.chars()
        .take(64)
        .map(|c| if c.is_ascii_graphic() || c == ' ' { c } else { '?' })
        .collect()
}

/// Import every workout / Monitor file inside a zip held in memory — the
/// shape Garmin hands downloads out in (an activity's original FIT, a day
/// of wellness files). Each entry runs through [`import_bytes`] like a
/// file of its own — format by its extension, hash dedup, encryption, the
/// monitoring path — and is recorded under `<zip>/<entry>`; the archive
/// itself is not stored, so a re-download of a file already in the vault
/// is `skipped` whatever its compression. Bounded like `.gz`
/// ([`ArchiveLimits`]): distinct entry names, bytes read in total — a
/// declared size is checked first, the read is capped after, and every
/// byte read is charged, so a lying declared size buys nothing — and wall
/// clock. Only regular files (directories and symlink entries skipped);
/// entry names pass [`validate_bare_name`]; nested zips and foreign
/// extensions are `failed` entries, never expanded (a `.fit.gz` entry is,
/// under the `.gz` cap). A corrupt or empty archive, or one with nothing
/// importable in it, is one `failed` entry, not an error: a sync loop goes
/// on with the next download.
#[allow(clippy::too_many_arguments)]
pub fn import_archive(
    conn: &Connection,
    vault_path: &Path,
    name: &str,
    bytes: &[u8],
    encryption_key: Option<&[u8; 32]>,
    result: &mut ImportResult,
    batch: &mut MonitoringBatch,
    limits: ArchiveLimits,
) {
    let deadline = Instant::now() + limits.time;
    let over_limit = || format!("Entry exceeds the {} MB archive limit", limits.bytes / (1024 * 1024));
    let mut archive = match zip::ZipArchive::new(Cursor::new(bytes)) {
        Ok(a) => a,
        Err(e) => return failed(result, name.to_string(), format!("Not a zip archive: {e}")),
    };
    if archive.is_empty() {
        return failed(result, name.to_string(), "Empty archive".to_string());
    }
    if archive.len() > limits.entries {
        return failed(
            result,
            name.to_string(),
            format!("Archive holds {} entries — more than the {} limit", archive.len(), limits.entries),
        );
    }
    let mut total: u64 = 0;
    let mut recorded = 0;
    for i in 0..archive.len() {
        if Instant::now() > deadline {
            failed(
                result,
                name.to_string(),
                format!(
                    "{} entries not imported — expanding the archive took longer than {} s",
                    archive.len() - i,
                    limits.time.as_secs()
                ),
            );
            recorded += 1;
            break;
        }
        // The name as the archive lists it, for the entries that cannot be
        // opened (encrypted, an unsupported method); shown, not trusted.
        let listed = format!("{name}/{}", shown_name(archive.name_for_index(i).unwrap_or("?")));
        let mut entry = match archive.by_index(i) {
            Ok(e) => e,
            Err(e) => {
                failed(result, listed, format!("Unreadable entry: {e}"));
                recorded += 1;
                continue;
            }
        };
        // Regular files only: no directories, no symlink entries (the other
        // zip reader, runkeeper.rs, draws the same line).
        if !entry.is_file() {
            continue;
        }
        // Only the file name component (Garmin's zips are flat), through
        // the same gate as a plugin's own name: nothing is written to disk
        // under it, but it becomes the raw file's original_path.
        let entry_name = Path::new(entry.name()).file_name().and_then(|n| n.to_str()).map(str::to_string);
        let entry_name = match entry_name.ok_or_else(|| "invalid file name: no file name".to_string()).and_then(|n| validate_bare_name(&n).map(|_| n)) {
            Ok(n) => n,
            Err(e) => {
                failed(result, listed, e);
                recorded += 1;
                continue;
            }
        };
        let label = format!("{name}/{entry_name}");
        recorded += 1;
        if is_zip(Path::new(&entry_name)) {
            failed(result, label, "Nested zips are not expanded".to_string());
            continue;
        }
        if let Err(e) = import_format(Path::new(&entry_name)) {
            failed(result, label, e);
            continue;
        }
        // What is left of the archive's byte budget. The declared size is
        // refused up front without a read; whatever a read brings in is
        // charged, even when the read then fails (a declared size that lied,
        // a CRC mismatch) — nothing past the room is ever read.
        let room = limits.bytes.saturating_sub(total);
        if entry.size() > room {
            failed(result, label, over_limit());
            continue;
        }
        let mut data = Vec::new();
        let read = (&mut entry).take(room + 1).read_to_end(&mut data);
        total += data.len() as u64;
        match read {
            Err(e) => {
                failed(result, label, format!("Failed to read entry: {e}"));
                continue;
            }
            Ok(_) if data.len() as u64 > room => {
                failed(result, label, over_limit());
                continue;
            }
            Ok(_) => {}
        }
        let outcome = import_bytes(conn, vault_path, &label, &data, encryption_key);
        result.record(&label, outcome, batch);
    }
    if recorded == 0 {
        failed(result, name.to_string(), "Archive holds no importable entries".to_string());
    }
}

fn failed(result: &mut ImportResult, path: String, reason: String) {
    result.failed.push(FailedFile { path, reason });
}

/// Inner extension of a `.gz` path: "activity.fit.gz" → "fit".
/// None if the path isn't .gz at all.
fn gz_inner_ext(source_path: &Path) -> Result<Option<String>, String> {
    let ext = source_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");
    if !ext.eq_ignore_ascii_case("gz") {
        return Ok(None);
    }
    let stem = source_path.file_stem().ok_or("No file stem for .gz")?;
    let inner_ext = Path::new(stem)
        .extension()
        .and_then(|e| e.to_str())
        .ok_or_else(|| format!("Cannot determine format inside .gz: {}", source_path.display()))?
        .to_lowercase();
    Ok(Some(inner_ext))
}

/// Decompress gzip bytes fully in memory — never through a plaintext temp
/// file (the import may belong to a vault with file encryption on).
/// `max_size` bounds the output; exceeding it is an error, not a truncation.
fn decompress_gz(compressed: &[u8], max_size: u64) -> Result<Vec<u8>, String> {
    let mut decoder = GzDecoder::new(compressed).take(max_size + 1);
    let mut decompressed = Vec::new();
    decoder
        .read_to_end(&mut decompressed)
        .map_err(|e| format!("Failed to decompress .gz: {}", e))?;
    if decompressed.len() as u64 > max_size {
        return Err(format!(
            "Decompressed .gz exceeds the {} MB import limit",
            max_size / (1024 * 1024)
        ));
    }
    Ok(decompressed)
}

pub fn import_single_file(
    conn: &Connection,
    vault_path: &Path,
    path_str: &str,
    encryption_key: Option<&[u8; 32]>,
) -> Result<ImportOutcome, String> {
    let source_path = Path::new(path_str);

    // 1. Detect format from the extension (inner extension for .gz) —
    // unsupported files are rejected before any bytes are read.
    import_format(source_path)?;

    // 2. Read the original once: hashed for dedup, and fed to the gz decoder.
    // Size-gated first — the whole file lands in memory.
    let size = fs::metadata(source_path)
        .map_err(|e| format!("Failed to read file: {}", e))?
        .len();
    ensure_import_size(size)?;
    let file_bytes =
        fs::read(source_path).map_err(|e| format!("Failed to read file: {}", e))?;
    import_bytes(conn, vault_path, path_str, &file_bytes, encryption_key)
}

/// The format a file name announces: its extension, or the inner extension
/// of a `.gz` ("ride.fit.gz" → FIT). The gz inner extension comes back too,
/// lowercased, when the name is gzipped.
pub(crate) fn import_format(source_path: &Path) -> Result<(FileFormat, Option<String>), String> {
    let gz_inner = gz_inner_ext(source_path)?;
    let effective_ext = match &gz_inner {
        Some(inner_ext) => inner_ext.as_str(),
        None => source_path
            .extension()
            .and_then(|e| e.to_str())
            .ok_or_else(|| "No file extension".to_string())?,
    };
    let format = FileFormat::from_extension(effective_ext)
        .ok_or_else(|| format!("Unsupported format: {}", effective_ext))?;
    Ok((format, gz_inner))
}

/// Import a file already in memory. `path_str` names it — the dropped file's
/// path, or the bare file name a plugin hands over — and decides the format
/// by its extension; it is recorded as the raw file's `original_path` and
/// never read from disk here. Everything after the read of a dropped file
/// is this function, so a plugin import and a drop import cannot drift.
/// Keep what the file carried that names the gear — the profile it was
/// recorded under and the paired sensors, for the rules at import and over
/// the history — and put the activity on its gear: a rule match first,
/// else the sport's default, both only if the item was already bought
/// when the activity happened. A native multisport file (`multisport`)
/// gets none: its one activity spans several sports.
pub(crate) fn assign_gear(
    conn: &rusqlite::Connection,
    activity_id: &str,
    profile_name: Option<&str>,
    sensors: &[crate::parser::SensorInfo],
    multisport: bool,
    sport_type: &str,
    start_time: &str,
) -> rusqlite::Result<Option<String>> {
    if profile_name.is_some() {
        db::activities::set_profile_name(conn, activity_id, profile_name)?;
    }
    if !sensors.is_empty() {
        db::activity_sensors::replace(conn, activity_id, sensors)?;
    }
    if multisport {
        return Ok(None);
    }
    let serials: Vec<String> = sensors.iter().map(|s| s.serial.clone()).collect();
    let gear = db::gear_rules::gear_for_import(conn, profile_name, &serials, sport_type, start_time)?;
    if let Some(ref g) = gear {
        db::gear::set_activity_gear(conn, activity_id, Some(g))?;
    }
    Ok(gear)
}

pub fn import_bytes(
    conn: &Connection,
    vault_path: &Path,
    path_str: &str,
    file_bytes: &[u8],
    encryption_key: Option<&[u8; 32]>,
) -> Result<ImportOutcome, String> {
    let source_path = Path::new(path_str);
    let (format, gz_inner) = import_format(source_path)?;
    let effective_ext = match &gz_inner {
        Some(inner_ext) => inner_ext.as_str(),
        None => source_path.extension().and_then(|e| e.to_str()).unwrap_or_default(),
    };
    let hash = hex::encode(Sha256::digest(file_bytes));

    // 3. Check hash dedup — before decompression, so known files cost nothing
    if db::raw_files::hash_exists(conn, &hash).map_err(|e| e.to_string())? {
        return Ok(ImportOutcome::Skipped);
    }

    // 4. Decompress .gz in memory (size-capped); no plaintext temp file
    let decompressed = match gz_inner {
        Some(_) => Some(decompress_gz(file_bytes, MAX_GZ_DECOMPRESSED)?),
        None => None,
    };
    let effective_bytes: &[u8] = decompressed.as_deref().unwrap_or(file_bytes);

    // 5. Generate IDs
    let activity_id = Uuid::new_v4().to_string();
    let raw_file_id = Uuid::new_v4().to_string();

    // 6. Parse (the decompressed bytes if .gz). A FIT file is decoded once
    // and routed on its file_id: Garmin's all-day Monitor files (ADR 0002)
    // take their own path, anything that is neither an activity nor
    // monitoring is refused, and an activity's records go straight on.
    let mut parsed = match format {
        FileFormat::Gpx => parser::gpx::parse_gpx_bytes(effective_bytes, &activity_id)?,
        FileFormat::Fit => {
            let messages = parser::monitoring::parse_fit_messages(effective_bytes)?;
            match parser::monitoring::file_type_of(&messages)? {
                parser::monitoring::FitFileType::Activity => {
                    parser::fit::parse_fit_records(&messages, &activity_id)?
                }
                parser::monitoring::FitFileType::MonitoringB => {
                    return import_monitoring_file(
                        conn,
                        vault_path,
                        path_str,
                        effective_bytes,
                        &hash,
                        effective_ext,
                        &raw_file_id,
                        &messages,
                        encryption_key,
                    );
                }
                parser::monitoring::FitFileType::Other(kind) => {
                    return Err(format!("Not an activity file (FIT type: {})", kind));
                }
            }
        }
        FileFormat::Tcx => parser::tcx::parse_tcx_bytes(effective_bytes, &activity_id)?,
    };

    // 6. Resolve start_time: file header → first trackpoint timestamp → reject
    let start_time = if let Some(ref st) = parsed.start_time {
        st.clone()
    } else {
        // Try to extract from first trackpoint with a timestamp
        let tp_time = parsed.trackpoints.iter().find_map(|tp| tp.t.clone());
        match tp_time {
            Some(t) => t,
            None => {
                return Err(
                    "Not an activity file (no timestamp in file or trackpoints)".to_string(),
                );
            }
        }
    };

    let sub_sport = parsed
        .session_metrics
        .as_ref()
        .and_then(|s| s.sub_sport.as_deref());
    let sport =
        crate::models::activity::SportType::resolve(parsed.sport_type.as_deref(), sub_sport);

    // 6b. Drop the fixes a jammed or spoofed GPS made up (#256) before
    // anything reads the track.
    // The track's own figures as it came, for a file without a summary
    // (GPX): what the cleaning replaces, and what a restore puts back.
    let raw_metrics = metrics_of_sport(&parsed.trackpoints, sport.as_str());
    let speed_from_sensor = gps_clean::has_speed_sensor(&parsed.sensors);
    let cleaning = gps_clean::clean_trackpoints(&mut parsed.trackpoints, &sport, speed_from_sensor);
    let metrics = metrics_of_sport(&parsed.trackpoints, sport.as_str());

    // Session metrics from FIT file take priority over computed metrics —
    // except the GPS figures the cleaning proved wrong.
    // Duration prefers the session's timer time — what the device showed,
    // pauses excluded — over wall-clock elapsed time; a paused ride would
    // otherwise report hours it never recorded.
    let sm = &parsed.session_metrics;
    let session_duration_s = preferred_duration_s(sm.as_ref(), metrics.duration_s);
    // The figures as the file has them; the cleaning's replace them, and
    // what they replaced is kept (`gps_dropped::record`).
    let file_figures = {
        let distance_m = sm.as_ref().and_then(|s| s.total_distance_m).or(raw_metrics.distance_m);
        ReplacedFigures {
            distance_m,
            avg_speed_mps: sm
                .as_ref()
                .and_then(|s| s.avg_speed_mps)
                .or(raw_metrics.avg_speed_mps)
                // Fall back to overall average when the source omits avg speed.
                .or_else(|| match (distance_m, session_duration_s) {
                    (Some(d), Some(t)) if d > 0.0 && t > 0.0 => Some(d / t),
                    _ => None,
                }),
            max_speed_mps: sm.as_ref().and_then(|s| s.max_speed_mps).or(raw_metrics.max_speed_mps),
        }
    };
    let gps = gps_override(
        &cleaning,
        speed_from_sensor,
        !parsed.legs.is_empty(),
        sm.as_ref().and_then(|s| s.total_distance_m),
        raw_metrics.distance_m,
        &metrics,
        session_duration_s,
    );
    let distance_m = gps.distance_m.or(file_figures.distance_m);

    // A copy of this ride may be stored under either distance: the device's
    // (a source that carries its summary, an import before #256) or the
    // cleaned one.
    let find_duplicate = |d: Option<f64>| {
        dedup::find_content_duplicate(conn, &start_time, sport.as_str(), d, session_duration_s, false)
            .map_err(|e| e.to_string())
    };
    let mut duplicate = find_duplicate(file_figures.distance_m)?;
    if duplicate.is_none() && gps.distance_m.is_some() {
        duplicate = find_duplicate(gps.distance_m)?;
    }
    if let Some(existing_id) = duplicate {
        // Still store the raw file, LINKED to the existing activity — an
        // unlinked (NULL) row would survive delete_activity forever: its GPS
        // bytes stay in raw/ and its hash blocks any reimport.
        let dest = store_raw_file_encrypted(
            vault_path,
            effective_bytes,
            &raw_file_id,
            effective_ext,
            encryption_key,
        )?;
        let raw = RawFile {
            id: raw_file_id,
            activity_id: Some(existing_id),
            path_in_vault: dest,
            original_path: Some(path_str.to_string()),
            format: format.as_str().to_string(),
            hash_sha256: hash,
            imported_at: String::new(),
            parse_status: ParseStatus::Ok.as_str().to_string(),
            failure_reason: None,
        };
        db::raw_files::insert_raw_file(conn, &raw).map_err(|e| e.to_string())?;
        return Ok(ImportOutcome::Skipped);
    }

    // 7. Store raw file in vault (encrypt if encryption is active)
    let dest = store_raw_file_encrypted(
        vault_path,
        effective_bytes,
        &raw_file_id,
        effective_ext,
        encryption_key,
    )?;

    // 8. Location name — deferred to background geocoding thread (avoids blocking import)
    let location_name: Option<String> = None;

    // 9. Create activity — generate a default title when the file carries none.
    let title = parsed.title.clone().or_else(|| {
        Some(crate::models::activity::default_activity_title(&sport, &start_time))
    });
    let activity = Activity {
        id: activity_id.clone(),
        start_time: start_time.clone(),
        timezone_offset: None,
        sport_type: sport.as_str().to_string(),
        title,
        notes: None,
        distance_m,
        duration_s: session_duration_s,
        elev_gain_m: sm.as_ref().and_then(|s| s.total_ascent_m).or(metrics.elev_gain_m),
        elev_loss_m: sm.as_ref().and_then(|s| s.total_descent_m).or(metrics.elev_loss_m),
        avg_speed_mps: gps.avg_speed_mps.or(file_figures.avg_speed_mps),
        max_speed_mps: gps.max_speed_mps.unwrap_or(file_figures.max_speed_mps),
        avg_hr: sm.as_ref().and_then(|s| s.avg_hr).or(metrics.avg_hr),
        max_hr: sm.as_ref().and_then(|s| s.max_hr).or(metrics.max_hr),
        // A cadence that averages to 0 over the records is no sensor (#224).
        avg_cadence: sm.as_ref().and_then(|s| s.avg_cadence).or(metrics.avg_cadence.filter(|c| *c > 0.0)),
        calories: sm.as_ref().and_then(|s| s.total_calories),
        avg_temperature_c: sm.as_ref().and_then(|s| s.avg_temperature_c),
        max_temperature_c: sm.as_ref().and_then(|s| s.max_temperature_c),
        source_device: parsed.source_device,
        location_name,
        start_lat: None,
        start_lon: None,
        avg_power_w: sm.as_ref().and_then(|s| s.avg_power_w),
        max_power_w: sm.as_ref().and_then(|s| s.max_power_w),
        normalized_power_w: sm.as_ref().and_then(|s| s.normalized_power_w),
        total_work_kj: sm.as_ref().and_then(|s| s.total_work_kj),
        threshold_power_w: sm.as_ref().and_then(|s| s.threshold_power_w),
        training_stress_score: sm.as_ref().and_then(|s| s.training_stress_score),
        intensity_factor: sm.as_ref().and_then(|s| s.intensity_factor),
        training_effect_aerobic: sm.as_ref().and_then(|s| s.training_effect_aerobic),
        training_effect_anaerobic: sm.as_ref().and_then(|s| s.training_effect_anaerobic),
        training_load_peak: sm.as_ref().and_then(|s| s.training_load_peak),
        avg_vertical_oscillation_mm: sm.as_ref().and_then(|s| s.avg_vertical_oscillation_mm),
        avg_stance_time_ms: sm.as_ref().and_then(|s| s.avg_stance_time_ms),
        avg_stance_time_percent: sm.as_ref().and_then(|s| s.avg_stance_time_percent),
        avg_step_length_mm: sm.as_ref().and_then(|s| s.avg_step_length_mm),
        total_strides: sm.as_ref().and_then(|s| s.total_strides),
        min_hr: sm.as_ref().and_then(|s| s.min_hr),
        moving_time_s: sm.as_ref().and_then(|s| s.moving_time_s),
        sub_sport: sm.as_ref().and_then(|s| s.sub_sport.clone()),
        avg_respiration_rate: sm.as_ref().and_then(|s| s.avg_respiration_rate),
        max_respiration_rate: sm.as_ref().and_then(|s| s.max_respiration_rate),
        hrv_rmssd: sm.as_ref().and_then(|s| s.hrv_rmssd),
        hrv_sdrr: sm.as_ref().and_then(|s| s.hrv_sdrr),
        end_lat: sm.as_ref().and_then(|s| s.end_lat),
        end_lon: sm.as_ref().and_then(|s| s.end_lon),
        avg_left_torque_effectiveness: sm.as_ref().and_then(|s| s.avg_left_torque_effectiveness),
        avg_right_torque_effectiveness: sm.as_ref().and_then(|s| s.avg_right_torque_effectiveness),
        avg_left_pedal_smoothness: sm.as_ref().and_then(|s| s.avg_left_pedal_smoothness),
        avg_right_pedal_smoothness: sm.as_ref().and_then(|s| s.avg_right_pedal_smoothness),
        avg_left_right_balance: sm.as_ref().and_then(|s| s.avg_left_right_balance),
        avg_left_pco_mm: sm.as_ref().and_then(|s| s.avg_left_pco_mm),
        avg_right_pco_mm: sm.as_ref().and_then(|s| s.avg_right_pco_mm),
        avg_left_power_phase_start_deg: sm.as_ref().and_then(|s| s.avg_left_power_phase_start_deg),
        avg_left_power_phase_end_deg: sm.as_ref().and_then(|s| s.avg_left_power_phase_end_deg),
        avg_left_power_phase_peak_start_deg: sm.as_ref().and_then(|s| s.avg_left_power_phase_peak_start_deg),
        avg_left_power_phase_peak_end_deg: sm.as_ref().and_then(|s| s.avg_left_power_phase_peak_end_deg),
        avg_right_power_phase_start_deg: sm.as_ref().and_then(|s| s.avg_right_power_phase_start_deg),
        avg_right_power_phase_end_deg: sm.as_ref().and_then(|s| s.avg_right_power_phase_end_deg),
        avg_right_power_phase_peak_start_deg: sm.as_ref().and_then(|s| s.avg_right_power_phase_peak_start_deg),
        avg_right_power_phase_peak_end_deg: sm.as_ref().and_then(|s| s.avg_right_power_phase_peak_end_deg),
        avg_power_seated_w: sm.as_ref().and_then(|s| s.avg_power_seated_w),
        avg_power_standing_w: sm.as_ref().and_then(|s| s.avg_power_standing_w),
        max_power_seated_w: sm.as_ref().and_then(|s| s.max_power_seated_w),
        max_power_standing_w: sm.as_ref().and_then(|s| s.max_power_standing_w),
        avg_cadence_seated: sm.as_ref().and_then(|s| s.avg_cadence_seated),
        avg_cadence_standing: sm.as_ref().and_then(|s| s.avg_cadence_standing),
        max_cadence_seated: sm.as_ref().and_then(|s| s.max_cadence_seated),
        max_cadence_standing: sm.as_ref().and_then(|s| s.max_cadence_standing),
        time_standing_s: sm.as_ref().and_then(|s| s.time_standing_s),
        stand_count: sm.as_ref().and_then(|s| s.stand_count),
        created_at: String::new(),
        updated_at: String::new(),
        parent_id: None,
    };

    db::activities::insert_activity(conn, &activity).map_err(|e| e.to_string())?;

    // 9. Insert trackpoints in batches
    db::trackpoints::insert_trackpoints(conn, &parsed.trackpoints).map_err(|e| e.to_string())?;
    if !cleaning.is_empty() {
        let replaced = (gps != GpsOverride::default()).then_some(&file_figures);
        db::gps_dropped::record(conn, &activity_id, parsed.trackpoints.len(), &cleaning.dropped, replaced)
            .map_err(|e| e.to_string())?;
    }

    // 9a. Best-effort splits (running only) and the mean-max power curve —
    // both computed from the stored track so cumulative distance / elapsed
    // time match the rest of the app, sharing one columnar load.
    analyze_stored_track(conn, &activity_id, sport.as_str(), activity.distance_m);

    // 9a². Segment efforts — match the fresh track against saved segments of
    // the same sport (every pass is an effort, hill repeats included).
    // Non-fatal like best efforts: an import must not die on analysis.
    let _ = db::segment_efforts::match_activity(conn, &activity_id);

    // 9b. Insert laps if present
    if !parsed.laps.is_empty() {
        recount_laps(
            &mut parsed.laps,
            &parsed.trackpoints,
            gps.distance_m.is_some(),
            gps.max_speed_mps.is_some(),
        );
        db::laps::insert_laps(conn, &parsed.laps).map_err(|e| e.to_string())?;
    }

    // 9b². Insert multisport legs if present (triathlon per-leg breakdown)
    if !parsed.legs.is_empty() {
        db::multisport_legs::insert_legs(conn, &parsed.legs).map_err(|e| e.to_string())?;
    }

    // 9b³. The gear keys and the gear itself (ADR 0003).
    assign_gear(
        conn,
        &activity_id,
        parsed.profile_name.as_deref(),
        &parsed.sensors,
        !parsed.legs.is_empty(),
        sport.as_str(),
        &start_time,
    )
    .map_err(|e| e.to_string())?;

    // 9c. Insert swim lengths if present
    if !parsed.lengths.is_empty() {
        db::swim_lengths::insert_swim_lengths(conn, &parsed.lengths).map_err(|e| e.to_string())?;
    }

    // 9d. Insert exercise sets if present
    if !parsed.sets.is_empty() {
        db::exercise_sets::insert_exercise_sets(conn, &parsed.sets).map_err(|e| e.to_string())?;
    }

    // 9e. Time in zones if present, then the power summary the file left out.
    store_zones_then_fill(conn, &activity_id, sport.as_str(), &parsed.time_in_zones)?;

    // 9f. Insert HRV samples if present
    if !parsed.hrv_samples.is_empty() {
        db::hrv_samples::insert_hrv_samples(conn, &parsed.hrv_samples).map_err(|e| e.to_string())?;
    }

    // 10. Insert raw file record
    let raw = RawFile {
        id: raw_file_id,
        activity_id: Some(activity_id),
        path_in_vault: dest,
        original_path: Some(path_str.to_string()),
        format: format.as_str().to_string(),
        hash_sha256: hash,
        imported_at: String::new(),
        parse_status: ParseStatus::Ok.as_str().to_string(),
        failure_reason: None,
    };
    db::raw_files::insert_raw_file(conn, &raw).map_err(|e| e.to_string())?;

    Ok(ImportOutcome::Imported)
}

/// The file's own time in zones, then the power summary it left out
/// (#224) — in this order: the fill builds power zones only when the file
/// counted none, so it must see the file's rows or it counts them twice.
/// The fill is non-fatal like the rest of the analysis.
fn store_zones_then_fill(
    conn: &Connection,
    activity_id: &str,
    sport: &str,
    zones: &[crate::models::time_in_zone::TimeInZone],
) -> Result<(), String> {
    if !zones.is_empty() {
        db::time_in_zones::insert_time_in_zones(conn, zones).map_err(|e| e.to_string())?;
    }
    let _ = crate::import::power_summary::fill_missing(conn, activity_id, sport);
    Ok(())
}

/// Post-insert track analysis: running best-effort splits and the mean-max
/// power curve, from the STORED track (cumulative distance / parsed elapsed
/// seconds must match what the rest of the app reads). Deliberately
/// non-fatal — an import must never die on analysis — and gated on the
/// stored columns themselves, so both features see one source of truth.
pub(crate) fn analyze_stored_track(
    conn: &rusqlite::Connection,
    activity_id: &str,
    sport: &str,
    recorded_distance: Option<f64>,
) {
    let wants_best_efforts = crate::db::best_efforts::RUNNING_SPORTS.contains(&sport);
    // Cheap stored-side probe before the full columnar load (which computes
    // haversine distances) — most imports are neither runs nor powered.
    let has_power = db::power_curve::has_power(conn, activity_id).unwrap_or(false);
    if !wants_best_efforts && !has_power {
        return;
    }
    let cols = match db::trackpoints::get_trackpoints_columnar(conn, activity_id) {
        Ok(cols) => cols,
        Err(_) => return,
    };

    if wants_best_efforts {
        let efforts = crate::import::best_effort::compute_best_efforts(
            &cols.distance_m,
            &cols.t,
            recorded_distance,
        );
        if !efforts.is_empty() {
            let _ = db::best_efforts::set_best_efforts(conn, activity_id, &efforts);
        }
    }

    if has_power {
        let curve = crate::import::power_curve::compute_power_curve(&cols.t, &cols.power_w);
        if !curve.is_empty() {
            let _ = db::power_curve::set_power_curve(conn, activity_id, &curve);
        }
    }
}

/// The Garmin Monitor path (ADR 0002): the raw file goes to `raw/` like an
/// activity's (hash-deduplicated above, encrypted under the same scope),
/// its readings into the monitoring tables, and the touched days come
/// back for the batch recompute. The device's clock is the explicit
/// offset of the nearest activity in the vault, else the machine's — the
/// file itself can only confirm it. A file without a single reading is
/// skipped, not failed: Garmin writes such files after a day the watch
/// stayed in the drawer.
#[allow(clippy::too_many_arguments)]
fn import_monitoring_file(
    conn: &Connection,
    vault_path: &Path,
    path_str: &str,
    bytes: &[u8],
    hash: &str,
    ext: &str,
    raw_file_id: &str,
    messages: &[fitparser::FitDataRecord],
    encryption_key: Option<&[u8; 32]>,
) -> Result<ImportOutcome, String> {
    use crate::models::raw_file::RawFileKind;
    use parser::monitoring as mon;

    let tz_offset_s = mon::first_timestamp(messages)
        .and_then(|ts| db::activities::start_time_nearest(conn, ts).ok().flatten())
        .and_then(|st| chrono::DateTime::parse_from_rfc3339(&st).ok())
        .map(|dt| dt.offset().local_minus_utc())
        .unwrap_or_else(|| chrono::Local::now().offset().local_minus_utc());
    let parsed = mon::parse_monitoring_messages(messages, tz_offset_s);
    let empty = parsed.hr.is_empty()
        && parsed.stress.is_empty()
        && parsed.respiration.is_empty()
        && parsed.spo2.is_empty()
        && parsed.totals.is_empty()
        && parsed.active_minutes.is_empty()
        && parsed.rhr.is_empty();
    if empty {
        return Ok(ImportOutcome::Skipped);
    }

    let dest = store_raw_file_encrypted(vault_path, bytes, raw_file_id, ext, encryption_key)?;
    let raw = RawFile {
        id: raw_file_id.to_string(),
        activity_id: None,
        path_in_vault: dest,
        original_path: Some(path_str.to_string()),
        format: FileFormat::Fit.as_str().to_string(),
        hash_sha256: hash.to_string(),
        imported_at: String::new(),
        parse_status: ParseStatus::Ok.as_str().to_string(),
        failure_reason: None,
    };
    let dest_for_cleanup = raw.path_in_vault.clone();
    db::raw_files::insert_raw_file_of_kind(conn, &raw, RawFileKind::Monitoring)
        .map_err(|e| e.to_string())?;
    // The raw_file row must exist before the samples reference it, so it
    // cannot be the last step the way it is for activities. If storing the
    // readings fails, undo the row and the file by hand — a stranded row
    // would keep the hash blocking a re-import of this very file forever.
    match db::monitoring::store(conn, &parsed, Some(raw_file_id)) {
        Ok(stored) => Ok(ImportOutcome::Monitoring { days: stored.days }),
        Err(e) => {
            let _ = db::raw_files::delete_by_id(conn, raw_file_id);
            let _ = fs::remove_file(vault_path.join(&dest_for_cleanup));
            Err(format!("Failed to store monitoring data: {}", e))
        }
    }
}

/// Store a raw file under `raw/` and, with a key, encrypt it in place;
/// returns the vault-relative path of what ended up on disk (the `.enc`
/// sibling when encrypted).
fn store_raw_file_encrypted(
    vault_path: &Path,
    contents: &[u8],
    file_id: &str,
    ext: &str,
    encryption_key: Option<&[u8; 32]>,
) -> Result<String, String> {
    let dest = store_raw_file(vault_path, contents, file_id, ext)?;
    let Some(key) = encryption_key else {
        return Ok(dest);
    };
    let abs_path = vault_path.join(&dest);
    let enc_path = crate::crypto::encrypt_file(key, &abs_path)?;
    Ok(enc_path
        .strip_prefix(vault_path)
        .unwrap_or(&enc_path)
        .to_string_lossy()
        .to_string())
}

fn store_raw_file(
    vault_path: &Path,
    contents: &[u8],
    file_id: &str,
    ext: &str,
) -> Result<String, String> {
    let raw_dir = vault_path.join("raw");
    fs::create_dir_all(&raw_dir).map_err(|e| format!("Failed to create raw dir: {}", e))?;

    let dest_name = format!("{}.{}", file_id, ext);
    fs::write(raw_dir.join(&dest_name), contents)
        .map_err(|e| format!("Failed to copy file: {}", e))?;

    Ok(format!("raw/{}", dest_name))
}

pub(crate) struct ComputedMetrics {
    pub(crate) distance_m: Option<f64>,
    duration_s: Option<f64>,
    elev_gain_m: Option<f64>,
    elev_loss_m: Option<f64>,
    avg_speed_mps: Option<f64>,
    max_speed_mps: Option<f64>,
    avg_hr: Option<f64>,
    max_hr: Option<f64>,
    avg_cadence: Option<f64>,
}

/// How far past the cleaned track the device's distance must run before the
/// cleaned one replaces it: the device filters its fixes and the track is
/// chords, so the two differ by a little on any ride. Capped, so a long
/// ride's percents can't hide a teleport's kilometres.
const DEVICE_OVERCOUNT_SHARE: f64 = 0.03;
const DEVICE_OVERCOUNT_MIN_M: f64 = 300.0;
const DEVICE_OVERCOUNT_MAX_M: f64 = 1_000.0;
/// The share of that overcount the dropped fixes must account for: a
/// device far ahead of the chords across a jammed hour (an unnamed wheel, a
/// watch's accelerometer) is right, whatever one small spike did.
const DEVICE_OVERCOUNT_EXPLAINED: f64 = 0.5;

/// The headline figures a GPS cleaning replaces (#256). Without a speed
/// sensor the device measured distance and speed with the very fixes the
/// cleaning threw out — a teleport is kilometres in its distance — so when
/// its distance runs well past the cleaned track's and the dropped fixes
/// are why, the cleaned figures win. A file without a summary (GPX) only
/// ever had the sum of its fixes, so the cleaned sum always wins. With a
/// sensor, or a multisport file whose legs carry the device's distances,
/// the device's distance stands; a dropped speed sample still moves the
/// maximum.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct GpsOverride {
    pub distance_m: Option<f64>,
    pub avg_speed_mps: Option<f64>,
    /// `Some` replaces the maximum — `Some(None)` when no speed is left.
    pub max_speed_mps: Option<Option<f64>>,
}

pub(crate) fn gps_override(
    cleaning: &GpsCleaning,
    speed_from_sensor: bool,
    multisport: bool,
    device_distance_m: Option<f64>,
    raw_distance_m: Option<f64>,
    metrics: &ComputedMetrics,
    duration_s: Option<f64>,
) -> GpsOverride {
    let replaced = match (device_distance_m, metrics.distance_m) {
        (None, _) => true,
        (Some(device), Some(cleaned)) => {
            let overcount = device - cleaned;
            let dropped = raw_distance_m.unwrap_or(cleaned) - cleaned;
            overcount > (DEVICE_OVERCOUNT_SHARE * cleaned).clamp(DEVICE_OVERCOUNT_MIN_M, DEVICE_OVERCOUNT_MAX_M)
                && dropped >= DEVICE_OVERCOUNT_EXPLAINED * overcount
        }
        (Some(_), None) => false,
    };
    let distance_m = if cleaning.fixes.is_empty() || speed_from_sensor || multisport || !replaced {
        None
    } else {
        metrics.distance_m
    };
    let avg_speed_mps = match (distance_m, duration_s) {
        (Some(d), Some(t)) if t > 0.0 => Some(d / t),
        _ => None,
    };
    let max_speed_mps = (!cleaning.speeds.is_empty()).then_some(metrics.max_speed_mps);
    GpsOverride { distance_m, avg_speed_mps, max_speed_mps }
}

/// Bring a file's laps in line with the figures a GPS cleaning replaced:
/// the device's lap distances and maximums hold the same teleports. A lap
/// runs from its start to the next lap's; a jump across a gap between fixes
/// counts for the lap it lands in, as on the distance axis. A lap without a
/// start keeps the device's figures. The file in the vault still has them.
fn recount_laps(
    laps: &mut [crate::models::lap::Lap],
    tps: &[crate::models::trackpoint::TrackPoint],
    distance: bool,
    speed: bool,
) {
    if !distance && !speed {
        return;
    }
    let parse = |s: &Option<String>| s.as_deref().and_then(db::trackpoints::parse_time_seconds);
    // (time, cumulative distance, speed) of every timed row.
    let mut rows = Vec::with_capacity(tps.len());
    let (mut cum, mut prev): (f64, Option<(f64, f64)>) = (0.0, None);
    for tp in tps {
        if let (Some(lat), Some(lon)) = (tp.lat, tp.lon) {
            if let Some((plat, plon)) = prev {
                cum += haversine_m(plat, plon, lat, lon);
            }
            prev = Some((lat, lon));
        }
        if let Some(t) = parse(&tp.t) {
            rows.push((t, cum, tp.speed_mps));
        }
    }
    let starts: Vec<Option<f64>> = laps.iter().map(|l| parse(&l.start_time)).collect();
    for (k, lap) in laps.iter_mut().enumerate() {
        let Some(from) = starts[k] else { continue };
        let to = starts.get(k + 1).copied().flatten().unwrap_or(f64::INFINITY);
        let inside: Vec<_> = rows.iter().filter(|r| r.0 >= from && r.0 < to).collect();
        let Some(end) = inside.last() else { continue };
        if distance {
            let before = rows.iter().rev().find(|r| r.0 < from).map_or(0.0, |r| r.1);
            let d = end.1 - before;
            lap.total_distance_m = Some(d);
            lap.avg_speed_mps = match lap.total_timer_time_s {
                Some(t) if t > 0.0 => Some(d / t),
                _ => None,
            };
        }
        if speed {
            lap.max_speed_mps = inside.iter().filter_map(|r| r.2).fold(None, |m: Option<f64>, v| {
                Some(m.map_or(v, |x| x.max(v)))
            });
        }
    }
}

pub(crate) fn compute_metrics(trackpoints: &[crate::models::trackpoint::TrackPoint]) -> ComputedMetrics {
    if trackpoints.is_empty() {
        return ComputedMetrics {
            distance_m: None,
            duration_s: None,
            elev_gain_m: None,
            elev_loss_m: None,
            avg_speed_mps: None,
            max_speed_mps: None,
            avg_hr: None,
            max_hr: None,
            avg_cadence: None,
        };
    }

    // Distance (haversine) from each fix to the previous one, across the
    // points without a fix — the same sum the stored track's cumulative
    // distance makes (`get_trackpoints_columnar`), so the headline figure
    // and the end of the distance axis agree.
    let mut total_distance = 0.0;
    let mut prev_fix: Option<(f64, f64)> = None;
    for tp in trackpoints {
        if let (Some(lat), Some(lon)) = (tp.lat, tp.lon) {
            if let Some((plat, plon)) = prev_fix {
                total_distance += haversine_m(plat, plon, lat, lon);
            }
            prev_fix = Some((lat, lon));
        }
    }

    // Elevation gain/loss (#411): one rule for every source without totals.
    let climb = crate::elevation::climb(&altitudes(trackpoints));

    // Speed
    let speeds: Vec<f64> = trackpoints.iter().filter_map(|tp| tp.speed_mps).collect();
    let max_speed = speeds.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
    let avg_speed = if !speeds.is_empty() {
        Some(speeds.iter().sum::<f64>() / speeds.len() as f64)
    } else if total_distance > 0.0 {
        // Fallback: compute from distance and duration
        None
    } else {
        None
    };

    // HR
    let hrs: Vec<f64> = trackpoints
        .iter()
        .filter_map(|tp| tp.hr.filter(|v| *v > 0).map(|v| v as f64))
        .collect();
    let avg_hr = if !hrs.is_empty() {
        Some(hrs.iter().sum::<f64>() / hrs.len() as f64)
    } else {
        None
    };
    let max_hr = hrs.iter().cloned().fold(None, |max, v| {
        Some(max.map_or(v, |m: f64| m.max(v)))
    });

    // Cadence
    let cads: Vec<f64> = trackpoints
        .iter()
        .filter_map(|tp| tp.cadence.map(|v| v as f64))
        .collect();
    let avg_cadence = if !cads.is_empty() {
        Some(cads.iter().sum::<f64>() / cads.len() as f64)
    } else {
        None
    };

    // Duration from first to last timestamp
    let duration_s = compute_duration(trackpoints);

    ComputedMetrics {
        distance_m: Some(total_distance),
        duration_s,
        elev_gain_m: climb.map(|c| c.0),
        elev_loss_m: climb.map(|c| c.1),
        avg_speed_mps: avg_speed,
        max_speed_mps: if max_speed.is_finite() {
            Some(max_speed)
        } else {
            None
        },
        avg_hr,
        max_hr,
        avg_cadence,
    }
}

/// The altitudes of `points`, in track order, the points without one left out.
fn altitudes(points: &[crate::models::trackpoint::TrackPoint]) -> Vec<f64> {
    points.iter().filter_map(|tp| tp.altitude_m).collect()
}

/// Where a simulated course's jumps (#261) cut `points` into stretches that
/// count alone, as on the distance axis: None for any other sport, or for a
/// course without a jump.
fn jump_cuts(points: &[crate::models::trackpoint::TrackPoint], sport: &str) -> Option<Vec<usize>> {
    if !crate::models::activity::has_simulated_course(sport) {
        return None;
    }
    let jumps = gps_clean::teleported_points(points);
    if jumps.is_empty() {
        return None;
    }
    Some(std::iter::once(0).chain(jumps).chain(std::iter::once(points.len())).collect())
}

/// The gain and loss of `points` by `rule`, a simulated course's stretches
/// summed (see [`jump_cuts`]). The import counts by [`crate::elevation::climb`];
/// the #411 backfill also counts by the old rules, to recognise what they stored.
pub(crate) fn elevation_of_sport(
    points: &[crate::models::trackpoint::TrackPoint],
    sport: &str,
    rule: fn(&[f64]) -> Option<(f64, f64)>,
) -> Option<(f64, f64)> {
    match jump_cuts(points, sport) {
        None => rule(&altitudes(points)),
        Some(cuts) => cuts
            .windows(2)
            .filter_map(|w| rule(&altitudes(&points[w[0]..w[1]])))
            .reduce(|a, b| (a.0 + b.0, a.1 + b.1)),
    }
}

/// Two stored figures the same, to the precision a REAL keeps a sum.
fn same_figure(stored: Option<f64>, counted: Option<f64>) -> bool {
    matches!((stored, counted), (Some(a), Some(b)) if (a - b).abs() < 0.01)
}

/// A figure in whole metres: a device's total, as a FIT session carries it.
/// The old rule's sums are fractions; a whole one is left to be a device's.
fn whole_metres(v: Option<f64>) -> bool {
    v.is_some_and(|x| x.fract() == 0.0)
}

/// The points the elevation recount reads: time and place (for a simulated
/// course's jumps) and altitude, in track order — not the whole row.
fn climb_points(conn: &rusqlite::Connection, activity_id: &str) -> Result<Vec<crate::models::trackpoint::TrackPoint>, String> {
    let mut stmt = conn
        .prepare_cached("SELECT t, lat, lon, altitude_m FROM trackpoint WHERE activity_id = ?1 ORDER BY id ASC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([activity_id], |r| {
            Ok(crate::models::trackpoint::TrackPoint {
                activity_id: activity_id.to_string(),
                t: r.get(0)?,
                lat: r.get(1)?,
                lon: r.get(2)?,
                altitude_m: r.get(3)?,
                ..Default::default()
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

/// #411, once: elevation counted by the rule before it (each one-second step
/// under 0.5 m dropped) is counted again by [`crate::elevation::climb`]. By
/// where the figure came from:
/// - a GPX or TCX file carries no totals: always counted again, 0 included;
/// - a ride the app recorded on a trainer (its FIT carried none before #411):
///   always counted again;
/// - another FIT: only a figure equal to what the old rule gives for the
///   activity's own track, and not in whole metres (a device's total is);
/// - anything else is left.
///
/// A merged leg that changed carries its container along. One transaction.
/// Returns how many activities changed.
pub(crate) fn recount_elevation(conn: &rusqlite::Connection) -> Result<usize, String> {
    type Row = (String, String, Option<f64>, Option<f64>, Option<String>, Option<String>);
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let rows: Vec<Row> = {
        let mut stmt = tx
            .prepare(
                "SELECT a.id, a.sport_type, a.elev_gain_m, a.elev_loss_m, a.source_device,
                        (SELECT r.format FROM raw_file r WHERE r.activity_id = a.id ORDER BY r.rowid LIMIT 1)
                 FROM activity a
                 WHERE a.elev_gain_m IS NOT NULL OR a.elev_loss_m IS NOT NULL",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    };
    let mut changed = 0;
    for (id, sport, gain, loss, device, format) in rows {
        let always = match format.as_deref().map(str::to_ascii_lowercase).as_deref() {
            Some("gpx" | "tcx") => true,
            Some("fit") => device.as_deref() == Some(crate::trainer::fit::PRODUCT_NAME),
            _ => continue,
        };
        // A FIT whose figures are a device's whole metres has nothing to read.
        if !always && (gain.is_none() || whole_metres(gain)) && (loss.is_none() || whole_metres(loss)) {
            continue;
        }
        let points = climb_points(&tx, &id)?;
        let Some(new) = elevation_of_sport(&points, &sport, crate::elevation::climb) else {
            continue;
        };
        let (next_gain, next_loss) = if always {
            (Some(new.0), Some(new.1))
        } else {
            let old = elevation_of_sport(&points, &sport, crate::elevation::legacy::import_climb);
            let replace = |stored: Option<f64>, counted: Option<f64>, fresh: f64| {
                if !whole_metres(stored) && same_figure(stored, counted) { Some(fresh) } else { stored }
            };
            (replace(gain, old.map(|o| o.0), new.0), replace(loss, old.map(|o| o.1), new.1))
        };
        if next_gain != gain || next_loss != loss {
            tx.execute(
                "UPDATE activity SET elev_gain_m = ?1, elev_loss_m = ?2 WHERE id = ?3",
                rusqlite::params![next_gain, next_loss, id],
            )
            .map_err(|e| e.to_string())?;
            changed += 1;
        }
    }
    // Every merged leg's row and container follow its gain: those changed
    // now, and any an earlier run changed without them.
    let legs: Vec<String> = {
        let mut stmt = tx.prepare("SELECT id FROM activity WHERE parent_id IS NOT NULL").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |r| r.get(0)).map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    };
    for leg in legs {
        crate::db::multisport_legs::refresh_merged_leg_climb(&tx, &leg).map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(changed)
}

/// [`compute_metrics`], with a simulated course's jumps (#261) left out of the
/// distance and the climbing: each stretch between two jumps counts alone, as
/// on the distance axis.
fn metrics_of_sport(points: &[crate::models::trackpoint::TrackPoint], sport: &str) -> ComputedMetrics {
    let mut metrics = compute_metrics(points);
    let Some(cuts) = jump_cuts(points, sport) else {
        return metrics;
    };
    metrics.distance_m =
        cuts.windows(2).filter_map(|w| compute_metrics(&points[w[0]..w[1]]).distance_m).reduce(|a, b| a + b);
    let climb = elevation_of_sport(points, sport, crate::elevation::climb);
    metrics.elev_gain_m = climb.map(|c| c.0);
    metrics.elev_loss_m = climb.map(|c| c.1);
    metrics
}

/// The duration stored on an activity: the session's timer time (what the
/// device counted, pauses excluded), else the session's elapsed time (TCX
/// carries only that, and its TotalTimeSeconds is already active time), else
/// the trackpoint span.
fn preferred_duration_s(
    sm: Option<&crate::parser::SessionMetrics>,
    computed: Option<f64>,
) -> Option<f64> {
    sm.and_then(|s| s.total_timer_time_s.or(s.total_elapsed_time_s)).or(computed)
}

fn compute_duration(trackpoints: &[crate::models::trackpoint::TrackPoint]) -> Option<f64> {
    // Find first and last valid timestamps
    let first_ts = trackpoints.iter().find_map(|tp| tp.t.as_ref())?;
    let last_ts = trackpoints.iter().rev().find_map(|tp| tp.t.as_ref())?;

    // Try to parse as ISO 8601 / RFC 3339
    let first = chrono::DateTime::parse_from_rfc3339(first_ts).ok()?;
    let last = chrono::DateTime::parse_from_rfc3339(last_ts).ok()?;

    let duration = (last - first).num_seconds() as f64;
    if duration > 0.0 {
        Some(duration)
    } else {
        None
    }
}

pub(crate) fn haversine_m(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    let r = 6_371_000.0;
    let d_lat = (lat2 - lat1).to_radians();
    let d_lon = (lon2 - lon1).to_radians();
    let a = (d_lat / 2.0).sin().powi(2)
        + lat1.to_radians().cos() * lat2.to_radians().cos() * (d_lon / 2.0).sin().powi(2);
    let c = 2.0 * a.sqrt().asin();
    r * c
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::models::trackpoint::TrackPoint;

    /// The toast's "night included / no night yet" is read back from the
    /// NEWEST day the batch touched, after the recompute — the Recovery
    /// card's own validity test, not a count of what the files carried.
    #[test]
    fn a_batch_reports_whether_its_newest_day_holds_a_night() {
        use crate::parser::monitoring::{ParsedMonitoring, Sample};
        const MIDNIGHT: i64 = 1_788_555_600; // 2026-09-05 00:00 +03:00
        const DAY: i64 = 86_400;
        let hr = |from: i64, to: i64| -> Vec<Sample> {
            (from..to)
                .step_by(60)
                .map(|ts| Sample { ts, value: 55.0, confidence: None })
                .collect()
        };
        let file = |first: i64, last: i64| ParsedMonitoring {
            device_serial: Some("dev1".into()),
            device_product: Some("fenix6x".into()),
            tz_offset_s: 3 * 3600,
            tz_confirmed: true,
            first_ts: Some(first),
            last_ts: Some(last),
            hr: hr(first, last),
            stress: vec![],
            respiration: vec![],
            spo2: vec![],
            rhr: vec![],
            totals: vec![],
            intensity: vec![],
            active_minutes: vec![],
        };
        let run = |conn: &Connection, parsed: &[ParsedMonitoring]| -> ImportResult {
            let mut result = ImportResult::default();
            let mut batch = MonitoringBatch::default();
            for p in parsed {
                let stored = db::monitoring::store(conn, p, None).unwrap();
                let outcome = Ok(ImportOutcome::Monitoring { days: stored.days });
                result.record("m.fit", outcome, &mut batch);
            }
            batch.finish(conn, &mut result).unwrap();
            result
        };

        // The morning file: the night of 05.09 in full → night included.
        let conn = db::test_db();
        let morning = run(&conn, &[file(MIDNIGHT, MIDNIGHT + 11 * 3600)]);
        assert_eq!(morning.monitoring_range.as_ref().map(|r| r.0.as_str()), Some("2026-09-05"));
        assert!(morning.monitoring_night);

        // The file closed at midnight: the evening of 05.09 plus the closing
        // rows of 06.09 — the newest day (06) has no night, even though the
        // batch also touched a day (05) whose night is already stored.
        let evening = run(&conn, &[file(MIDNIGHT + 13 * 3600, MIDNIGHT + DAY + 180)]);
        assert_eq!(evening.monitoring_days, 2);
        assert_eq!(
            evening.monitoring_range,
            Some(("2026-09-05".to_string(), "2026-09-06".to_string()))
        );
        assert!(!evening.monitoring_night, "no night for the newest day yet");

        // A night split by a 03:00 sync: the first half alone is a valid
        // night (180 readings ≥ 120) — and the second drop, which adds
        // nothing to the night, still reports the stored night.
        let conn = db::test_db();
        assert!(run(&conn, &[file(MIDNIGHT + DAY, MIDNIGHT + DAY + 3 * 3600)]).monitoring_night);
        let second_half = file(MIDNIGHT + DAY + 3 * 3600, MIDNIGHT + DAY + 12 * 3600);
        assert!(run(&conn, &[second_half]).monitoring_night);

        // An empty batch says nothing.
        assert!(!ImportResult::default().monitoring_night);
    }

    /// The JSON the frontend AND plugins (`host_import_file`, see
    /// examples/plugins/README.md) read — a published contract, so its
    /// keys are pinned here.
    #[test]
    fn import_result_json_contract() {
        let r = ImportResult {
            imported: 1,
            skipped: 2,
            failed: vec![FailedFile { path: "x.gpx".to_string(), reason: "bad".to_string() }],
            monitoring_files: 3,
            monitoring_days: 1,
            monitoring_range: Some(("2026-09-05".to_string(), "2026-09-05".to_string())),
            monitoring_night: true,
        };
        let json: serde_json::Value = serde_json::from_str(&serde_json::to_string(&r).unwrap()).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "imported": 1,
                "skipped": 2,
                "failed": [{ "path": "x.gpx", "reason": "bad" }],
                "monitoring_files": 3,
                "monitoring_days": 1,
                "monitoring_range": ["2026-09-05", "2026-09-05"],
                "monitoring_night": true
            })
        );
    }

    #[test]
    fn merge_monitoring_carries_every_monitoring_field() {
        let mut result = ImportResult { imported: 2, ..ImportResult::default() };
        let finished = ImportResult {
            monitoring_days: 3,
            monitoring_range: Some(("2026-09-04".into(), "2026-09-06".into())),
            monitoring_night: true,
            ..ImportResult::default()
        };
        result.merge_monitoring(finished);
        assert_eq!(result.imported, 2, "the batch result never touches the activity tally");
        assert_eq!(result.monitoring_days, 3);
        assert_eq!(result.monitoring_range.as_ref().map(|r| r.1.as_str()), Some("2026-09-06"));
        assert!(result.monitoring_night);
    }

    fn full_tp(activity_id: &str, t: &str, lat: f64, power_w: Option<i32>) -> TrackPoint {
        TrackPoint {
            activity_id: activity_id.to_string(),
            t: Some(t.to_string()),
            lat: Some(lat),
            lon: Some(37.62),
            altitude_m: None, speed_mps: None, hr: None, cadence: None, power_w,
            temperature_c: None, vertical_oscillation_mm: None,
            stance_time_ms: None, stance_time_percent: None,
            step_length_mm: None, grade_percent: None,
            left_right_balance: None,
            left_torque_effectiveness: None, right_torque_effectiveness: None,
            left_pedal_smoothness: None, right_pedal_smoothness: None,
        }
    }

    fn seeded_activity(conn: &rusqlite::Connection, id: &str, sport: &str, power: Option<i32>) {
        let a = crate::models::activity::Activity {
            id: id.to_string(),
            start_time: "2025-06-01T08:00:00+00:00".to_string(),
            sport_type: sport.to_string(),
            distance_m: Some(6000.0),
            ..Default::default()
        };
        crate::db::activities::insert_activity(conn, &a).unwrap();
        // ~1 km per 0.009° latitude; 7 points → ~6 km, 5 min apart.
        let tps: Vec<TrackPoint> = (0..7)
            .map(|k| {
                full_tp(
                    id,
                    &format!("2025-06-01T08:{:02}:00+00:00", k * 5),
                    55.0 + 0.009 * k as f64,
                    power,
                )
            })
            .collect();
        crate::db::trackpoints::insert_trackpoints(conn, &tps).unwrap();
    }

    fn best_effort_count(conn: &rusqlite::Connection, id: &str) -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM best_effort WHERE activity_id = ?1",
            [id],
            |r| r.get(0),
        )
        .unwrap()
    }

    /// The analysis entry point drives BOTH features off the stored track:
    /// a run without power keeps its splits (the refactor must not lose the
    /// pre-power-curve behavior), a powered ride gets a curve and no splits,
    /// and a powered run (Stryd) gets both.
    #[test]
    fn analyze_stored_track_branches_per_sport_and_power() {
        let conn = crate::db::test_db();

        seeded_activity(&conn, "run-plain", "run", None);
        analyze_stored_track(&conn, "run-plain", "run", Some(6000.0));
        assert!(best_effort_count(&conn, "run-plain") > 0, "run lost its splits");
        assert!(crate::db::power_curve::get_power_curve(&conn, "run-plain")
            .unwrap()
            .is_empty());

        seeded_activity(&conn, "ride-power", "ride", Some(250));
        analyze_stored_track(&conn, "ride-power", "ride", Some(6000.0));
        assert_eq!(best_effort_count(&conn, "ride-power"), 0, "ride must not get run splits");
        assert!(!crate::db::power_curve::get_power_curve(&conn, "ride-power")
            .unwrap()
            .is_empty());

        seeded_activity(&conn, "run-stryd", "run", Some(300));
        analyze_stored_track(&conn, "run-stryd", "run", Some(6000.0));
        assert!(best_effort_count(&conn, "run-stryd") > 0);
        assert!(!crate::db::power_curve::get_power_curve(&conn, "run-stryd")
            .unwrap()
            .is_empty());
    }

    /// A powered import whose file left the summary out gets it filled on
    /// the way in (#224) — and when the file counted its own power zones,
    /// those stay the only ones: the fill runs after they are stored.
    #[test]
    fn store_zones_then_fill_keeps_the_file_zones_and_fills_the_summary() {
        let conn = crate::db::test_db();
        conn.execute(
            "INSERT INTO activity (id, start_time, sport_type, threshold_power_w)
             VALUES ('edge', '2026-10-10T08:00:00+00:00', 'ride', 250)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO activity (id, start_time, sport_type, duration_s)
             VALUES ('zwift', '2026-10-17T18:00:00+00:00', 'virtual_ride', 120)",
            [],
        )
        .unwrap();
        for i in 0..120 {
            conn.execute(
                "INSERT INTO trackpoint (activity_id, t, power_w) VALUES ('zwift', ?1, 200)",
                [format!("2026-10-17T18:{:02}:{:02}+00:00", i / 60, i % 60)],
            )
            .unwrap();
        }
        let file_zones: Vec<crate::models::time_in_zone::TimeInZone> = (0..7)
            .map(|i| crate::models::time_in_zone::TimeInZone {
                id: None,
                activity_id: "zwift".into(),
                zone_type: "power".into(),
                zone_index: i,
                time_s: if i == 2 { 120.0 } else { 0.0 },
                zone_high_boundary: None,
            })
            .collect();
        store_zones_then_fill(&conn, "zwift", "virtual_ride", &file_zones).unwrap();
        let s = crate::db::activities::power_summary(&conn, "zwift").unwrap().unwrap();
        assert!((s.normalized_power_w.unwrap() - 200.0).abs() < 1e-9);
        assert_eq!(s.threshold_power_w, Some(250.0));
        let power_rows = crate::db::time_in_zones::get_time_in_zones(&conn, "zwift")
            .unwrap()
            .into_iter()
            .filter(|z| z.zone_type == "power")
            .count();
        assert_eq!(power_rows, 7, "the file's seven, not seven more from the borrowed FTP");

        // A file without zones gets them built from the borrowed FTP.
        conn.execute("UPDATE activity SET normalized_power_w = NULL, threshold_power_w = NULL WHERE id = 'zwift'", [])
            .unwrap();
        crate::db::time_in_zones::delete_time_in_zones_of_type(&conn, "zwift", "power").unwrap();
        store_zones_then_fill(&conn, "zwift", "virtual_ride", &[]).unwrap();
        let built = crate::db::time_in_zones::get_time_in_zones(&conn, "zwift").unwrap();
        assert_eq!(built.len(), 7);
        assert!(built.iter().all(|z| z.zone_high_boundary.is_some() || z.zone_index == 6));
    }

    /// A content-duplicate import (same workout from a second source, so a
    /// different hash) stores its raw file LINKED to the matched activity.
    /// An unlinked (NULL) row would survive delete_activity forever: GPS
    /// bytes left in raw/, reimport eternally Skipped.
    #[test]
    fn content_duplicate_import_links_its_raw_file() {
        let conn = crate::db::test_db();
        let tmp = crate::test_support::ScratchDir::new("dup_link");
        let vault = tmp.join("vault");
        fs::create_dir_all(vault.join("raw")).unwrap();

        let gpx = |extra: &str| {
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">
  <trk><name>Dup run</name>{extra}<trkseg>
    <trkpt lat="55.7500" lon="37.6200"><time>2025-06-01T08:00:00Z</time></trkpt>
    <trkpt lat="55.7600" lon="37.6200"><time>2025-06-01T08:10:00Z</time></trkpt>
  </trkseg></trk>
</gpx>"#
            )
        };
        let first = tmp.join("garmin.gpx");
        let second = tmp.join("strava.gpx");
        fs::write(&first, gpx("")).unwrap();
        // Same workout, different bytes (different hash) → content-dup path.
        fs::write(&second, gpx("<desc>exported elsewhere</desc>")).unwrap();

        let r1 = import_single_file(&conn, &vault, first.to_str().unwrap(), None).unwrap();
        assert!(matches!(r1, ImportOutcome::Imported));
        let r2 = import_single_file(&conn, &vault, second.to_str().unwrap(), None).unwrap();
        assert!(matches!(r2, ImportOutcome::Skipped));

        // Both raw rows point at the one activity — none is orphaned.
        let mut stmt = conn
            .prepare("SELECT activity_id FROM raw_file ORDER BY imported_at")
            .unwrap();
        let owners: Vec<Option<String>> = stmt
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(owners.len(), 2);
        let activity_id: String = conn
            .query_row("SELECT id FROM activity", [], |r| r.get(0))
            .unwrap();
        assert!(
            owners.iter().all(|o| o.as_deref() == Some(activity_id.as_str())),
            "every raw row must link to the matched activity, got {:?}",
            owners
        );

    }

    /// Imports are read whole into memory — the size gate must reject
    /// over-limit files before the read, and pass everything under it.
    #[test]
    fn import_size_gate() {
        assert!(ensure_import_size(0).is_ok());
        assert!(ensure_import_size(MAX_IMPORT_BYTES).is_ok());
        let err = ensure_import_size(MAX_IMPORT_BYTES + 1).unwrap_err();
        assert!(err.contains("import limit"), "got: {}", err);
    }

    fn make_tp(activity_id: &str, t: Option<&str>, lat: Option<f64>, lon: Option<f64>, alt: Option<f64>, speed: Option<f64>, hr: Option<i32>) -> TrackPoint {
        TrackPoint {
            activity_id: activity_id.to_string(),
            t: t.map(|s| s.to_string()),
            lat, lon,
            altitude_m: alt,
            speed_mps: speed,
            hr, cadence: None, power_w: None, temperature_c: None,
            vertical_oscillation_mm: None, stance_time_ms: None, stance_time_percent: None,
            step_length_mm: None, grade_percent: None,
            left_right_balance: None, left_torque_effectiveness: None, right_torque_effectiveness: None,
            left_pedal_smoothness: None, right_pedal_smoothness: None,
        }
    }

    #[test]
    fn haversine_zero_distance() {
        let d = haversine_m(55.75, 37.62, 55.75, 37.62);
        assert!(d.abs() < 0.001);
    }

    #[test]
    fn haversine_known_distance() {
        // ~1 degree latitude ≈ 111 km
        let d = haversine_m(0.0, 0.0, 1.0, 0.0);
        assert!((d - 111_195.0).abs() < 500.0);
    }

    #[test]
    fn compute_metrics_empty() {
        let m = compute_metrics(&[]);
        assert!(m.distance_m.is_none());
        assert!(m.duration_s.is_none());
        assert!(m.avg_hr.is_none());
    }

    #[test]
    fn compute_metrics_basic() {
        let tps = vec![
            make_tp("a", Some("2025-06-01T08:00:00+00:00"), Some(55.75), Some(37.62), Some(100.0), Some(3.0), Some(140)),
            make_tp("a", Some("2025-06-01T08:00:10+00:00"), Some(55.7501), Some(37.6201), Some(105.0), Some(3.2), Some(145)),
            make_tp("a", Some("2025-06-01T08:00:20+00:00"), Some(55.7502), Some(37.6202), Some(103.0), Some(2.8), Some(150)),
        ];

        let m = compute_metrics(&tps);
        assert!(m.distance_m.unwrap() > 0.0);
        assert_eq!(m.duration_s, Some(20.0));
        assert!((m.avg_hr.unwrap() - 145.0).abs() < 0.01);
        assert_eq!(m.max_hr, Some(150.0));
        assert!((m.max_speed_mps.unwrap() - 3.2).abs() < 0.01);
    }

    /// A record's 0 bpm is no reading (#224): it neither drags the average
    /// down nor stands for a heart rate when it is all there is.
    #[test]
    fn compute_metrics_skips_a_zero_heart_rate() {
        let tps = vec![
            make_tp("a", Some("2025-06-01T08:00:00+00:00"), None, None, None, None, Some(0)),
            make_tp("a", Some("2025-06-01T08:00:10+00:00"), None, None, None, None, Some(150)),
        ];
        assert_eq!(compute_metrics(&tps).avg_hr, Some(150.0));
        assert_eq!(compute_metrics(&tps[..1]).avg_hr, None);
    }

    /// A paused ride: timer time (4h18m) must win over elapsed (6h38m) — the
    /// stored duration is what the device counted, not wall-clock time.
    #[test]
    fn preferred_duration_timer_beats_elapsed() {
        let sm = crate::parser::SessionMetrics {
            total_timer_time_s: Some(15474.0),
            total_elapsed_time_s: Some(23862.0),
            ..Default::default()
        };
        assert_eq!(preferred_duration_s(Some(&sm), Some(23900.0)), Some(15474.0));
    }

    /// TCX sessions carry only elapsed (its TotalTimeSeconds is active time) —
    /// it must be used when timer time is absent, and the trackpoint span is
    /// the last resort.
    #[test]
    fn preferred_duration_fallbacks() {
        let sm = crate::parser::SessionMetrics {
            total_elapsed_time_s: Some(1800.0),
            ..Default::default()
        };
        assert_eq!(preferred_duration_s(Some(&sm), Some(2000.0)), Some(1800.0));
        let empty = crate::parser::SessionMetrics::default();
        assert_eq!(preferred_duration_s(Some(&empty), Some(2000.0)), Some(2000.0));
        assert_eq!(preferred_duration_s(None, Some(2000.0)), Some(2000.0));
        assert_eq!(preferred_duration_s(None, None), None);
    }

    #[test]
    fn compute_duration_valid() {
        let tps = vec![
            make_tp("a", Some("2025-06-01T08:00:00+00:00"), None, None, None, None, None),
            make_tp("a", Some("2025-06-01T08:30:00+00:00"), None, None, None, None, None),
        ];
        assert_eq!(compute_duration(&tps), Some(1800.0));
    }

    #[test]
    fn compute_duration_no_timestamps() {
        let tps = vec![
            make_tp("a", None, None, None, None, None, None),
        ];
        assert_eq!(compute_duration(&tps), None);
    }

    #[test]
    fn elevation_gain_with_smoothing() {
        // Create trackpoints going steadily up 100m
        let tps: Vec<TrackPoint> = (0..20).map(|i| {
            make_tp("a", None, Some(55.75), Some(37.62), Some(100.0 + i as f64 * 5.0), None, None)
        }).collect();

        let m = compute_metrics(&tps);
        assert!(m.elev_gain_m.unwrap() > 50.0); // should have significant gain
        assert!(m.elev_loss_m.unwrap() < 5.0);  // minimal loss
    }

    /// A slow climb sampled every second counts whole (#411): 330 m, where the
    /// old per-step rule counted next to nothing.
    #[test]
    fn a_slow_climb_counts_whole() {
        let tps: Vec<TrackPoint> = (0..1942)
            .map(|i| make_tp("a", None, Some(36.6), Some(32.0), Some(110.0 + i as f64 * 0.17), None, None))
            .collect();
        let m = compute_metrics(&tps);
        assert!((m.elev_gain_m.unwrap() - 330.0).abs() < 3.0, "{:?}", m.elev_gain_m);
        assert_eq!(m.elev_loss_m, Some(0.0));
    }

    /// The #411 recount, by where a figure came from: GPX and TCX and the
    /// app's own trainer rides always (0 included); another FIT only where
    /// the old rule's figure stands, never a device's whole metres; a merged
    /// leg carries its container along; once is enough.
    #[test]
    fn the_elevation_recount_goes_by_where_a_figure_came_from() {
        use crate::elevation::{climb, legacy};
        let conn = crate::db::test_db();
        let climbing: Vec<f64> = (0..1942).map(|i| 110.0 + i as f64 * 0.17).collect();
        let store = |id: &str, format: &str, device: Option<&str>, gain: Option<f64>, loss: Option<f64>, alts: &[f64]| {
            let a = crate::models::activity::Activity {
                id: id.to_string(),
                start_time: "2026-12-12T10:00:00+00:00".to_string(),
                sport_type: "ride".to_string(),
                elev_gain_m: gain,
                elev_loss_m: loss,
                source_device: device.map(str::to_string),
                ..Default::default()
            };
            crate::db::activities::insert_activity(&conn, &a).unwrap();
            conn.execute(
                "INSERT INTO raw_file (id, activity_id, path_in_vault, format, hash_sha256) VALUES (?1, ?1, 'raw/x', ?2, ?1)",
                rusqlite::params![id, format],
            )
            .unwrap();
            let tps: Vec<TrackPoint> =
                alts.iter().map(|&alt| make_tp(id, None, Some(36.6), Some(32.0), Some(alt), None, None)).collect();
            crate::db::trackpoints::insert_trackpoints(&conn, &tps).unwrap();
        };
        // Up and down, so the old rule has a fractional gain and loss to match.
        let mut bumpy: Vec<f64> = (0..300).map(|i| 100.0 + (i as f64 / 10.0).sin() * 20.0).collect();
        bumpy.extend(climbing.iter().copied());
        let old = legacy::import_climb(&bumpy).unwrap();
        let new = climb(&bumpy).unwrap();
        assert!(old.0.fract() != 0.0 && old.1.fract() != 0.0 && (new.0 - old.0).abs() > 1.0);
        let old_slow = legacy::import_climb(&climbing).unwrap();
        assert_eq!(old_slow.0, 0.0, "the slow climb the old rule made 0");

        // GPX: always, its old 0 included.
        store("gpx", "gpx", None, Some(old_slow.0), Some(0.0), &climbing);
        // TCX: always, whatever its parser stored.
        store("tcx", "TCX", None, Some(12.5), Some(3.0), &bumpy);
        // The app's own trainer ride: always.
        store("sim", "fit", Some("Syzify"), Some(7.0), Some(1.0), &climbing);
        // Another FIT with the old rule's figures: both replaced.
        store("import", "fit", Some("Garmin Edge"), Some(old.0), Some(old.1), &bumpy);
        // A watch's totals, whole metres: left, without reading the track.
        store("watch", "fit", Some("Garmin FR265"), Some(345.0), Some(12.0), &bumpy);
        // A whole-metre figure equal to the old rule's by chance: left.
        // Three points are not averaged: steps of 3 m make the old 6 m whole.
        let whole = vec![10.0, 13.0, 16.0];
        let whole_old = legacy::import_climb(&whole).unwrap();
        assert_eq!(whole_old.0.fract(), 0.0);
        store("chance", "fit", None, Some(whole_old.0), None, &whole);
        // A whole gain beside a fractional loss, both the old rule's: the
        // loss is replaced, the whole gain is left (it may be a device's).
        // Quarter metres keep the arithmetic exact: old gain 6, loss 1.25.
        let mixed = vec![10.0, 10.25, 16.25, 15.0];
        let mixed_old = legacy::import_climb(&mixed).unwrap();
        let mixed_new = climb(&mixed).unwrap();
        assert_eq!(mixed_old, (6.0, 1.25));
        assert_eq!(mixed_new.0, 6.25, "the new rule's gain differs, so keeping it shows");
        store("mixed", "fit", None, Some(mixed_old.0), Some(mixed_old.1), &mixed);
        // A FIT's old 0: left (it may be a device's).
        store("flat", "fit", None, Some(0.0), Some(0.0), &climbing);
        // No track, or a format with nothing to recount: left.
        store("bare", "gpx", None, Some(7.0), None, &[]);
        store("csv", "csv", None, Some(7.5), None, &climbing);

        // "mixed" is touched only in its loss, to the same 1.25: no change.
        assert_eq!(recount_elevation(&conn).unwrap(), 4);
        let figures = |id: &str| -> (Option<f64>, Option<f64>) {
            conn.query_row("SELECT elev_gain_m, elev_loss_m FROM activity WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
        };
        let slow = climb(&climbing).unwrap();
        assert_eq!(figures("gpx"), (Some(slow.0), Some(slow.1)));
        assert!(slow.0 > 300.0);
        assert_eq!(figures("tcx"), (Some(new.0), Some(new.1)));
        assert_eq!(figures("sim"), (Some(slow.0), Some(slow.1)));
        assert_eq!(figures("import"), (Some(new.0), Some(new.1)));
        assert_eq!(figures("watch"), (Some(345.0), Some(12.0)));
        assert_eq!(figures("chance"), (Some(whole_old.0), None));
        assert_eq!(figures("mixed"), (Some(6.0), Some(mixed_new.1)));
        assert_eq!(figures("flat"), (Some(0.0), Some(0.0)));
        assert_eq!(figures("bare"), (Some(7.0), None));
        assert_eq!(figures("csv"), (Some(7.5), None));
        // Once is enough: nothing changes the second time.
        assert_eq!(recount_elevation(&conn).unwrap(), 0);
    }

    /// A merged triathlon leg recounted (#411) carries its container: the
    /// leg's row in the breakdown and the container's summed gain follow.
    #[test]
    fn a_recounted_leg_carries_its_container() {
        let mut conn = crate::db::test_db();
        let climbing: Vec<f64> = (0..1942).map(|i| 110.0 + i as f64 * 0.17).collect();
        for (id, sport, start, alts) in [
            ("swim", "swim", "2026-06-01T08:00:00+00:00", vec![]),
            ("bike", "ride", "2026-06-01T08:40:00+00:00", climbing.clone()),
            ("run", "run", "2026-06-01T10:00:00+00:00", vec![]),
        ] {
            let a = crate::models::activity::Activity {
                id: id.to_string(),
                start_time: start.to_string(),
                sport_type: sport.to_string(),
                distance_m: Some(1000.0),
                duration_s: Some(1800.0),
                elev_gain_m: Some(if id == "bike" { 0.0 } else { 5.0 }),
                ..Default::default()
            };
            crate::db::activities::insert_activity(&conn, &a).unwrap();
            conn.execute(
                "INSERT INTO raw_file (id, activity_id, path_in_vault, format, hash_sha256) VALUES (?1, ?1, 'raw/x', 'gpx', ?1)",
                [id],
            )
            .unwrap();
            let tps: Vec<TrackPoint> =
                alts.iter().map(|&alt| make_tp(id, None, Some(36.6), Some(32.0), Some(alt), None, None)).collect();
            crate::db::trackpoints::insert_trackpoints(&conn, &tps).unwrap();
        }
        let ids = ["swim".to_string(), "bike".to_string(), "run".to_string()];
        crate::db::multisport_legs::merge_into_triathlon(&mut conn, "tri", &ids).unwrap();
        recount_elevation(&conn).unwrap();
        let bike: f64 = conn.query_row("SELECT elev_gain_m FROM activity WHERE id = 'bike'", [], |r| r.get(0)).unwrap();
        assert!(bike > 300.0);
        let leg: f64 = conn
            .query_row("SELECT total_ascent_m FROM multisport_leg WHERE source_activity_id = 'bike'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(leg, bike);
        let container: f64 = conn.query_row("SELECT elev_gain_m FROM activity WHERE id = 'tri'", [], |r| r.get(0)).unwrap();
        assert!((container - (bike + 10.0)).abs() < 1e-9, "{container}");
        // A container an earlier run left behind (its leg changed, not it) is
        // set right too, though no leg changes now.
        conn.execute("UPDATE activity SET elev_gain_m = 999 WHERE id = 'tri'", []).unwrap();
        conn.execute("UPDATE multisport_leg SET total_ascent_m = 1 WHERE source_activity_id = 'bike'", []).unwrap();
        assert_eq!(recount_elevation(&conn).unwrap(), 0);
        let container: f64 = conn.query_row("SELECT elev_gain_m FROM activity WHERE id = 'tri'", [], |r| r.get(0)).unwrap();
        assert!((container - (bike + 10.0)).abs() < 1e-9, "{container}");
        let leg: f64 = conn
            .query_row("SELECT total_ascent_m FROM multisport_leg WHERE source_activity_id = 'bike'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(leg, bike);
    }

    /// A virtual ride with a jump (#261), recorded by the app: recounted
    /// stretch by stretch, the jump's height counting for nothing.
    #[test]
    fn a_recount_leaves_a_jump_out() {
        let conn = crate::db::test_db();
        let a = crate::models::activity::Activity {
            id: "vr".to_string(),
            start_time: "2026-12-12T10:00:00+00:00".to_string(),
            sport_type: "virtual_ride".to_string(),
            elev_gain_m: Some(1.0),
            elev_loss_m: Some(1.0),
            source_device: Some("Syzify".to_string()),
            ..Default::default()
        };
        crate::db::activities::insert_activity(&conn, &a).unwrap();
        conn.execute(
            "INSERT INTO raw_file (id, activity_id, path_in_vault, format, hash_sha256) VALUES ('vr', 'vr', 'raw/x', 'fit', 'vr')",
            [],
        )
        .unwrap();
        // 60 s up 30 m, then a jump 50 km away and 200 m higher, then 60 s up 30 m.
        let tps: Vec<TrackPoint> = (0..120)
            .map(|i| {
                let (lat, base) = if i < 60 { (36.6, 100.0) } else { (37.05, 300.0) };
                let t = format!("2026-12-12T10:{:02}:{:02}+00:00", i / 60, i % 60);
                make_tp("vr", Some(&t), Some(lat), Some(32.0), Some(base + (i % 60) as f64 * 0.5), None, None)
            })
            .collect();
        crate::db::trackpoints::insert_trackpoints(&conn, &tps).unwrap();
        recount_elevation(&conn).unwrap();
        let gain: f64 = conn.query_row("SELECT elev_gain_m FROM activity WHERE id = 'vr'", [], |r| r.get(0)).unwrap();
        // Two climbs of ~29.5 m; with the jump it would be ~260.
        assert!(gain > 50.0 && gain < 70.0, "{gain}");
    }

    #[test]
    fn elevation_loss_computed() {
        // Steadily descending
        let tps: Vec<TrackPoint> = (0..20).map(|i| {
            make_tp("a", None, Some(55.75), Some(37.62), Some(200.0 - i as f64 * 5.0), None, None)
        }).collect();

        let m = compute_metrics(&tps);
        assert!(m.elev_loss_m.unwrap() > 50.0);
        assert!(m.elev_gain_m.unwrap() < 5.0);
    }

    #[test]
    fn compute_metrics_no_speeds_no_hr() {
        let tps = vec![
            make_tp("a", Some("2025-06-01T08:00:00+00:00"), Some(55.75), Some(37.62), None, None, None),
            make_tp("a", Some("2025-06-01T08:00:10+00:00"), Some(55.7501), Some(37.6201), None, None, None),
        ];

        let m = compute_metrics(&tps);
        assert!(m.distance_m.unwrap() > 0.0);
        assert!(m.avg_speed_mps.is_none());
        assert!(m.max_speed_mps.is_none());
        assert!(m.avg_hr.is_none());
        assert!(m.max_hr.is_none());
        assert!(m.elev_gain_m.is_none());
    }

    #[test]
    fn compute_metrics_with_cadence() {
        let mut tp1 = make_tp("a", None, None, None, None, None, None);
        tp1.cadence = Some(170);
        let mut tp2 = make_tp("a", None, None, None, None, None, None);
        tp2.cadence = Some(180);

        let m = compute_metrics(&[tp1, tp2]);
        assert_eq!(m.avg_cadence, Some(175.0));
    }

    fn fresh_vault(name: &str) -> crate::test_support::ScratchDir {
        crate::test_support::ScratchDir::new(name)
    }

    #[test]
    fn import_monitoring_file_stores_samples_and_recomputes_its_day() {
        use crate::parser::fit_builder::monitoring_fixture;
        let conn = crate::db::test_db();
        let vault_dir = fresh_vault("monitoring");
        // An activity pins the device's clock to +03:00 — without one the
        // machine's zone would decide, and under UTC (the CI runner) the
        // fixture's RHR row lands on a second day.
        conn.execute(
            "INSERT INTO activity (id, start_time, sport_type)
             VALUES ('a1', '2026-09-03T07:35:00+03:00', 'ride')",
            [],
        )
        .unwrap();
        let midnight = 1_788_555_600; // 2026-09-05 00:00 +03:00
        let path = vault_dir.join("M9500000.FIT");
        std::fs::write(&path, monitoring_fixture(424242, midnight)).unwrap();
        let paths = [path.to_str().unwrap().to_string()];

        let result = import_files(&conn, &vault_dir, &paths, None, |_, _, _| {});
        assert_eq!((result.imported, result.skipped, result.failed.len()), (0, 0, 0));
        assert_eq!(result.monitoring_files, 1);
        assert_eq!(result.monitoring_days, 1);
        assert_eq!(
            result.monitoring_range,
            Some(("2026-09-05".to_string(), "2026-09-05".to_string()))
        );

        let (kind, activity_id): (String, Option<String>) = conn
            .query_row("SELECT kind, activity_id FROM raw_file", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((kind.as_str(), activity_id), ("monitoring", None));
        let hr: i64 = conn
            .query_row("SELECT COUNT(*) FROM monitoring_sample WHERE kind = 'hr'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(hr, 3);
        let computed: Option<String> = conn
            .query_row("SELECT computed_at FROM monitoring_day", [], |r| r.get(0))
            .unwrap();
        assert!(computed.is_some(), "the batch recompute ran");
        let span: i64 = conn
            .query_row("SELECT COUNT(*) FROM monitoring_raw_file", [], |r| r.get(0))
            .unwrap();
        assert_eq!(span, 1);
        assert!(vault_dir.join("raw").read_dir().unwrap().next().is_some(), "raw file stored");

        // The same file again is a duplicate by hash.
        let again = import_files(&conn, &vault_dir, &paths, None, |_, _, _| {});
        assert_eq!((again.monitoring_files, again.skipped), (0, 1));
        assert_eq!(again.monitoring_range, None);
    }

    fn pin_clock_plus3(conn: &rusqlite::Connection) {
        conn.execute(
            "INSERT INTO activity (id, start_time, sport_type)
             VALUES ('a1', '2026-09-03T07:35:00+03:00', 'ride')",
            [],
        )
        .unwrap();
    }

    #[test]
    fn expand_paths_replaces_folders_with_their_importable_files() {
        let root = fresh_vault("expand_paths");
        let deep = root.join("a").join("b").join("c").join("d");
        std::fs::create_dir_all(&deep).unwrap();
        for (rel, body) in [
            ("ride.FIT", "x"),
            ("run.gpx", "x"),
            ("notes.txt", "x"),
            ("swim.tcx.gz", "x"),
            ("a/walk.fit", "x"),
            ("a/b/hike.gpx", "x"),
            ("a/b/c/too_deep.fit", "x"),
            ("a/b/c/d/way_too_deep.fit", "x"),
        ] {
            std::fs::write(root.join(rel), body).unwrap();
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("ride.FIT"), root.join("link.fit")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&root, root.join("loop")).unwrap();

        let (files, failed) =
            expand_paths(&[root.to_str().unwrap().to_string(), "/some/file.gpx".to_string()]);
        assert!(failed.is_empty());
        let root_s = root.to_str().unwrap();
        let rel: Vec<String> = files
            .iter()
            .map(|f| match f.strip_prefix(root_s) {
                Some(inside) => inside.trim_start_matches('/').to_string(),
                None => f.clone(),
            })
            .collect();
        // Depth 0..2 only, extension-filtered, symlinks skipped, sorted; the
        // plain file path passes through untouched at the end.
        assert_eq!(
            rel,
            vec![
                "a/b/hike.gpx",
                "a/walk.fit",
                "ride.FIT",
                "run.gpx",
                "swim.tcx.gz",
                "/some/file.gpx"
            ]
        );
    }

    /// The watch-folder scan's view of a folder: empty is empty, files are
    /// listed sorted from the root and five levels below (a sync client's
    /// nesting), an unreadable root is an error.
    #[test]
    fn folder_files_lists_sorted_and_treats_empty_as_empty() {
        let root = crate::test_support::ScratchDir::new("folder_files");
        fs::create_dir_all(root.join("a/b/c/d/e/f")).unwrap();
        assert_eq!(folder_files(&root).unwrap(), Vec::<String>::new());
        // Created out of alphabetical order, so the sort has to do something.
        fs::write(root.join("z.FIT"), b"x").unwrap();
        fs::write(root.join("a/b/c/d/e/deep.fit.gz"), b"x").unwrap();
        fs::write(root.join("a/b/c/d/e/f/too-deep.fit"), b"x").unwrap();
        fs::write(root.join("a/notes.txt"), b"x").unwrap();
        fs::write(root.join("0-first.gpx"), b"x").unwrap();
        let found = folder_files(&root).unwrap();
        assert_eq!(
            found,
            vec![
                root.join("0-first.gpx").to_str().unwrap().to_string(),
                root.join("a/b/c/d/e/deep.fit.gz").to_str().unwrap().to_string(),
                root.join("z.FIT").to_str().unwrap().to_string()
            ]
        );
        assert!(folder_files(&root.join("missing")).unwrap_err().starts_with("Failed to read folder"));
    }

    /// The watcher and the scan agree on what is inside a watch folder:
    /// the depth test is the walk's own counting — and a path the roots do
    /// not account for is never dropped.
    #[test]
    fn too_deep_for_walk_matches_the_walk_and_fails_open() {
        let roots = vec![PathBuf::from("/w"), PathBuf::from("/other")];
        let d = WATCH_FOLDER_MAX_DEPTH;
        assert!(!too_deep_for_walk(&roots, Path::new("/w/ride.fit"), d));
        assert!(!too_deep_for_walk(&roots, Path::new("/w/a/b/c/d/e/deep.fit"), d));
        assert!(too_deep_for_walk(&roots, Path::new("/w/a/b/c/d/e/f/too-deep.fit"), d));
        assert!(too_deep_for_walk(&roots, Path::new("/other/a/b/c/d/e/f/too-deep.fit"), d));
        assert!(too_deep_for_walk(&roots, Path::new("/w/ride.fit"), 0));
        // Not under any root as spelled (a symlink resolved on one side, a
        // case difference): kept, never silently lost.
        assert!(!too_deep_for_walk(&roots, Path::new("/private/w/a/b/c/d/e/f/g/deep.fit"), d));
        assert!(!too_deep_for_walk(&roots, Path::new("/W/a/b/c/d/e/f/g/deep.fit"), d));
    }

    /// A subfolder the app cannot read does not take the folder's other
    /// files with it — a volume's root-owned `.Trashes` next to `Activity`.
    #[cfg(unix)]
    #[test]
    fn an_unreadable_subfolder_is_skipped_not_fatal() {
        use std::os::unix::fs::PermissionsExt;
        let root = crate::test_support::ScratchDir::new("unreadable_sub");
        fs::create_dir_all(root.join("Activity")).unwrap();
        fs::create_dir_all(root.join(".Trashes")).unwrap();
        fs::write(root.join("Activity/ride.fit"), b"x").unwrap();
        fs::set_permissions(root.join(".Trashes"), fs::Permissions::from_mode(0o000)).unwrap();
        // root reads anything (a containerised runner): only assert when
        // the lock holds.
        let lock_holds = fs::read_dir(root.join(".Trashes")).is_err();
        let found = folder_files(&root);
        let (files, failed) = expand_paths(&[root.to_str().unwrap().to_string()]);
        fs::set_permissions(root.join(".Trashes"), fs::Permissions::from_mode(0o755)).unwrap();
        if lock_holds {
            assert_eq!(found.unwrap(), vec![root.join("Activity/ride.fit").to_str().unwrap().to_string()]);
            assert_eq!((files.len(), failed.len()), (1, 0));
        }
    }

    #[test]
    fn expand_paths_refuses_a_folder_over_the_file_cap() {
        let root = fresh_vault("expand_cap");
        for i in 0..4 {
            std::fs::write(root.join(format!("{i}.fit")), "x").unwrap();
        }
        let (files, failed) =
            expand_paths_with(&[root.to_str().unwrap().to_string()], 3, 3, 20_000);
        assert!(files.is_empty());
        assert_eq!(failed.len(), 1);
        assert!(failed[0].reason.contains("more than 3 workout files"));
        assert_eq!(failed[0].path, root.to_str().unwrap());
        // An entry cap too: a huge tree is refused, not crawled.
        let (files, failed) =
            expand_paths_with(&[root.to_str().unwrap().to_string()], 3, 3000, 2);
        assert!(files.is_empty());
        assert!(failed[0].reason.contains("too large"));
        // Depth 0 looks at nothing, so the folder reads as empty.
        let (files, failed) =
            expand_paths_with(&[root.to_str().unwrap().to_string()], 0, 3000, 20_000);
        assert!(files.is_empty());
        assert!(failed[0].reason.contains("No workout"));
        // The file cap fires in a subfolder as much as in the root, and the
        // files collected before it are dropped with the folder.
        let nested = fresh_vault("expand_cap_nested");
        std::fs::create_dir_all(nested.join("sub")).unwrap();
        std::fs::write(nested.join("0.fit"), "x").unwrap();
        for i in 0..4 {
            std::fs::write(nested.join("sub").join(format!("{i}.fit")), "x").unwrap();
        }
        let (files, failed) =
            expand_paths_with(&[nested.to_str().unwrap().to_string()], 3, 3, 20_000);
        assert!(files.is_empty());
        assert!(failed[0].reason.contains("more than 3 workout files"));
    }

    #[test]
    fn expand_paths_names_empty_and_unreadable_folders_and_follows_a_root_symlink() {
        let root = fresh_vault("expand_empty");
        std::fs::write(root.join("README.txt"), "x").unwrap();
        let (files, failed) = expand_paths(&[root.to_str().unwrap().to_string()]);
        assert!(files.is_empty());
        assert_eq!(failed[0].reason, "No workout or monitoring files in this folder");
        // A missing path is a file to the expander — it fails later with
        // its own reason (Failed to read file), not here.
        let (files, failed) = expand_paths(&["/nonexistent/folder".to_string()]);
        assert_eq!((files.len(), failed.len()), (1, 0));
        #[cfg(unix)]
        {
            // A symlink TO the dropped folder is the folder.
            let real = fresh_vault("expand_symlink_root");
            std::fs::write(real.join("ride.fit"), "x").unwrap();
            let link_home = crate::test_support::ScratchDir::new("expand_symlink_link");
            let link = link_home.join("link");
            std::os::unix::fs::symlink(&real, &link).unwrap();
            let (files, failed) = expand_paths(&[link.to_str().unwrap().to_string()]);
            assert_eq!((files.len(), failed.len()), (1, 0));
            assert!(files[0].ends_with("ride.fit"));
            // An unreadable folder reports the OS error instead of silence.
            use std::os::unix::fs::PermissionsExt;
            let locked = fresh_vault("expand_locked");
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
            // root reads anything — the check is meaningless there (a
            // containerised runner), so only assert when the lock holds.
            let lock_holds = std::fs::read_dir(&locked).is_err();
            let (files, failed) = expand_paths(&[locked.to_str().unwrap().to_string()]);
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();
            if lock_holds {
                assert!(files.is_empty());
                assert!(
                    failed[0].reason.starts_with("Failed to read folder"),
                    "{}",
                    failed[0].reason
                );
            }
        }
    }

    #[test]
    fn a_dropped_folder_of_monitor_files_imports_them_all() {
        use crate::parser::fit_builder::monitoring_fixture;
        let conn = crate::db::test_db();
        let vault_dir = fresh_vault("folder_drop");
        pin_clock_plus3(&conn);
        let folder = vault_dir.join("Monitor");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("M9400000.FIT"), monitoring_fixture(1, 1_788_469_200)).unwrap();
        std::fs::write(folder.join("M9500000.FIT"), monitoring_fixture(2, 1_788_555_600)).unwrap();
        std::fs::write(folder.join("README.txt"), "not a fit").unwrap();
        let result = import_files(
            &conn,
            &vault_dir,
            &[folder.to_str().unwrap().to_string()],
            None,
            |_, _, _| {},
        );
        assert_eq!(
            (result.monitoring_files, result.monitoring_days, result.failed.len()),
            (2, 2, 0)
        );
        assert_eq!(
            result.monitoring_range,
            Some(("2026-09-04".to_string(), "2026-09-05".to_string()))
        );
    }

    /// A batch's end lends FTPs once an activity came in (#224): a sync
    /// fetches the newest ride first, and the older ride that should lend
    /// to it arrives later in the same batch. Nothing came in, nothing to do.
    #[test]
    fn a_batch_with_activities_lends_ftps_at_its_end() {
        let conn = crate::db::test_db();
        conn.execute_batch(
            "INSERT INTO activity (id, start_time, sport_type, normalized_power_w)
               VALUES ('zwift', '2026-10-17T18:00:00+00:00', 'virtual_ride', 200);
             INSERT INTO activity (id, start_time, sport_type, threshold_power_w)
               VALUES ('edge', '2026-10-10T08:00:00+00:00', 'ride', 250);",
        )
        .unwrap();
        let ftp = || -> Option<f64> {
            conn.query_row("SELECT threshold_power_w FROM activity WHERE id = 'zwift'", [], |r| r.get(0)).unwrap()
        };
        let mut result = ImportResult::default();

        let mut batch = MonitoringBatch::default();
        result.record("skipped.fit", Ok(ImportOutcome::Skipped), &mut batch);
        assert!(batch.is_empty());
        batch.finish(&conn, &mut result).unwrap();
        assert_eq!(ftp(), None, "no activity came in");

        let mut batch = MonitoringBatch::default();
        result.record("edge.fit", Ok(ImportOutcome::Imported), &mut batch);
        assert!(!batch.is_empty());
        batch.finish(&conn, &mut result).unwrap();
        assert_eq!(ftp(), Some(250.0));
        assert_eq!(result.monitoring_days, 0, "no Monitor day touched");
    }

    /// Lending is no reason to fail an import whose files are in.
    #[test]
    fn a_failed_lend_does_not_fail_the_batch() {
        let conn = crate::db::test_db();
        conn.execute_batch("PRAGMA foreign_keys = OFF; ALTER TABLE activity RENAME TO activity_gone;").unwrap();
        let batch = MonitoringBatch { activities: true, ..Default::default() };
        assert!(batch.finish(&conn, &mut ImportResult::default()).is_ok());
    }

    #[test]
    fn two_monitor_files_of_one_day_recompute_that_day_once() {
        use crate::parser::fit_builder::monitoring_fixture;
        let conn = crate::db::test_db();
        let vault_dir = fresh_vault("monitoring_batch");
        pin_clock_plus3(&conn);
        let midnight = 1_788_555_600;
        // Two files of the same day from two serials (different hashes).
        let a = vault_dir.join("M9500000.FIT");
        let b = vault_dir.join("M95D3745.FIT");
        std::fs::write(&a, monitoring_fixture(1, midnight)).unwrap();
        std::fs::write(&b, monitoring_fixture(2, midnight)).unwrap();
        let paths = [a.to_str().unwrap().to_string(), b.to_str().unwrap().to_string()];
        let result = import_files(&conn, &vault_dir, &paths, None, |_, _, _| {});
        assert_eq!((result.monitoring_files, result.monitoring_days), (2, 1));
        let computed: Vec<String> = {
            let mut stmt = conn.prepare("SELECT computed_at FROM monitoring_day").unwrap();
            let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
            rows.map(|r| r.unwrap()).collect()
        };
        assert_eq!(computed.len(), 1, "one day row, aggregated once at the end of the batch");
    }

    #[test]
    fn monitor_files_are_encrypted_under_the_activities_key() {
        use crate::parser::fit_builder::monitoring_fixture;
        let conn = crate::db::test_db();
        let vault_dir = fresh_vault("monitoring_enc");
        pin_clock_plus3(&conn);
        let path = vault_dir.join("M9500000.FIT");
        std::fs::write(&path, monitoring_fixture(424242, 1_788_555_600)).unwrap();
        let key = crate::crypto::derive_key("test-monitoring-enc", &[42u8; 32]);
        let result = import_files(
            &conn,
            &vault_dir,
            &[path.to_str().unwrap().to_string()],
            Some(&key),
            |_, _, _| {},
        );
        assert_eq!(result.monitoring_files, 1);
        let stored: String = conn
            .query_row("SELECT path_in_vault FROM raw_file", [], |r| r.get(0))
            .unwrap();
        assert!(stored.ends_with(".enc"), "{stored}");
        assert!(vault_dir.join(&stored).exists());
        let hr: i64 = conn
            .query_row("SELECT COUNT(*) FROM monitoring_sample WHERE kind = 'hr'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(hr, 3, "readings come from the plaintext bytes before encryption");
    }

    #[test]
    fn a_gzipped_monitor_file_takes_the_monitoring_path() {
        use crate::parser::fit_builder::monitoring_fixture;
        use flate2::write::GzEncoder;
        use flate2::Compression;
        use std::io::Write;
        let conn = crate::db::test_db();
        let vault_dir = fresh_vault("monitoring_gz");
        pin_clock_plus3(&conn);
        let path = vault_dir.join("M9500000.FIT.gz");
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(&monitoring_fixture(424242, 1_788_555_600)).unwrap();
        std::fs::write(&path, enc.finish().unwrap()).unwrap();
        let result = import_files(
            &conn,
            &vault_dir,
            &[path.to_str().unwrap().to_string()],
            None,
            |_, _, _| {},
        );
        assert_eq!((result.monitoring_files, result.failed.len()), (1, 0));
    }

    #[test]
    fn a_failed_store_leaves_no_raw_file_row_or_file_behind() {
        use crate::parser::fit_builder::monitoring_fixture;
        let conn = crate::db::test_db();
        let vault_dir = fresh_vault("monitoring_store_fail");
        // Make the readings unstorable; the raw_file row and the file must
        // not survive, or the hash would block a re-import forever.
        conn.execute_batch("DROP TABLE monitoring_sample").unwrap();
        let path = vault_dir.join("M9500000.FIT");
        std::fs::write(&path, monitoring_fixture(424242, 1_788_555_600)).unwrap();
        let result =
            import_files(
                &conn,
                &vault_dir,
                &[path.to_str().unwrap().to_string()],
                None,
                |_, _, _| {},
            );
        assert_eq!(result.failed.len(), 1);
        assert!(result.failed[0].reason.contains("Failed to store monitoring data"));
        let raw: i64 = conn.query_row("SELECT COUNT(*) FROM raw_file", [], |r| r.get(0)).unwrap();
        assert_eq!(raw, 0);
        assert!(vault_dir.join("raw").read_dir().map(|mut d| d.next().is_none()).unwrap_or(true));
    }

    #[test]
    fn empty_monitoring_file_is_skipped_not_failed_and_leaves_nothing_behind() {
        use crate::parser::fit_builder::empty_monitoring_fixture;
        let conn = crate::db::test_db();
        let vault_dir = fresh_vault("monitoring_empty");
        let path = vault_dir.join("M9400000.FIT");
        std::fs::write(&path, empty_monitoring_fixture(1, 1_788_469_200)).unwrap();
        let result =
            import_files(&conn, &vault_dir, &[path.to_str().unwrap().to_string()], None, |_, _, _| {});
        assert_eq!((result.skipped, result.monitoring_files, result.failed.len()), (1, 0, 0));
        let raw: i64 = conn.query_row("SELECT COUNT(*) FROM raw_file", [], |r| r.get(0)).unwrap();
        assert_eq!(raw, 0, "nothing stored, so a later non-empty copy is not blocked");
    }

    #[test]
    fn a_fit_file_of_another_type_is_refused_with_its_type() {
        use crate::parser::fit_builder::settings_fixture;
        let conn = crate::db::test_db();
        let vault_dir = fresh_vault("settings_fit");
        let path = vault_dir.join("SETTINGS.FIT");
        std::fs::write(&path, settings_fixture(1, 1_788_469_200)).unwrap();
        let result =
            import_files(&conn, &vault_dir, &[path.to_str().unwrap().to_string()], None, |_, _, _| {});
        assert_eq!(result.failed.len(), 1);
        assert!(result.failed[0].reason.contains("FIT type: settings"), "{}", result.failed[0].reason);
    }

    #[test]
    fn monitoring_takes_the_nearest_activitys_offset() {
        use crate::parser::fit_builder::monitoring_fixture;
        let conn = crate::db::test_db();
        let vault_dir = fresh_vault("monitoring_tz");
        // An activity two days earlier at +03:00 pins the device's clock.
        conn.execute(
            "INSERT INTO activity (id, start_time, sport_type) VALUES ('a1', '2026-09-03T07:35:00+03:00', 'ride')",
            [],
        )
        .unwrap();
        let midnight = 1_788_555_600; // 2026-09-05 00:00 +03:00
        let path = vault_dir.join("M9500000.FIT");
        std::fs::write(&path, monitoring_fixture(424242, midnight)).unwrap();
        let result =
            import_files(&conn, &vault_dir, &[path.to_str().unwrap().to_string()], None, |_, _, _| {});
        assert_eq!(result.monitoring_range, Some(("2026-09-05".to_string(), "2026-09-05".to_string())));
        let (tz, confirmed): (i32, i64) = conn
            .query_row("SELECT tz_offset_s, tz_confirmed FROM monitoring_day", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((tz, confirmed), (3 * 3600, 1));
    }

    /// The gear step on what a FIT file carries (no FIT fixture is checked
    /// in; the keys are what `parser::fit` yields): keys stored, a rule
    /// beats the default, a multisport whole stores its keys and gets no gear.
    #[test]
    fn assign_gear_keeps_the_keys_and_takes_a_rule_before_the_default() {
        use crate::models::gear::{GearInput, GearKind, GearRule, GearRuleKind};
        use crate::parser::SensorInfo;
        let conn = crate::db::test_db();
        let mut road = GearInput {
            kind: GearKind::Bike,
            name: "Road".into(),
            brand: None,
            model: None,
            purchased_at: None,
            initial_distance_m: 0.0,
            distance_limit_m: None,
            weight_kg: None,
            notes: None,
            default_for: vec!["ride".into()],
            rules: vec![],
        };
        let road_id = crate::db::gear::insert(&conn, &road).unwrap().id;
        road.name = "MTB".into();
        road.default_for = vec![];
        road.rules = vec![GearRule { kind: GearRuleKind::SensorSerial, value: "777".into() }];
        let mtb_id = crate::db::gear::insert(&conn, &road).unwrap().id;
        for id in ["a", "b", "c"] {
            conn.execute(
                "INSERT INTO activity (id, start_time, sport_type) VALUES (?1, '2026-01-01T08:00:00+03:00', 'ride')",
                [id],
            )
            .unwrap();
        }
        let pedals = SensorInfo { serial: "777".into(), device_type: Some("bike_power".into()), manufacturer: None, product: None };

        // Keys stored, the sensor rule wins over the ride default.
        assert_eq!(assign_gear(&conn, "a", Some("ROAD"), &[pedals.clone()], false, "ride", "2026-01-01").unwrap().as_deref(), Some(mtb_id.as_str()));
        let profile: Option<String> = conn.query_row("SELECT profile_name FROM activity WHERE id = 'a'", [], |r| r.get(0)).unwrap();
        assert_eq!(profile.as_deref(), Some("ROAD"));
        assert_eq!(crate::db::activity_sensors::serials_of(&conn, "a").unwrap(), vec!["777"]);
        // No keys: the default.
        assert_eq!(assign_gear(&conn, "b", None, &[], false, "ride", "2026-01-01").unwrap().as_deref(), Some(road_id.as_str()));
        let none: Option<String> = conn.query_row("SELECT profile_name FROM activity WHERE id = 'b'", [], |r| r.get(0)).unwrap();
        assert_eq!(none, None);
        // A multisport whole keeps its keys but carries no gear.
        assert_eq!(assign_gear(&conn, "c", Some("Tri"), &[pedals], true, "triathlon", "2026-01-01").unwrap(), None);
        assert_eq!(crate::db::gear::gear_of_activity(&conn, "c").unwrap(), None);
        assert_eq!(crate::db::activity_sensors::serials_of(&conn, "c").unwrap(), vec!["777"]);
    }

    #[test]
    fn import_gpx_file_integration() {
        let conn = crate::db::test_db();
        let vault_dir = crate::test_support::ScratchDir::new("import");

        // Write a sample GPX file
        let gpx_path = vault_dir.join("test_run.gpx");
        std::fs::write(&gpx_path, r#"<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="TestDevice" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>Test Run</name>
    <type>Running</type>
    <trkseg>
      <trkpt lat="55.75" lon="37.62">
        <ele>150.0</ele>
        <time>2025-06-01T08:00:00Z</time>
      </trkpt>
      <trkpt lat="55.7501" lon="37.6201">
        <ele>155.0</ele>
        <time>2025-06-01T08:00:10Z</time>
      </trkpt>
    </trkseg>
  </trk>
</gpx>"#).unwrap();

        let result = import_files(&conn, &vault_dir, &[gpx_path.to_str().unwrap().to_string()], None, |_, _, _| {});
        assert_eq!(result.imported, 1);
        assert_eq!(result.skipped, 0);
        assert!(result.failed.is_empty());

        // Verify activity was created
        let activities = crate::db::activities::get_activities(&conn, &crate::models::activity::ActivityFilters::default()).unwrap();
        assert_eq!(activities.len(), 1);
        assert_eq!(activities[0].sport_type, "run");
        assert_eq!(activities[0].gear_id, None, "no default shoes set up");

        // With default shoes for runs, the next import lands on them.
        let shoes = crate::db::gear::insert(
            &conn,
            &crate::models::gear::GearInput {
                kind: crate::models::gear::GearKind::Shoes,
                name: "Pegasus".into(),
                brand: None,
                model: None,
                purchased_at: None,
                initial_distance_m: 0.0,
                distance_limit_m: None,
                weight_kg: None,
                notes: None,
                default_for: vec!["run".into()],
                rules: vec![],
            },
        )
        .unwrap();
        let second = vault_dir.join("test_run_2.gpx");
        std::fs::write(
            &second,
            std::fs::read_to_string(&gpx_path).unwrap().replace("2025-06-01T08:00", "2025-06-02T08:00"),
        )
        .unwrap();
        let result = import_files(&conn, &vault_dir, &[second.to_str().unwrap().to_string()], None, |_, _, _| {});
        assert_eq!(result.imported, 1);
        let activities = crate::db::activities::get_activities(&conn, &crate::models::activity::ActivityFilters::default()).unwrap();
        let newest = activities.iter().find(|a| a.start_time.starts_with("2025-06-02")).unwrap();
        assert_eq!(newest.gear_id.as_deref(), Some(shoes.id.as_str()));
        let first = activities.iter().find(|a| a.start_time.starts_with("2025-06-01")).unwrap();
        assert_eq!(first.gear_id, None, "an earlier import is not touched");

        // Shoes bought after the run: an archive from before the purchase
        // must not land on them.
        let mut later = crate::models::gear::GearInput {
            kind: crate::models::gear::GearKind::Shoes,
            name: "Pegasus".into(),
            brand: None,
            model: None,
            purchased_at: Some("2025-07-01".into()),
            initial_distance_m: 0.0,
            distance_limit_m: None,
            weight_kg: None,
            notes: None,
            default_for: vec!["run".into()],
            rules: vec![],
        };
        crate::db::gear::update(&conn, &shoes.id, &later).unwrap();
        let third = vault_dir.join("test_run_3.gpx");
        std::fs::write(
            &third,
            std::fs::read_to_string(&gpx_path).unwrap().replace("2025-06-01T08:00", "2025-06-03T08:00"),
        )
        .unwrap();
        assert_eq!(import_files(&conn, &vault_dir, &[third.to_str().unwrap().to_string()], None, |_, _, _| {}).imported, 1);
        let activities = crate::db::activities::get_activities(&conn, &crate::models::activity::ActivityFilters::default()).unwrap();
        let third = activities.iter().find(|a| a.start_time.starts_with("2025-06-03")).unwrap();
        assert_eq!(third.gear_id, None, "bought after the run");
        later.purchased_at = Some("2025-06-01".into());
        crate::db::gear::update(&conn, &shoes.id, &later).unwrap();
        let fourth = vault_dir.join("test_run_4.gpx");
        std::fs::write(
            &fourth,
            std::fs::read_to_string(&gpx_path).unwrap().replace("2025-06-01T08:00", "2025-06-04T08:00"),
        )
        .unwrap();
        assert_eq!(import_files(&conn, &vault_dir, &[fourth.to_str().unwrap().to_string()], None, |_, _, _| {}).imported, 1);
        let activities = crate::db::activities::get_activities(&conn, &crate::models::activity::ActivityFilters::default()).unwrap();
        let fourth = activities.iter().find(|a| a.start_time.starts_with("2025-06-04")).unwrap();
        assert_eq!(fourth.gear_id.as_deref(), Some(shoes.id.as_str()));

        // Verify trackpoints
        let tps = crate::db::trackpoints::get_trackpoints_columnar(&conn, &activities[0].id).unwrap();
        assert_eq!(tps.lat.len(), 2);

        // Verify raw file
        let raws = crate::db::raw_files::get_raw_files_for_activity(&conn, &activities[0].id).unwrap();
        assert_eq!(raws.len(), 1);
        assert_eq!(raws[0].format, "gpx");

    }

    #[test]
    fn import_duplicate_file_skipped_by_hash() {
        let conn = crate::db::test_db();
        let vault_dir = crate::test_support::ScratchDir::new("dedup");

        let gpx_path = vault_dir.join("run.gpx");
        std::fs::write(&gpx_path, r#"<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
  <trk><trkseg>
    <trkpt lat="55.75" lon="37.62"><time>2025-06-01T08:00:00Z</time></trkpt>
  </trkseg></trk>
</gpx>"#).unwrap();

        let paths = vec![gpx_path.to_str().unwrap().to_string()];

        // First import
        let r1 = import_files(&conn, &vault_dir, &paths, None, |_, _, _| {});
        assert_eq!(r1.imported, 1);

        // Second import (same file) — should skip by hash
        let r2 = import_files(&conn, &vault_dir, &paths, None, |_, _, _| {});
        assert_eq!(r2.skipped, 1);
        assert_eq!(r2.imported, 0);

    }

    #[test]
    fn import_tcx_file_integration() {
        let conn = crate::db::test_db();
        let vault_dir = crate::test_support::ScratchDir::new("tcx");

        let tcx_path = vault_dir.join("test_run.tcx");
        std::fs::write(&tcx_path, r#"<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">
  <Activities>
    <Activity Sport="Running">
      <Id>2025-06-01T08:00:00Z</Id>
      <Lap StartTime="2025-06-01T08:00:00Z">
        <TotalTimeSeconds>600</TotalTimeSeconds>
        <Trackpoint>
          <Time>2025-06-01T08:00:00Z</Time>
          <Position><LatitudeDegrees>55.75</LatitudeDegrees><LongitudeDegrees>37.62</LongitudeDegrees></Position>
          <AltitudeMeters>150.0</AltitudeMeters>
          <DistanceMeters>0</DistanceMeters>
          <HeartRateBpm><Value>140</Value></HeartRateBpm>
        </Trackpoint>
        <Trackpoint>
          <Time>2025-06-01T08:00:10Z</Time>
          <Position><LatitudeDegrees>55.7501</LatitudeDegrees><LongitudeDegrees>37.6201</LongitudeDegrees></Position>
          <AltitudeMeters>155.0</AltitudeMeters>
          <DistanceMeters>100</DistanceMeters>
          <HeartRateBpm><Value>150</Value></HeartRateBpm>
        </Trackpoint>
      </Lap>
    </Activity>
  </Activities>
</TrainingCenterDatabase>"#).unwrap();

        let result = import_files(&conn, &vault_dir, &[tcx_path.to_str().unwrap().to_string()], None, |_, _, _| {});
        assert_eq!(result.imported, 1);
        assert!(result.failed.is_empty());

        let activities = crate::db::activities::get_activities(&conn, &crate::models::activity::ActivityFilters::default()).unwrap();
        assert_eq!(activities.len(), 1);
        assert_eq!(activities[0].sport_type, "run");
        // Session metrics from TCX should be populated
        assert!(activities[0].distance_m.is_some());

    }

    #[test]
    fn import_unsupported_extension_fails() {
        let conn = crate::db::test_db();
        let vault_dir = crate::test_support::ScratchDir::new("bad_ext");

        let bad_path = vault_dir.join("data.csv");
        std::fs::write(&bad_path, "not a workout").unwrap();

        let result = import_files(&conn, &vault_dir, &[bad_path.to_str().unwrap().to_string()], None, |_, _, _| {});
        assert_eq!(result.imported, 0);
        assert_eq!(result.failed.len(), 1);
        assert!(result.failed[0].reason.contains("Unsupported format"));

    }

    #[test]
    fn import_nonexistent_file_fails() {
        let conn = crate::db::test_db();
        let vault_dir = crate::test_support::ScratchDir::new("nofile");

        let result = import_files(&conn, &vault_dir, &["/nonexistent/path.gpx".to_string()], None, |_, _, _| {});
        assert_eq!(result.failed.len(), 1);

    }

    #[test]
    fn store_raw_file_creates_dir_and_writes() {
        let vault_dir = crate::test_support::ScratchDir::new("copy");

        let dest = store_raw_file(&vault_dir, b"gpx content", "file-123", "gpx").unwrap();
        assert_eq!(dest, "raw/file-123.gpx");
        assert_eq!(
            std::fs::read(vault_dir.join("raw/file-123.gpx")).unwrap(),
            b"gpx content"
        );

    }

    #[test]
    fn import_with_encryption_creates_enc_file() {
        let conn = crate::db::test_db();
        let vault_dir = crate::test_support::ScratchDir::new("enc_import");

        let gpx_path = vault_dir.join("enc_test.gpx");
        std::fs::write(&gpx_path, r#"<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
  <trk><trkseg>
    <trkpt lat="55.75" lon="37.62"><time>2025-06-01T08:00:00Z</time></trkpt>
    <trkpt lat="55.7501" lon="37.6201"><time>2025-06-01T08:00:10Z</time></trkpt>
  </trkseg></trk>
</gpx>"#).unwrap();

        let key = crate::crypto::derive_key("test-import-enc", &[42u8; 32]);
        let result = import_files(
            &conn,
            &vault_dir,
            &[gpx_path.to_str().unwrap().to_string()],
            Some(&key),
            |_, _, _| {},
        );
        assert_eq!(result.imported, 1);

        // Verify raw_file path ends with .enc
        let activities = crate::db::activities::get_activities(
            &conn,
            &crate::models::activity::ActivityFilters::default(),
        ).unwrap();
        assert_eq!(activities.len(), 1);

        let raws = crate::db::raw_files::get_raw_files_for_activity(&conn, &activities[0].id).unwrap();
        assert_eq!(raws.len(), 1);
        assert!(raws[0].path_in_vault.ends_with(".enc"), "Expected .enc path, got: {}", raws[0].path_in_vault);

        // Verify the file on disk is actually encrypted (not plaintext GPX)
        let enc_file = vault_dir.join(&raws[0].path_in_vault);
        assert!(enc_file.exists());
        let enc_data = std::fs::read(&enc_file).unwrap();
        // Encrypted files start with 12-byte nonce, not XML
        assert!(enc_data.len() > 12);
        assert_ne!(&enc_data[..5], b"<?xml");

    }

    #[test]
    fn enable_disable_encryption_roundtrip() {
        let conn = crate::db::test_db();
        let vault_dir = crate::test_support::ScratchDir::new("enc_roundtrip");
        std::fs::create_dir_all(vault_dir.join("raw")).unwrap();

        // Import a file first (no encryption)
        let gpx_path = vault_dir.join("roundtrip.gpx");
        let gpx_content = r#"<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
  <trk><trkseg>
    <trkpt lat="55.75" lon="37.62"><time>2025-07-01T10:00:00Z</time></trkpt>
  </trkseg></trk>
</gpx>"#;
        std::fs::write(&gpx_path, gpx_content).unwrap();
        let r = import_files(&conn, &vault_dir, &[gpx_path.to_str().unwrap().to_string()], None, |_, _, _| {});
        assert_eq!(r.imported, 1);

        // Get the raw file path
        let activities = crate::db::activities::get_activities(
            &conn,
            &crate::models::activity::ActivityFilters::default(),
        ).unwrap();
        let raws = crate::db::raw_files::get_raw_files_for_activity(&conn, &activities[0].id).unwrap();
        let original_path = raws[0].path_in_vault.clone();
        assert!(!original_path.ends_with(".enc"));
        assert!(vault_dir.join(&original_path).exists());

        // Enable encryption — the per-file callback pairs each rename with
        // its DB row update, exactly like the enable_encryption command.
        let salt = crate::crypto::generate_salt();
        let key = crate::crypto::derive_key("roundtrip-pw", &salt);
        let count = crate::crypto::encrypt_all_raw_files(&key, &vault_dir, &mut |old_p, new_p| {
            crate::db::raw_files::update_path(&conn, old_p, new_p).map_err(|e| e.to_string())
        })
        .unwrap();
        assert_eq!(count, 1);

        // Verify .enc files
        let raws = crate::db::raw_files::get_raw_files_for_activity(&conn, &activities[0].id).unwrap();
        assert!(raws[0].path_in_vault.ends_with(".enc"));
        assert!(vault_dir.join(&raws[0].path_in_vault).exists());
        assert!(!vault_dir.join(&original_path).exists());

        // Disable encryption (decrypt all)
        let dec_count = crate::crypto::decrypt_all_raw_files(&key, &vault_dir, &mut |old_p, new_p| {
            crate::db::raw_files::update_path(&conn, old_p, new_p).map_err(|e| e.to_string())
        })
        .unwrap();
        assert_eq!(dec_count, 1);

        // Verify restored
        let raws = crate::db::raw_files::get_raw_files_for_activity(&conn, &activities[0].id).unwrap();
        assert!(!raws[0].path_in_vault.ends_with(".enc"));
        assert!(vault_dir.join(&raws[0].path_in_vault).exists());

    }

    /// A zip in memory with the given entries (a name and its bytes).
    fn zip_of(entries: &[(&str, &[u8])]) -> Vec<u8> {
        use std::io::Write;
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options: zip::write::FileOptions<'static, ()> = zip::write::FileOptions::default();
            for (name, bytes) in entries {
                if name.ends_with('/') {
                    writer.add_directory(*name, options).unwrap();
                } else {
                    writer.start_file(*name, options).unwrap();
                    writer.write_all(bytes).unwrap();
                }
            }
            writer.finish().unwrap();
        }
        cursor.into_inner()
    }

    const ZIP_GPX: &str = r#"<?xml version="1.0"?><gpx version="1.1" creator="t" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg><trkpt lat="55.75" lon="37.62"><time>2025-07-01T08:00:00Z</time></trkpt><trkpt lat="55.7501" lon="37.6201"><time>2025-07-01T08:00:10Z</time></trkpt></trkseg></trk></gpx>"#;

    fn archive_result(
        conn: &Connection,
        vault: &Path,
        name: &str,
        bytes: &[u8],
        limits: ArchiveLimits,
    ) -> (ImportResult, MonitoringBatch) {
        let mut result = ImportResult::default();
        let mut batch = MonitoringBatch::default();
        import_archive(conn, vault, name, bytes, None, &mut result, &mut batch, limits);
        (result, batch)
    }

    /// The app's limits with a smaller byte budget.
    fn bytes_limit(bytes: u64) -> ArchiveLimits {
        ArchiveLimits { bytes, ..ArchiveLimits::default() }
    }

    /// A zip of DEFLATE entries in which the declared UNCOMPRESSED size of
    /// `lie` bytes is patched to 0 in the local and central headers — the
    /// lie a crafted archive tells: the reader inflates the (honest)
    /// compressed bytes to whatever they hold, past what was declared.
    fn zip_lying_about_size(entries: &[(&str, &[u8])], lie: usize) -> Vec<u8> {
        use std::io::Write;
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut cursor);
            let o: zip::write::FileOptions<'static, ()> = zip::write::FileOptions::default();
            for (name, bytes) in entries {
                w.start_file(*name, o).unwrap();
                w.write_all(bytes).unwrap();
            }
            w.finish().unwrap();
        }
        let mut zip = cursor.into_inner();
        let size = (lie as u32).to_le_bytes();
        let mut patched = 0;
        let mut i = 0;
        while i + 4 <= zip.len() {
            if zip[i..i + 4] == size {
                zip[i..i + 4].copy_from_slice(&[0, 0, 0, 0]);
                patched += 1;
                i += 4;
            } else {
                i += 1;
            }
        }
        assert_eq!(patched, 2, "the uncompressed size in the local and the central header, nothing else");
        zip
    }

    #[test]
    fn a_zip_imports_each_entry_like_a_file_of_its_own_and_dedups_by_entry() {
        use crate::parser::fit_builder::monitoring_fixture;
        let conn = crate::db::test_db();
        let vault = fresh_vault("zip");
        let midnight = 1_788_555_600;
        let zip = zip_of(&[
            ("ride.gpx", ZIP_GPX.as_bytes()),
            ("wellness/", b""),
            ("wellness/M9500000.FIT", &monitoring_fixture(424242, midnight)),
            ("notes.txt", b"hello"),
            ("inner.zip", &zip_of(&[("x.gpx", ZIP_GPX.as_bytes())])),
        ]);
        let (result, batch) = archive_result(&conn, &vault, "12345.zip", &zip, ArchiveLimits::default());
        assert_eq!((result.imported, result.skipped, result.monitoring_files), (1, 0, 1), "{:?}", result.failed);
        // The fixture's day waits in the batch, uncomputed: 2026-09-05 at
        // +03:00, and under UTC (the CI runner) its RHR row lands on the
        // 4th as well — one or two days, never another.
        let days: Vec<String> = batch.days.iter().filter_map(|d| db::monitoring::date_of(*d)).collect();
        assert!(days == ["2026-09-05"] || days == ["2026-09-04", "2026-09-05"], "{days:?}");
        let failed: Vec<(&str, &str)> = result.failed.iter().map(|f| (f.path.as_str(), f.reason.as_str())).collect();
        assert_eq!(failed.len(), 2, "{failed:?}");
        assert_eq!(failed[0].0, "12345.zip/notes.txt");
        assert!(failed[0].1.contains("Unsupported format"), "{failed:?}");
        assert_eq!(failed[1], ("12345.zip/inner.zip", "Nested zips are not expanded"));
        // Entries are the raw files, under the archive's name; the zip is not.
        let paths: Vec<String> = {
            let mut stmt = conn.prepare("SELECT original_path FROM raw_file ORDER BY original_path").unwrap();
            stmt.query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect()
        };
        assert_eq!(paths, ["12345.zip/M9500000.FIT", "12345.zip/ride.gpx"]);

        // The same files in another archive: skipped by hash, per entry.
        let again = zip_of(&[("ride.gpx", ZIP_GPX.as_bytes()), ("M9500000.FIT", &monitoring_fixture(424242, midnight))]);
        let (result, batch) = archive_result(&conn, &vault, "67890.zip", &again, ArchiveLimits::default());
        assert_eq!((result.imported, result.skipped, result.monitoring_files), (0, 2, 0));
        assert!(batch.days.is_empty());
        assert!(result.failed.is_empty());
    }

    /// Entry names go through the plugin's own name gate, unreadable
    /// entries are named as listed, and an archive with nothing importable
    /// says so instead of reporting zeros.
    #[test]
    fn zip_entry_names_are_gated_and_unreadable_entries_named() {
        use std::io::Write;
        let conn = crate::db::test_db();
        let vault = fresh_vault("zip_names");
        let zip = zip_of(&[
            ("dir/", b""),
            ("..", b"x"),
            ("bad\u{1}name.gpx", ZIP_GPX.as_bytes()),
            ("тр.gpx", ZIP_GPX.as_bytes()),
            ("nested/ok.gpx", ZIP_GPX.as_bytes()),
        ]);
        let (r, _) = archive_result(&conn, &vault, "n.zip", &zip, ArchiveLimits::default());
        assert_eq!(r.imported, 1, "{:?}", r.failed);
        let failed: Vec<(&str, &str)> = r.failed.iter().map(|f| (f.path.as_str(), f.reason.as_str())).collect();
        assert_eq!(failed.len(), 3, "{failed:?}");
        assert_eq!(failed[0].0, "n.zip/..");
        assert!(failed[0].1.contains("no file name"), "{failed:?}");
        assert_eq!(failed[1].0, "n.zip/bad?name.gpx", "control characters shown as ?");
        assert!(failed[1].1.starts_with("invalid file name"), "{failed:?}");
        assert_eq!(failed[2].0, "n.zip/??.gpx");
        let paths: Vec<String> = {
            let mut stmt = conn.prepare("SELECT original_path FROM raw_file").unwrap();
            stmt.query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect()
        };
        assert_eq!(paths, ["n.zip/ok.gpx"], "the directory part is dropped");

        // An AES-encrypted entry cannot be opened without a password.
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut cursor);
            let o: zip::write::FileOptions<'static, ()> =
                zip::write::FileOptions::default().with_aes_encryption(zip::AesMode::Aes256, "pw");
            w.start_file("secret.gpx", o).unwrap();
            w.write_all(ZIP_GPX.as_bytes()).unwrap();
            w.finish().unwrap();
        }
        let (r, _) = archive_result(&conn, &vault, "enc.zip", &cursor.into_inner(), ArchiveLimits::default());
        assert_eq!(r.failed.len(), 1, "{:?}", r.failed);
        assert_eq!(r.failed[0].path, "enc.zip/secret.gpx");
        assert!(r.failed[0].reason.starts_with("Unreadable entry"), "{:?}", r.failed);

        // Directories only: not zeros, one failed line.
        let (r, _) = archive_result(&conn, &vault, "dirs.zip", &zip_of(&[("a/", b""), ("b/", b"")]), ArchiveLimits::default());
        assert_eq!(r.failed.iter().map(|f| f.reason.as_str()).collect::<Vec<_>>(), ["Archive holds no importable entries"]);
    }

    #[test]
    fn a_zip_is_bounded_and_a_bad_one_is_one_failed_entry() {
        let conn = crate::db::test_db();
        let vault = fresh_vault("zip_bounds");
        let reasons = |r: &ImportResult| r.failed.iter().map(|f| f.reason.clone()).collect::<Vec<_>>();

        let (r, _) = archive_result(&conn, &vault, "junk.zip", b"not a zip at all", ArchiveLimits::default());
        assert!(reasons(&r)[0].starts_with("Not a zip archive"), "{:?}", r.failed);
        let (r, _) = archive_result(&conn, &vault, "empty.zip", &zip_of(&[]), ArchiveLimits::default());
        assert_eq!(reasons(&r), ["Empty archive"]);
        let one_entry = ArchiveLimits { entries: 1, ..ArchiveLimits::default() };
        let (r, _) = archive_result(&conn, &vault, "many.zip", &zip_of(&[("a.gpx", b"x"), ("b.gpx", b"x")]), one_entry);
        assert_eq!(reasons(&r), ["Archive holds 2 entries — more than the 1 limit"]);

        // Declared size over the cap: refused before reading. Total over the
        // cap: the second entry does not fit after the first.
        let big = vec![b'x'; 3000];
        let (r, _) = archive_result(&conn, &vault, "big.zip", &zip_of(&[("big.gpx", &big)]), bytes_limit(2048));
        assert_eq!(reasons(&r), ["Entry exceeds the 0 MB archive limit"]);
        assert_eq!(r.failed[0].path, "big.zip/big.gpx");
        let (r, _) = archive_result(
            &conn,
            &vault,
            "two.zip",
            &zip_of(&[("one.gpx", ZIP_GPX.as_bytes()), ("two.gpx", ZIP_GPX.as_bytes())]),
            bytes_limit(ZIP_GPX.len() as u64 + 10),
        );
        assert_eq!((r.imported, r.failed.len()), (1, 1), "{:?}", r.failed);
        assert_eq!(r.failed[0].path, "two.zip/two.gpx");

        // A declared size that lies (0 for 3000 bytes) passes the up-front
        // check, the capped read refuses it, and the bytes read are charged:
        // the small honest entry after it does not fit either.
        let bomb = vec![b'x'; 3000];
        let lying = zip_lying_about_size(&[("bomb.gpx", &bomb)], bomb.len());
        let (r, _) = archive_result(&conn, &vault, "liar.zip", &lying, bytes_limit(2048));
        assert_eq!(reasons(&r), ["Entry exceeds the 0 MB archive limit"]);
        let two = zip_lying_about_size(&[("bomb.gpx", &bomb), ("small.gpx", ZIP_GPX.as_bytes())], bomb.len());
        let (r, _) = archive_result(&conn, &vault, "liar2.zip", &two, bytes_limit(2048));
        assert_eq!((r.imported, r.failed.len()), (0, 2), "{:?}", r.failed);
        assert_eq!(r.failed[1].path, "liar2.zip/small.gpx", "the budget was spent by the liar");

        // A corrupt entry (a flipped byte: CRC mismatch) fails on its own and
        // its bytes are charged too.
        let mut corrupt = {
            use std::io::Write;
            let mut cursor = Cursor::new(Vec::new());
            {
                let mut w = zip::ZipWriter::new(&mut cursor);
                let o: zip::write::FileOptions<'static, ()> =
                    zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Stored);
                w.start_file("c.gpx", o).unwrap();
                w.write_all(ZIP_GPX.as_bytes()).unwrap();
                w.finish().unwrap();
            }
            cursor.into_inner()
        };
        let at = corrupt.windows(5).position(|w| w == b"<gpx ").unwrap();
        corrupt[at + 1] = b'G';
        let (r, _) = archive_result(&conn, &vault, "crc.zip", &corrupt, ArchiveLimits::default());
        assert!(reasons(&r)[0].starts_with("Failed to read entry"), "{:?}", r.failed);

        // Out of time: the rest is one failed line, nothing more is read.
        let (r, _) = archive_result(
            &conn,
            &vault,
            "slow.zip",
            &zip_of(&[("a.gpx", ZIP_GPX.as_bytes()), ("b.gpx", ZIP_GPX.as_bytes())]),
            ArchiveLimits { time: Duration::ZERO, ..ArchiveLimits::default() },
        );
        assert_eq!((r.imported, r.failed.len()), (0, 1));
        assert!(r.failed[0].reason.starts_with("2 entries not imported"), "{:?}", r.failed);
    }

    #[test]
    fn import_gz_file_integration() {
        use flate2::write::GzEncoder;
        use flate2::Compression;
        use std::io::Write;

        let conn = crate::db::test_db();
        let vault_dir = crate::test_support::ScratchDir::new("gz");

        let gpx_content = br#"<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>GZ Test Run</name>
    <type>Running</type>
    <trkseg>
      <trkpt lat="55.75" lon="37.62">
        <ele>150.0</ele>
        <time>2025-09-01T08:00:00Z</time>
      </trkpt>
      <trkpt lat="55.7501" lon="37.6201">
        <ele>155.0</ele>
        <time>2025-09-01T08:00:10Z</time>
      </trkpt>
    </trkseg>
  </trk>
</gpx>"#;

        // Compress to .gpx.gz
        let gz_path = vault_dir.join("test_run.gpx.gz");
        let file = std::fs::File::create(&gz_path).unwrap();
        let mut encoder = GzEncoder::new(file, Compression::default());
        encoder.write_all(gpx_content).unwrap();
        encoder.finish().unwrap();

        let result = import_files(
            &conn,
            &vault_dir,
            &[gz_path.to_str().unwrap().to_string()],
            None,
            |_, _, _| {},
        );
        assert_eq!(result.imported, 1);
        assert_eq!(result.skipped, 0);
        assert!(result.failed.is_empty());

        let activities = crate::db::activities::get_activities(
            &conn,
            &crate::models::activity::ActivityFilters::default(),
        )
        .unwrap();
        assert_eq!(activities.len(), 1);
        assert_eq!(activities[0].sport_type, "run");

        // Raw file in vault should be stored as .gpx (decompressed)
        let raws =
            crate::db::raw_files::get_raw_files_for_activity(&conn, &activities[0].id).unwrap();
        assert_eq!(raws.len(), 1);
        assert!(
            raws[0].path_in_vault.ends_with(".gpx"),
            "Expected .gpx, got: {}",
            raws[0].path_in_vault
        );

    }

    #[test]
    fn gz_inner_ext_returns_none_for_regular_file() {
        let result = gz_inner_ext(Path::new("/tmp/test.fit")).unwrap();
        assert!(result.is_none());
    }

    #[test]
    fn gz_inner_ext_extracts_inner_extension() {
        let result = gz_inner_ext(Path::new("/tmp/activity.FIT.gz")).unwrap();
        assert_eq!(result.as_deref(), Some("fit"));
    }

    fn gz_bytes(payload: &[u8]) -> Vec<u8> {
        use flate2::write::GzEncoder;
        use flate2::Compression;
        use std::io::Write;
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(payload).unwrap();
        enc.finish().unwrap()
    }

    #[test]
    fn decompress_gz_roundtrip_within_limit() {
        let payload = b"<gpx>small workout</gpx>";
        let out = decompress_gz(&gz_bytes(payload), 1024).unwrap();
        assert_eq!(out, payload);
    }

    #[test]
    fn decompress_gz_rejects_oversized_output() {
        // A decompression bomb in miniature: 1 KiB of zeros against a 100-byte
        // cap. Must error out, not truncate or allocate unboundedly.
        let bomb = gz_bytes(&[0u8; 1024]);
        let err = decompress_gz(&bomb, 100).unwrap_err();
        assert!(err.contains("exceeds"), "unexpected error: {}", err);
    }

    #[test]
    fn import_oversized_gz_fails_cleanly() {
        // End-to-end: an over-limit .gpx.gz is reported as a failed file and
        // creates no activity.
        let conn = crate::db::test_db();
        let vault_dir = crate::test_support::ScratchDir::new("gz_bomb");

        // 128 MiB of zeros compresses to ~130 KB but blows past the cap.
        let gz_path = vault_dir.join("bomb.gpx.gz");
        std::fs::write(&gz_path, gz_bytes(&vec![0u8; 128 * 1024 * 1024])).unwrap();

        let result = import_files(
            &conn,
            &vault_dir,
            &[gz_path.to_str().unwrap().to_string()],
            None,
            |_, _, _| {},
        );
        assert_eq!(result.imported, 0);
        assert_eq!(result.failed.len(), 1);
        assert!(result.failed[0].reason.contains("exceeds"));

        let activities = crate::db::activities::get_activities(
            &conn,
            &crate::models::activity::ActivityFilters::default(),
        )
        .unwrap();
        assert!(activities.is_empty());

    }

    #[test]
    fn maybe_decompress_gz_rejects_unknown_inner_ext() {
        let scratch = crate::test_support::ScratchDir::new("csv_gz");
        let tmp = scratch.join("test.csv.gz");
        // Write a minimal gzip
        {
            use flate2::write::GzEncoder;
            use flate2::Compression;
            use std::io::Write;
            let f = std::fs::File::create(&tmp).unwrap();
            let mut enc = GzEncoder::new(f, Compression::default());
            enc.write_all(b"not a workout").unwrap();
            enc.finish().unwrap();
        }
        let result = import_files(
            &crate::db::test_db(),
            &scratch,
            &[tmp.to_str().unwrap().to_string()],
            None,
            |_, _, _| {},
        );
        assert_eq!(result.imported, 0);
        assert_eq!(result.failed.len(), 1);
        assert!(result.failed[0].reason.contains("Unsupported format"));
    }

    #[test]
    fn import_empty_fit_file_skipped() {
        let conn = crate::db::test_db();
        let vault_dir = crate::test_support::ScratchDir::new("empty_fit");

        // Minimal valid FIT file header (14 bytes) with no data records
        // This simulates a non-activity FIT file (e.g. Strava settings/segments)
        let fit_path = vault_dir.join("settings.fit");
        let header: [u8; 14] = [14, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, b'.', b'F', b'I', b'T', 0x00, 0x00];
        std::fs::write(&fit_path, header).unwrap();

        let result = import_files(
            &conn,
            &vault_dir,
            &[fit_path.to_str().unwrap().to_string()],
            None,
            |_, _, _| {},
        );
        // Should fail (not a real activity), not create an empty activity
        assert_eq!(result.imported, 0);

        let activities = crate::db::activities::get_activities(
            &conn,
            &crate::models::activity::ActivityFilters::default(),
        ).unwrap();
        assert_eq!(activities.len(), 0);

    }

    use crate::parser::fit_builder::jammed_ride_fixture as jammed_ride;

    fn import_fixture(conn: &Connection, bytes: &[u8]) -> Activity {
        let vault = fresh_vault("gps_clean_import");
        let outcome = import_bytes(conn, &vault, "/rides/jammed.fit", bytes, None).unwrap();
        assert!(matches!(outcome, ImportOutcome::Imported));
        let id: String = conn.query_row("SELECT id FROM activity", [], |r| r.get(0)).unwrap();
        crate::db::activities::get_activity_by_id(conn, &id).unwrap().unwrap()
    }

    #[test]
    fn a_jammed_ride_imports_with_the_cleaned_track_and_figures() {
        let conn = crate::db::test_db();
        let a = import_fixture(&conn, &jammed_ride(&[11]));
        // 4792 m + a 2888 m bridge across the gap + 4792 m; the teleport is gone.
        let d = a.distance_m.unwrap();
        assert!((d - 12_472.0).abs() < 15.0, "distance {d}");
        assert!((a.avg_speed_mps.unwrap() - d / 1559.0).abs() < 1e-6);
        assert_eq!(a.max_speed_mps, Some(8.0));
        let (fixes, fast): (i64, i64) = conn
            .query_row(
                "SELECT COUNT(lat), COUNT(CASE WHEN speed_mps > 25 THEN 1 END) FROM trackpoint WHERE activity_id = ?1",
                [&a.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((fixes, fast), (1200, 0));
        // The stored track's distance axis ends where the headline does.
        let cols = crate::db::trackpoints::get_trackpoints_columnar(&conn, &a.id).unwrap();
        let end = cols.distance_m.iter().rev().find_map(|v| *v).unwrap();
        assert!((end - d).abs() < 1e-6);
    }

    #[test]
    fn a_speed_sensor_keeps_the_device_distance_of_a_jammed_ride() {
        let conn = crate::db::test_db();
        let a = import_fixture(&conn, &jammed_ride(&[11, 123]));
        assert_eq!(a.distance_m, Some(30_000.0));
        assert_eq!(a.max_speed_mps, Some(65.0));
        let fixes: i64 = conn
            .query_row("SELECT COUNT(lat) FROM trackpoint WHERE activity_id = ?1", [&a.id], |r| r.get(0))
            .unwrap();
        assert_eq!(fixes, 1200, "the map still loses the teleport");
    }

    #[test]
    fn the_laps_of_a_jammed_ride_are_recounted_on_import() {
        use crate::parser::fit_builder::jammed_ride_with_laps_fixture;
        let conn = crate::db::test_db();
        let a = import_fixture(&conn, &jammed_ride_with_laps_fixture(&[11], &[(0, 780), (780, 1560)]));
        let laps = crate::db::laps::get_laps(&conn, &a.id).unwrap();
        assert_eq!(laps.len(), 2);
        let sum: f64 = laps.iter().map(|l| l.total_distance_m.unwrap()).sum();
        assert!((sum - a.distance_m.unwrap()).abs() < 1.0, "laps {sum} vs {:?}", a.distance_m);
        assert_eq!(laps[0].max_speed_mps, Some(8.0));
    }

    #[test]
    fn a_speed_sensor_leaves_the_laps_as_the_device_wrote_them() {
        use crate::parser::fit_builder::jammed_ride_with_laps_fixture;
        let conn = crate::db::test_db();
        let a = import_fixture(&conn, &jammed_ride_with_laps_fixture(&[11, 123], &[(0, 780), (780, 1560)]));
        let laps = crate::db::laps::get_laps(&conn, &a.id).unwrap();
        assert_eq!(laps[0].total_distance_m, Some(15_000.0));
        assert_eq!(laps[0].max_speed_mps, Some(65.0));
    }

    #[test]
    fn a_jammed_ride_keeps_what_the_cleaning_replaced() {
        let conn = crate::db::test_db();
        let a = import_fixture(&conn, &jammed_ride(&[11]));
        let (dropped, replaced): (i64, f64) = conn
            .query_row(
                "SELECT (SELECT COUNT(*) FROM gps_dropped WHERE activity_id = ?1), \
                 (SELECT distance_m FROM gps_replaced_figures WHERE activity_id = ?1)",
                [&a.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        // 60 teleported fixes and the 300 jammed seconds' GPS speeds.
        assert_eq!((dropped, replaced), (360, 30_000.0));
        assert!(crate::db::gps_dropped::restore(&conn, &a.id).unwrap());
        let back = crate::db::activities::get_activity_by_id(&conn, &a.id).unwrap().unwrap();
        assert_eq!((back.distance_m, back.max_speed_mps), (Some(30_000.0), Some(65.0)));
    }

    #[test]
    fn a_gpx_with_a_teleport_is_cleaned_and_can_be_put_back() {
        // No session in a GPX: the raw track's own sum is what gets replaced.
        let pts: String = (0..600)
            .map(|k| {
                let (lat, lon) = if k == 300 { (55.0, 37.08) } else { (55.0 + 8.0 * k as f64 / 111_195.0, 37.0) };
                format!(
                    "<trkpt lat=\"{lat:.7}\" lon=\"{lon:.7}\"><time>2026-09-04T08:{:02}:{:02}Z</time></trkpt>",
                    k / 60,
                    k % 60
                )
            })
            .collect();
        let gpx = format!(
            "<?xml version=\"1.0\"?><gpx version=\"1.1\" creator=\"t\" xmlns=\"http://www.topografix.com/GPX/1/1\">\
             <trk><type>cycling</type><trkseg>{pts}</trkseg></trk></gpx>"
        );
        let conn = crate::db::test_db();
        let vault = fresh_vault("gps_clean_gpx");
        let outcome = import_bytes(&conn, &vault, "/rides/spike.gpx", gpx.as_bytes(), None).unwrap();
        assert!(matches!(outcome, ImportOutcome::Imported));
        let id: String = conn.query_row("SELECT id FROM activity", [], |r| r.get(0)).unwrap();
        let d = |c: &Connection| -> f64 {
            c.query_row("SELECT distance_m FROM activity WHERE id = ?1", [&id], |r| r.get(0)).unwrap()
        };
        assert!((d(&conn) - 4_792.0).abs() < 5.0, "cleaned distance {}", d(&conn));
        assert!(crate::db::gps_dropped::restore(&conn, &id).unwrap());
        assert!(d(&conn) > 14_000.0, "the raw sum with the spike's ~10 km is back: {}", d(&conn));
    }

    #[test]
    fn a_simulated_course_with_no_jump_keeps_its_totals() {
        let points: Vec<crate::models::trackpoint::TrackPoint> = (0..60)
            .map(|k| crate::models::trackpoint::TrackPoint {
                t: Some(format!("2026-09-04T08:00:{k:02}Z")),
                lat: Some(55.0 + 8.0 * k as f64 / 111_195.0),
                lon: Some(37.0),
                altitude_m: Some(100.0 + k as f64),
                ..Default::default()
            })
            .collect();
        let (course, road) = (metrics_of_sport(&points, "virtual_ride"), compute_metrics(&points));
        assert!(course.distance_m.is_some_and(|d| d > 400.0));
        assert_eq!(course.distance_m, road.distance_m);
        assert_eq!(course.elev_gain_m, road.elev_gain_m);
        assert_eq!(course.elev_loss_m, road.elev_loss_m);
    }

    #[test]
    fn a_simulated_course_without_a_summary_does_not_count_its_jump() {
        // Flat, but the jump lands 300 m higher, or lower: neither is climbing.
        assert_course_totals(400, "course_jump_up");
        assert_course_totals(-200, "course_jump_down");
    }

    /// A file with no summary: its totals are the sum of its steps.
    fn assert_course_totals(ele_after_jump: i32, tag: &str) {
        let pts: String = (0..60)
            .map(|k| {
                let (lat, ele) = if k >= 30 { (55.5, ele_after_jump) } else { (55.0, 100) };
                let lat = lat + 8.0 * k as f64 / 111_195.0;
                format!(
                    "<trkpt lat=\"{lat:.7}\" lon=\"37.0\"><ele>{ele}</ele>\
                     <time>2026-09-04T08:00:{k:02}Z</time></trkpt>"
                )
            })
            .collect();
        let gpx = format!(
            "<?xml version=\"1.0\"?><gpx version=\"1.1\" creator=\"t\" xmlns=\"http://www.topografix.com/GPX/1/1\">\
             <trk><type>VirtualRide</type><trkseg>{pts}</trkseg></trk></gpx>"
        );
        let conn = crate::db::test_db();
        let vault = fresh_vault(tag);
        let outcome = import_bytes(&conn, &vault, "/rides/course.gpx", gpx.as_bytes(), None).unwrap();
        assert!(matches!(outcome, ImportOutcome::Imported));
        let (sport, d, gain, loss): (String, f64, f64, f64) = conn
            .query_row("SELECT sport_type, distance_m, elev_gain_m, elev_loss_m FROM activity", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .unwrap();
        assert_eq!(sport, "virtual_ride");
        assert!((d - 8.0 * 58.0).abs() < 1.0, "the 58 steps ridden, without the jump: {d}");
        assert_eq!((gain, loss), (0.0, 0.0));
    }

    /// An exported Zwift ride imported again stays a virtual world's (#425),
    /// and a ride the app recorded along a real route stays on the ground.
    #[test]
    fn an_exported_virtual_ride_imports_virtual() {
        let tps: Vec<crate::models::trackpoint::TrackPoint> = (0..60)
            .map(|k| crate::models::trackpoint::TrackPoint {
                activity_id: "src".into(),
                t: Some(format!("2026-09-04T08:00:{k:02}+00:00")),
                lat: Some(-11.6 + 8.0 * k as f64 / 111_195.0),
                lon: Some(166.9),
                ..Default::default()
            })
            .collect();
        for (device, real) in [("Zwift", false), (crate::trainer::fit::PRODUCT_NAME, true)] {
            let activity = crate::models::activity::Activity {
                id: "src".into(),
                start_time: "2026-09-04T08:00:00+00:00".into(),
                sport_type: "virtual_ride".into(),
                source_device: Some(device.into()),
                ..Default::default()
            };
            let gpx = crate::export::gpx_writer::activity_to_gpx(&activity, &tps, true);
            let conn = crate::db::test_db();
            let vault = fresh_vault(&format!("exported_virtual_{real}"));
            let outcome = import_bytes(&conn, &vault, "/rides/back.gpx", gpx.as_bytes(), None).unwrap();
            assert!(matches!(outcome, ImportOutcome::Imported));
            let (sport, creator): (String, Option<String>) = conn
                .query_row("SELECT sport_type, source_device FROM activity", [], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap();
            assert_eq!(sport, "virtual_ride", "{device}");
            assert_eq!(crate::models::activity::on_real_ground(&sport, creator.as_deref()), real, "{device}: {creator:?}");
        }
    }

    #[test]
    fn a_virtual_run_times_its_splits_without_its_jump() {
        // 3 m/s for 40 minutes, jumping 13 km at the halfway mark.
        let pts: String = (0..2400)
            .map(|k: u32| {
                let lat = 55.0 + 3.0 * k as f64 / 111_195.0 + if k >= 1200 { 0.117 } else { 0.0 };
                format!(
                    "<trkpt lat=\"{lat:.7}\" lon=\"37.0\"><time>2026-09-04T08:{:02}:{:02}Z</time></trkpt>",
                    k / 60,
                    k % 60
                )
            })
            .collect();
        let gpx = format!(
            "<?xml version=\"1.0\"?><gpx version=\"1.1\" creator=\"t\" xmlns=\"http://www.topografix.com/GPX/1/1\">\
             <trk><type>VirtualRun</type><trkseg>{pts}</trkseg></trk></gpx>"
        );
        let conn = crate::db::test_db();
        let vault = fresh_vault("course_jump_run");
        let outcome = import_bytes(&conn, &vault, "/runs/course.gpx", gpx.as_bytes(), None).unwrap();
        assert!(matches!(outcome, ImportOutcome::Imported));
        let (_, _, _, seconds) =
            crate::db::best_efforts::fastest_for_distance(&conn, "virtual_run", 5000.0).unwrap().unwrap();
        assert!((seconds - 5000.0 / 3.0).abs() < 5.0, "5 km at 3 m/s, not across the jump: {seconds}");
    }

    #[test]
    fn a_copy_stored_under_the_device_distance_is_still_a_duplicate() {
        // The same ride imported before #256 carries the device's 30 km.
        let conn = crate::db::test_db();
        let a = import_fixture(&conn, &jammed_ride(&[11]));
        conn.execute("UPDATE activity SET distance_m = 30000.0 WHERE id = ?1", [&a.id]).unwrap();
        let vault = fresh_vault("gps_clean_dup");
        // A second file of the same ride (another sensor list = other bytes).
        let outcome = import_bytes(&conn, &vault, "/rides/again.fit", &jammed_ride(&[11, 11]), None).unwrap();
        assert!(matches!(outcome, ImportOutcome::Skipped));
        // And one stored under the cleaned distance is found too.
        conn.execute("UPDATE activity SET distance_m = 12472.0 WHERE id = ?1", [&a.id]).unwrap();
        let third = import_bytes(&conn, &vault, "/rides/third.fit", &jammed_ride(&[11, 11, 11]), None).unwrap();
        assert!(matches!(third, ImportOutcome::Skipped));
    }

    fn metrics(distance_m: f64, max_speed_mps: Option<f64>) -> ComputedMetrics {
        ComputedMetrics {
            distance_m: Some(distance_m),
            duration_s: Some(1000.0),
            elev_gain_m: None,
            elev_loss_m: None,
            avg_speed_mps: None,
            max_speed_mps,
            avg_hr: None,
            max_hr: None,
            avg_cadence: None,
        }
    }

    #[test]
    fn the_cleaned_distance_replaces_the_device_s_only_past_its_noise() {
        let cleaned = GpsCleaning { fixes: vec![5], speeds: vec![], dropped: vec![] };
        let m = metrics(10_000.0, Some(9.0));
        // Raw 24 km: the dropped fixes hold 14 km, more than the device's excess.
        let over = |device: f64, sensor: bool, multisport: bool| {
            gps_override(&cleaned, sensor, multisport, Some(device), Some(24_000.0), &m, Some(1000.0)).distance_m
        };
        // A teleport's kilometres: replaced, and the average follows.
        assert_eq!(over(14_000.0, false, false), Some(10_000.0));
        let o = gps_override(&cleaned, false, false, Some(14_000.0), Some(24_000.0), &m, Some(1000.0));
        assert_eq!(o.avg_speed_mps, Some(10.0));
        // Up to 300 m of difference is noise on a short ride: kept...
        assert_eq!(over(10_300.0, false, false), None);
        // ...and past it, replaced, though 3 % alone would have been 300 m too.
        assert_eq!(over(10_301.0, false, false), Some(10_000.0));
        let short = metrics(5_000.0, None);
        let o = gps_override(&cleaned, false, false, Some(5_250.0), Some(9_000.0), &short, None);
        assert_eq!(o.distance_m, None, "under 300 m though past 3 %");
        // A long ride: 3 % is 4.5 km, but a 3 km teleport still goes.
        let long = metrics(150_000.0, None);
        let o = gps_override(&cleaned, false, false, Some(153_000.0), Some(156_000.0), &long, Some(1000.0));
        assert_eq!(o.distance_m, Some(150_000.0));
        // A device short of the track: kept.
        assert_eq!(over(9_000.0, false, false), None);
        // A speed sensor, or a multisport file's legs: kept.
        assert_eq!(over(14_000.0, true, false), None);
        assert_eq!(over(14_000.0, false, true), None);
        // Nothing dropped: nothing replaced.
        let none = gps_override(&GpsCleaning::default(), false, false, Some(14_000.0), Some(24_000.0), &m, None);
        assert_eq!(none, GpsOverride::default());
    }

    #[test]
    fn a_device_far_ahead_for_another_reason_keeps_its_distance() {
        // An unnamed wheel across 25 jammed minutes: 60 km against 55 km of
        // chords. A 200 m spike's 400 m don't explain the 5 km: it stands.
        let cleaned = GpsCleaning { fixes: vec![5], speeds: vec![], dropped: vec![] };
        let m = metrics(55_000.0, None);
        let o = gps_override(&cleaned, false, false, Some(60_000.0), Some(55_400.0), &m, Some(1000.0));
        assert_eq!(o.distance_m, None);
        // Half of the excess from dropped fixes is enough, a bit less is not.
        let half = gps_override(&cleaned, false, false, Some(60_000.0), Some(57_500.0), &m, None);
        assert_eq!(half.distance_m, Some(55_000.0));
        let under = gps_override(&cleaned, false, false, Some(60_000.0), Some(57_400.0), &m, None);
        assert_eq!(under.distance_m, None);
    }

    #[test]
    fn a_file_without_a_summary_always_takes_the_cleaned_sum() {
        // A GPX's raw sum is no device's figure: a 270 m spike goes with its fix.
        let cleaned = GpsCleaning { fixes: vec![5], speeds: vec![], dropped: vec![] };
        let m = metrics(5_000.0, None);
        let o = gps_override(&cleaned, false, false, None, Some(5_270.0), &m, None);
        assert_eq!(o.distance_m, Some(5_000.0));
    }

    #[test]
    fn dropped_speeds_replace_the_maximum_even_with_none_left() {
        let speeds = GpsCleaning { fixes: vec![5], speeds: vec![5], dropped: vec![] };
        let o = gps_override(&speeds, false, true, None, None, &metrics(1.0, Some(9.0)), None);
        assert_eq!(o.max_speed_mps, Some(Some(9.0)));
        let o = gps_override(&speeds, false, true, None, None, &metrics(1.0, None), None);
        assert_eq!(o.max_speed_mps, Some(None), "the device's 65 m/s must not come back");
    }

    fn lap(start: Option<i64>, timer_s: f64) -> crate::models::lap::Lap {
        crate::models::lap::Lap {
            start_time: start.and_then(|s| chrono::DateTime::from_timestamp(s, 0)).map(|d| d.to_rfc3339()),
            total_timer_time_s: Some(timer_s),
            total_distance_m: Some(30_000.0),
            avg_speed_mps: Some(19.0),
            max_speed_mps: Some(65.0),
            ..Default::default()
        }
    }

    /// 100 s at 8 m/s, the speed column 8, from unix 1000.
    fn even_track() -> Vec<TrackPoint> {
        (0..100)
            .map(|k| {
                let t = chrono::DateTime::from_timestamp(1000 + k, 0).map(|d| d.to_rfc3339());
                let lat = 55.0 + 8.0 * k as f64 / 111_195.0;
                make_tp("a", t.as_deref(), Some(lat), Some(37.0), None, Some(8.0), None)
            })
            .collect()
    }

    #[test]
    fn laps_follow_the_cleaned_track() {
        let mut laps = vec![lap(Some(1000), 50.0), lap(Some(1050), 50.0), lap(None, 50.0)];
        recount_laps(&mut laps, &even_track(), true, true);
        // The first lap's last row is at 49 s, the second picks up the step over.
        assert!((laps[0].total_distance_m.unwrap() - 392.0).abs() < 1.0);
        assert!((laps[1].total_distance_m.unwrap() - 400.0).abs() < 1.0);
        assert!((laps[1].avg_speed_mps.unwrap() - 8.0).abs() < 0.1);
        assert_eq!(laps[0].max_speed_mps, Some(8.0));
        // Without a start it can't be placed: the device's figures stay.
        assert_eq!(laps[2].total_distance_m, Some(30_000.0));
    }

    #[test]
    fn laps_change_only_where_the_figures_did() {
        let mut laps = vec![lap(Some(1000), 100.0)];
        recount_laps(&mut laps, &even_track(), false, false);
        assert_eq!((laps[0].total_distance_m, laps[0].max_speed_mps), (Some(30_000.0), Some(65.0)));
        // A dropped speed moves only the maximum.
        recount_laps(&mut laps, &even_track(), false, true);
        assert_eq!((laps[0].total_distance_m, laps[0].max_speed_mps), (Some(30_000.0), Some(8.0)));
        // A lap past the end of the track has no rows to count.
        let mut late = vec![lap(Some(9000), 100.0)];
        recount_laps(&mut late, &even_track(), true, true);
        assert_eq!(late[0].total_distance_m, Some(30_000.0));
    }

    #[test]
    fn a_clean_ride_keeps_the_device_figures() {
        use crate::parser::fit_builder::{ride_fixture, RidePoint};
        let conn = crate::db::test_db();
        let t0 = 1_788_555_600;
        let pts: Vec<RidePoint> =
            (0..600).map(|k| (t0 + k, Some((55.0 + 8.0 * k as f64 / 111_195.0, 37.0)), 8.0)).collect();
        let a = import_fixture(&conn, &ride_fixture(&pts, 4_850.0, 9.5, &[]));
        assert_eq!(a.distance_m, Some(4_850.0));
        assert_eq!(a.max_speed_mps, Some(9.5));
    }

    /// Smoke: import one real file into a throwaway vault and print the
    /// outcome — `SYZIFY_IMPORT_FILE=/path/x.FIT cargo test --lib smoke_import_real -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn smoke_import_real_file() {
        let Ok(path) = std::env::var("SYZIFY_IMPORT_FILE") else { return };
        let conn = crate::db::test_db();
        let vault_dir = fresh_vault("smoke_import_real");
        let result = import_files(&conn, &vault_dir, &[path], None, |_, _, _| {});
        eprintln!("{result:?}");
    }
}
