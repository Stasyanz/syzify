// The volume monitor runs on macOS and Linux (lib.rs gates the call): it
// polls the directories removable volumes are mounted under. It is still
// compiled elsewhere, so every CI target type-checks it — without
// dead-code noise.
#![cfg_attr(not(any(target_os = "macos", target_os = "linux")), allow(dead_code))]

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager};

use crate::state::AppState;

const POLL_INTERVAL_SECS: u64 = 3;

/// Known device activity paths relative to the volume mount point.
/// Each entry: (volume_name_prefix, sub_paths_to_check)
const DEVICE_PATHS: &[(&str, &[&str])] = &[
    // Activities and the Monitor files behind the recovery index alike. A
    // watch keeps rides in Activity, an Edge bike computer in Activities.
    (
        "GARMIN",
        &[
            "Garmin/Activity",
            "GARMIN/Activity",
            "Garmin/Activities",
            "GARMIN/Activities",
            "Garmin/Monitor",
            "GARMIN/Monitor",
        ],
    ),
    ("ELEMNT", &["activities"]),
    ("COROS", &["Activity"]),
    ("SUUNTO", &["moves"]),
    ("POLAR", &["DATA"]),
];

/// What tells one file or folder from another however its path is spelled.
/// On a device's FAT "Garmin" and "GARMIN" are one folder; macOS says so in
/// the canonical path, Linux only in the file's own identity.
#[cfg(unix)]
pub(crate) fn identity(dir: &Path) -> String {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(dir).map(|m| format!("{}:{}", m.dev(), m.ino())).unwrap_or_else(|_| dir.display().to_string())
}

#[cfg(not(unix))]
pub(crate) fn identity(dir: &Path) -> String {
    std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf()).display().to_string()
}

/// Given a newly mounted volume path, check if it matches any known device
/// and return the workout and monitoring files found under every known
/// folder of it. A folder the walk cannot read is logged, not silently
/// "empty".
fn check_volume_for_workouts(volume_path: &Path) -> Vec<String> {
    let volume_name = match volume_path.file_name().and_then(|n| n.to_str()) {
        Some(name) => name.to_uppercase(),
        None => return Vec::new(),
    };

    let mut files = Vec::new();
    // The spellings differ only in case, and a device's FAT32 (like macOS)
    // is case-insensitive: "Garmin/Activity" and "GARMIN/Activity" are the
    // same folder, walked once.
    let mut walked = HashSet::new();
    for (prefix, sub_paths) in DEVICE_PATHS {
        if !volume_name.starts_with(prefix) {
            continue;
        }
        for sub in *sub_paths {
            let dir = volume_path.join(sub);
            if !dir.is_dir() {
                continue;
            }
            if !walked.insert(identity(&dir)) {
                continue;
            }
            // The pipeline's own bounded walk: a device folder is never
            // large, and the filter stays defined once.
            match crate::import::pipeline::folder_files(&dir) {
                Ok(found) => files.extend(found),
                Err(e) => eprintln!("Volume monitor: cannot read {}: {}", dir.display(), e),
            }
        }
    }
    files
}

/// The directories removable volumes are mounted under: /Volumes on macOS;
/// on Linux the user's own under /run/media (udisks2 on Fedora, Arch,
/// openSUSE) and under /media (Ubuntu, Debian). None without a user name.
fn mount_dirs_for(macos: bool, user: Option<&str>) -> Vec<PathBuf> {
    if macos {
        return vec![PathBuf::from("/Volumes")];
    }
    match user.filter(|u| !u.is_empty()) {
        Some(user) => vec![Path::new("/run/media").join(user), Path::new("/media").join(user)],
        None => Vec::new(),
    }
}

/// The first of the names that is set and not empty.
fn first_set(names: &[Option<String>]) -> Option<String> {
    names.iter().flatten().find(|name| !name.is_empty()).cloned()
}

/// [`mount_dirs_for`] this machine and the user Syzify runs as.
fn mount_dirs() -> Vec<PathBuf> {
    let user = first_set(&[std::env::var("USER").ok(), std::env::var("LOGNAME").ok()]);
    mount_dirs_for(cfg!(target_os = "macos"), user.as_deref())
}

/// The directories directly under `volumes_dir` — the mount points —
/// sorted.
fn volumes_under(volumes_dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    if let Ok(entries) = std::fs::read_dir(volumes_dir) {
        found.extend(entries.flatten().map(|entry| entry.path()).filter(|path| path.is_dir()));
    }
    found.sort();
    found
}

/// The volumes under every one of the directories, each once: where
/// /media/<user> is another name for /run/media/<user>, a volume is known
/// by the first of its paths, the same one at every look.
fn volumes_in(dirs: &[PathBuf]) -> HashSet<PathBuf> {
    let mut seen = HashSet::new();
    dirs.iter().flat_map(|dir| volumes_under(dir)).filter(|vol| seen.insert(identity(vol))).collect()
}

/// The volumes mounted right now.
fn current_volumes() -> HashSet<PathBuf> {
    volumes_in(&mount_dirs())
}

/// The workout files on every device volume mounted right now. The poll
/// loop takes these volumes as already known, so the launch catch-up
/// (#221) is what offers a device plugged in before Syzify started.
pub fn mounted_device_files() -> Vec<String> {
    device_files_in(&mount_dirs())
}

/// [`mounted_device_files`] for any directories of mount points.
fn device_files_in(dirs: &[PathBuf]) -> Vec<String> {
    volumes_in(dirs).iter().flat_map(|vol| check_volume_for_workouts(vol)).collect()
}

/// What a newly mounted volume offers: its device files the vault lacks.
fn files_to_offer(state: &AppState, volume_path: &Path) -> Vec<String> {
    crate::import::catch_up::device_files_not_in_vault(state, check_volume_for_workouts(volume_path))
}

/// The volumes to offer at this look: those that were new at the last look
/// and are still there. A mount point is made before the volume is mounted
/// on it, so a volume seen for the first time may still be an empty folder;
/// a look later it has its files. `known` are the volumes dealt with and
/// still mounted, `fresh` those seen once.
fn settled(known: &mut HashSet<PathBuf>, fresh: &mut HashSet<PathBuf>, now: HashSet<PathBuf>) -> Vec<PathBuf> {
    let mut ready: Vec<PathBuf> = now.iter().filter(|vol| fresh.contains(*vol)).cloned().collect();
    ready.sort();
    known.retain(|vol| now.contains(vol));
    known.extend(ready.iter().cloned());
    *fresh = now.difference(known).cloned().collect();
    ready
}

/// Looks at the mounted volumes every `every` for as long as `go_on` says.
/// When a new volume has settled and matches a known device, emits
/// `watch:files-detected` with the workout files the vault lacks.
fn monitor_volumes<R: tauri::Runtime>(
    app_handle: AppHandle<R>,
    every: Duration,
    volumes: impl Fn() -> HashSet<PathBuf>,
    go_on: impl Fn() -> bool,
) {
    let mut known = volumes();
    let mut fresh = HashSet::new();
    while go_on() {
        std::thread::sleep(every);
        for vol in settled(&mut known, &mut fresh, volumes()) {
            let files = files_to_offer(&app_handle.state::<AppState>(), &vol);
            if !files.is_empty() {
                eprintln!("Volume monitor: detected {} workout files on {}", files.len(), vol.display());
                let _ = app_handle.emit("watch:files-detected", serde_json::json!({ "files": files }));
            }
        }
    }
}

/// Start a background thread that polls the mount directories for new
/// mounts, for as long as the app runs.
pub fn start_volume_monitor<R: tauri::Runtime>(app_handle: AppHandle<R>) {
    let every = Duration::from_secs(POLL_INTERVAL_SECS);
    std::thread::spawn(move || monitor_volumes(app_handle, every, current_volumes, || true));
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A Garmin mount yields its Activity AND Monitor files, each once even
    /// where the two spellings of the folder are one folder (case-insensitive
    /// filesystems); a volume with an unknown name yields nothing.
    #[test]
    fn a_garmin_volume_yields_activity_and_monitor_files() {
        let root = crate::test_support::ScratchDir::new("volumes");
        let garmin = root.join("GARMIN");
        std::fs::create_dir_all(garmin.join("GARMIN/Activity")).unwrap();
        std::fs::create_dir_all(garmin.join("GARMIN/Monitor")).unwrap();
        std::fs::write(garmin.join("GARMIN/Activity/ride.fit"), b"x").unwrap();
        std::fs::write(garmin.join("GARMIN/Monitor/M1.FIT"), b"x").unwrap();
        std::fs::write(garmin.join("GARMIN/Monitor/notes.txt"), b"x").unwrap();
        // Which spelling the paths carry depends on the filesystem's case
        // rules; what matters is each file once.
        let mut found: Vec<String> = check_volume_for_workouts(&garmin).iter().map(|f| f.to_lowercase()).collect();
        found.sort();
        assert_eq!(
            found,
            vec![
                garmin.join("GARMIN/Activity/ride.fit").to_str().unwrap().to_lowercase(),
                garmin.join("GARMIN/Monitor/M1.FIT").to_str().unwrap().to_lowercase()
            ]
        );
        let other = root.join("BACKUP");
        std::fs::create_dir_all(other.join("GARMIN/Activity")).unwrap();
        std::fs::write(other.join("GARMIN/Activity/ride.fit"), b"x").unwrap();
        assert!(check_volume_for_workouts(&other).is_empty());
    }

    /// An Edge bike computer keeps its rides in Garmin/Activities, not the
    /// watch's Activity: the device walk takes both.
    #[test]
    fn an_edge_volume_yields_its_activities() {
        let root = crate::test_support::ScratchDir::new("edge-volume");
        let edge = root.join("GARMIN");
        std::fs::create_dir_all(edge.join("Garmin/Activities")).unwrap();
        std::fs::write(edge.join("Garmin/Activities/2026-10-18-18-31-04.fit"), b"x").unwrap();
        let found: Vec<String> = check_volume_for_workouts(&edge).iter().map(|f| f.to_lowercase()).collect();
        assert_eq!(
            found,
            vec![edge.join("Garmin/Activities/2026-10-18-18-31-04.fit").to_str().unwrap().to_lowercase()]
        );
    }

    /// A plugged-in device offers what the vault lacks, not every ride on it.
    #[test]
    fn a_new_volume_offers_only_what_the_vault_lacks() {
        let root = crate::test_support::ScratchDir::new("offer-volume");
        let edge = root.join("GARMIN");
        let rides = edge.join("Garmin/Activities");
        std::fs::create_dir_all(&rides).unwrap();
        std::fs::write(rides.join("old.fit"), b"old ride").unwrap();
        std::fs::write(rides.join("new.fit"), b"new ride").unwrap();
        let conn = crate::db::test_db();
        let old = crate::import::catch_up::content_hash(&rides.join("old.fit")).unwrap();
        crate::db::raw_files::insert_raw_file(
            &conn,
            &crate::models::raw_file::RawFile {
                id: "rf-old".into(),
                activity_id: None,
                path_in_vault: "raw/old.fit".into(),
                original_path: None,
                format: "fit".into(),
                hash_sha256: old,
                imported_at: String::new(),
                parse_status: "ok".into(),
                failure_reason: None,
            },
        )
        .unwrap();
        let offered: Vec<String> = files_to_offer(&crate::test_support::app_state_on(conn), &edge)
            .iter()
            .map(|f| f.to_lowercase())
            .collect();
        assert_eq!(offered, vec![rides.join("new.fit").to_str().unwrap().to_lowercase()]);
    }

    /// The real mount points: directories only, and none at all (not an
    /// error) where nothing is mounted or the directory does not exist.
    #[test]
    fn current_volumes_lists_directories_or_nothing() {
        assert!(current_volumes().iter().all(|vol| vol.is_dir()));
        assert!(mounted_device_files().iter().all(|file| Path::new(file).is_file()));
    }

    /// Where volumes are mounted (#542): /Volumes on macOS; on Linux the
    /// user's own directory under /run/media and under /media, and nowhere
    /// when the user is not known — never the directory of every user.
    #[test]
    fn mount_dirs_are_the_platforms_own() {
        assert_eq!(mount_dirs_for(true, Some("ann")), vec![PathBuf::from("/Volumes")]);
        assert_eq!(mount_dirs_for(true, None), vec![PathBuf::from("/Volumes")]);
        assert_eq!(
            mount_dirs_for(false, Some("ann")),
            vec![PathBuf::from("/run/media/ann"), PathBuf::from("/media/ann")]
        );
        assert!(mount_dirs_for(false, None).is_empty());
        assert!(mount_dirs_for(false, Some("")).is_empty());
        // The user is USER, or LOGNAME where that one is missing or empty.
        let name = |n: &str| Some(n.to_string());
        assert_eq!(first_set(&[name("ann"), name("bob")]), name("ann"));
        assert_eq!(first_set(&[None, name("bob")]), name("bob"));
        assert_eq!(first_set(&[name(""), name("bob")]), name("bob"));
        assert_eq!(first_set(&[name(""), None]), None);
        let user = first_set(&[std::env::var("USER").ok(), std::env::var("LOGNAME").ok()]);
        assert_eq!(mount_dirs(), mount_dirs_for(cfg!(target_os = "macos"), user.as_deref()));
    }

    /// One folder under two spellings is one folder, a folder that is not
    /// there is itself, and two folders are two.
    #[test]
    fn a_folder_is_known_by_what_it_is_not_how_it_is_spelled() {
        let root = crate::test_support::ScratchDir::new("identity");
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        assert_eq!(identity(&root.join("a")), identity(&root.join("a/b/..")));
        assert_ne!(identity(&root.join("a")), identity(&root.join("a/b")));
        assert_eq!(identity(&root.join("absent")), root.join("absent").display().to_string());
        // A hard link stands in for a FAT folder's other spelling, which
        // only Linux's vfat shows: one file, and no canonical path in common.
        #[cfg(unix)]
        {
            std::fs::write(root.join("a/ride.fit"), b"ride").unwrap();
            std::fs::hard_link(root.join("a/ride.fit"), root.join("linked.fit")).unwrap();
            assert_eq!(identity(&root.join("a/ride.fit")), identity(&root.join("linked.fit")));
        }
    }

    /// The launch catch-up's walk (#221): every device mount point under the
    /// directory, the device's files only; a stray file there is no volume.
    #[test]
    fn device_files_under_walks_every_device_mount() {
        let root = crate::test_support::ScratchDir::new("mounts");
        std::fs::create_dir_all(root.join("GARMIN/Garmin/Activity")).unwrap();
        std::fs::write(root.join("GARMIN/Garmin/Activity/ride.fit"), b"x").unwrap();
        std::fs::create_dir_all(root.join("BACKUP/Garmin/Activity")).unwrap();
        std::fs::write(root.join("BACKUP/Garmin/Activity/old.fit"), b"x").unwrap();
        std::fs::write(root.join("stray.fit"), b"x").unwrap();
        let found: Vec<String> = device_files_in(&[root.to_path_buf()]).iter().map(|f| f.to_lowercase()).collect();
        assert_eq!(found, vec![root.join("GARMIN/Garmin/Activity/ride.fit").to_str().unwrap().to_lowercase()]);
        assert!(device_files_in(&[root.join("absent")]).is_empty());
    }

    /// Every mount directory is looked in (#542): a volume under the
    /// second one is found as one under the first is, and a directory that
    /// is another name for one already looked in adds nothing.
    #[test]
    fn volumes_of_every_mount_directory_are_found_each_once() {
        let root = crate::test_support::ScratchDir::new("mount-dirs");
        let (run_media, media) = (root.join("run-media"), root.join("media"));
        std::fs::create_dir_all(run_media.join("GARMIN/Garmin/Activity")).unwrap();
        std::fs::write(run_media.join("GARMIN/Garmin/Activity/a.fit"), b"a").unwrap();
        std::fs::create_dir_all(media.join("COROS/Activity")).unwrap();
        std::fs::write(media.join("COROS/Activity/b.fit"), b"b").unwrap();
        let dirs = [run_media.clone(), media.clone(), run_media.join("GARMIN").join("..")];
        assert_eq!(volumes_in(&dirs), HashSet::from([run_media.join("GARMIN"), media.join("COROS")]));
        let mut files: Vec<String> = device_files_in(&dirs).iter().map(|f| f.to_lowercase()).collect();
        files.sort();
        assert_eq!(files.len(), 2);
        assert!(files[0].ends_with("/coros/activity/b.fit") && files[1].ends_with("/garmin/garmin/activity/a.fit"));
    }

    /// A volume is offered a look after it was first seen, once; one that
    /// went before that is not, and one that comes back is new again.
    #[test]
    fn a_volume_is_offered_once_it_has_settled() {
        let vol = |name: &str| PathBuf::from("/m").join(name);
        let set = |names: &[&str]| names.iter().map(|n| vol(n)).collect::<HashSet<PathBuf>>();
        let mut known = set(&["disk"]);
        let mut fresh = HashSet::new();
        assert!(settled(&mut known, &mut fresh, set(&["disk", "GARMIN", "EDGE"])).is_empty());
        assert_eq!(settled(&mut known, &mut fresh, set(&["disk", "GARMIN", "EDGE"])), vec![vol("EDGE"), vol("GARMIN")]);
        assert!(settled(&mut known, &mut fresh, set(&["disk", "GARMIN", "EDGE"])).is_empty());
        // Gone at the next look already: never offered.
        assert!(settled(&mut known, &mut fresh, set(&["disk", "GARMIN", "EDGE", "COROS"])).is_empty());
        assert!(settled(&mut known, &mut fresh, set(&["disk", "GARMIN"])).is_empty());
        assert_eq!(known, set(&["disk", "GARMIN"]));
        // Unplugged and plugged in again.
        assert!(settled(&mut known, &mut fresh, set(&["disk", "GARMIN", "EDGE"])).is_empty());
        assert_eq!(settled(&mut known, &mut fresh, set(&["disk", "GARMIN", "EDGE"])), vec![vol("EDGE")]);
    }

    /// The monitor itself: what is mounted when it starts is known, a
    /// device that comes is offered once with its files, an unknown volume
    /// is not, and it stops when told to.
    #[test]
    fn the_monitor_offers_a_device_that_is_plugged_in() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc, Mutex};
        use tauri::Listener;
        let root = crate::test_support::ScratchDir::new("monitor");
        let app = crate::test_support::mock_app_at(&root);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        app.handle().listen("watch:files-detected", move |e| sink.lock().unwrap().push(e.payload().to_string()));
        let mounts = root.join("mounts");
        std::fs::create_dir_all(mounts.join("COROS/Activity")).unwrap();
        std::fs::write(mounts.join("COROS/Activity/before.fit"), b"before").unwrap();

        let on = Arc::new(AtomicBool::new(true));
        let (handle, dirs, go_on) = (app.handle().clone(), vec![mounts.clone()], Arc::clone(&on));
        let monitor = std::thread::spawn(move || {
            monitor_volumes(handle, Duration::from_millis(30), move || volumes_in(&dirs), move || go_on.load(Ordering::SeqCst))
        });
        std::thread::sleep(Duration::from_millis(150));
        assert!(seen.lock().unwrap().is_empty(), "what was mounted at the start is the launch catch-up's");

        std::fs::create_dir_all(mounts.join("BACKUP/Garmin/Activity")).unwrap();
        std::fs::write(mounts.join("BACKUP/Garmin/Activity/x.fit"), b"x").unwrap();
        let aside = root.join("aside");
        std::fs::create_dir_all(aside.join("Garmin/Activity")).unwrap();
        std::fs::write(aside.join("Garmin/Activity/ride.fit"), b"ride").unwrap();
        std::fs::rename(&aside, mounts.join("GARMIN")).unwrap();
        let started = std::time::Instant::now();
        while seen.lock().unwrap().is_empty() && started.elapsed() < Duration::from_secs(10) {
            std::thread::sleep(Duration::from_millis(10));
        }
        std::thread::sleep(Duration::from_millis(150));
        let offered = seen.lock().unwrap().clone();
        assert_eq!(offered.len(), 1, "{offered:?}");
        assert!(offered[0].to_lowercase().contains("/garmin/garmin/activity/ride.fit") && !offered[0].contains("x.fit"));

        on.store(false, Ordering::SeqCst);
        let (done, ended) = std::sync::mpsc::channel();
        std::thread::spawn(move || done.send(monitor.join().is_ok()));
        assert_eq!(ended.recv_timeout(Duration::from_secs(10)), Ok(true));
        // The real one starts and looks at this machine's own mounts.
        start_volume_monitor(app.handle().clone());
    }
}
