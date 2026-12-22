use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter, Manager};

use crate::state::AppState;

const DEBOUNCE_SECS: u64 = 2;

/// How often the watch folders are looked for (#542).
const ROOTS_EVERY: Duration = Duration::from_secs(3);

/// The watch folders that are directories right now.
fn roots_there(paths: &[String]) -> HashSet<String> {
    paths.iter().filter(|p| Path::new(p).is_dir()).cloned().collect()
}

/// What a file is, however its path is spelled: the volume monitor and the
/// folder dialog spell a device's folders in different case, and on Linux
/// a canonical path keeps the spelling it was given.
fn same_file(path: &str) -> String {
    crate::import::volume_monitor::identity(Path::new(path))
}

/// One look at the watch folders (#542). A folder that was not there at
/// the last look and is now — a watch plugged in, a drive mounted — is
/// watched from here on, and its files the vault does not hold are offered
/// as a device's are on plug-in: a mount makes no events for what it
/// brings, and its files keep the time the device wrote them, so neither
/// the watcher nor the launch catch-up's mark would ever report them. A
/// folder that went is let go of, so that coming back it is watched once.
///
/// `alive` is the watcher this look belongs to: once that one is replaced
/// (a folder added or removed in Settings) the look does nothing, and the
/// new watcher's own looks take over. `monitored` lists the files the
/// volume monitor reports on its own when their device is plugged in;
/// those are left to it, or a watch folder on such a device would be
/// offered twice.
fn look_for_roots<R: tauri::Runtime, T>(
    app: &AppHandle<R>,
    paths: &[String],
    there: &mut HashSet<String>,
    alive: &Weak<T>,
    monitored: &dyn Fn() -> Vec<String>,
) {
    let now = roots_there(paths);
    let came: Vec<String> = now.difference(there).cloned().collect();
    let gone: Vec<String> = there.difference(&now).cloned().collect();
    *there = now;
    let state = app.state::<AppState>();
    {
        let mut kept = state.watcher_handle.lock().unwrap();
        if alive.strong_count() == 0 {
            return;
        }
        if let Some(watcher) = kept.as_mut() {
            for root in &gone {
                let _ = watcher.unwatch(Path::new(root));
            }
            for root in &came {
                let dir = Path::new(root);
                let _ = watcher.watch(dir, RecursiveMode::Recursive).map_err(|e| eprintln!("Failed to watch {root}: {e}"));
            }
        }
    }
    if came.is_empty() {
        return;
    }
    let theirs: HashSet<String> = monitored().iter().map(|f| same_file(f)).collect();
    for root in came {
        let walked = crate::import::pipeline::folder_files(Path::new(&root));
        let found = walked.unwrap_or_else(|e| (eprintln!("Cannot read watch folder {root}: {e}"), Vec::new()).1);
        let ours: Vec<String> = found.into_iter().filter(|f| !theirs.contains(&same_file(f))).collect();
        let files = crate::import::catch_up::device_files_not_in_vault(&state, ours);
        if !files.is_empty() {
            let _ = app.emit("watch:files-detected", serde_json::json!({ "files": files }));
        }
    }
}

/// Looks for the watch folders for as long as the watcher they belong to
/// lives: `alive` is one of the references its callback owns.
fn keep_looking_for_roots<R: tauri::Runtime, T>(
    app: AppHandle<R>,
    paths: Vec<String>,
    mut there: HashSet<String>,
    alive: Weak<T>,
    every: Duration,
) {
    loop {
        std::thread::sleep(every);
        if alive.strong_count() == 0 {
            break;
        }
        look_for_roots(&app, &paths, &mut there, &alive, &crate::import::volume_monitor::mounted_device_files);
    }
}

/// Start watching the given folder paths for new workout files.
/// Returns a `RecommendedWatcher` that must be kept alive.
pub fn start_watching<R: tauri::Runtime>(
    app_handle: AppHandle<R>,
    paths: Vec<String>,
) -> Result<RecommendedWatcher, String> {
    start_watching_every(app_handle, paths, ROOTS_EVERY)
}

/// [`start_watching`] with the pause between two looks for the watch
/// folders passed in, so a test does not wait three seconds for one.
fn start_watching_every<R: tauri::Runtime>(
    app_handle: AppHandle<R>,
    paths: Vec<String>,
    every: Duration,
) -> Result<RecommendedWatcher, String> {
    let pending: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
    let last_event: Arc<Mutex<Instant>> = Arc::new(Mutex::new(Instant::now()));
    let recently_flushed: Arc<Mutex<HashMap<String, Instant>>> =
        Arc::new(Mutex::new(HashMap::new()));

    // The flusher holds only weak references: the watcher's callback owns
    // the strong ones, so when the watcher is dropped (restart_watcher, a
    // folder change) the next tick fails to upgrade and the thread ends —
    // not one leaked 500 ms loop per restart.
    let pending_weak = Arc::downgrade(&pending);
    let pending_weak_roots = Arc::downgrade(&pending);
    let last_event_weak = Arc::downgrade(&last_event);
    let recently_flushed_weak = Arc::downgrade(&recently_flushed);
    let app_clone = app_handle.clone();

    // Spawn a debounce flusher thread
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_millis(500));

            let (Some(pending_clone), Some(last_event_clone), Some(recently_flushed_clone)) = (
                pending_weak.upgrade(),
                last_event_weak.upgrade(),
                recently_flushed_weak.upgrade(),
            ) else {
                break;
            };

            let should_flush = {
                let last = last_event_clone.lock().unwrap();
                let p = pending_clone.lock().unwrap();
                !p.is_empty() && last.elapsed() >= Duration::from_secs(DEBOUNCE_SECS)
            };

            if should_flush {
                let files: Vec<String> = {
                    let mut p = pending_clone.lock().unwrap();
                    let drained: Vec<String> = p.drain().collect();
                    drained
                };

                if !files.is_empty() {
                    let now = Instant::now();
                    let mut rf = recently_flushed_clone.lock().unwrap();
                    for f in &files {
                        rf.insert(f.clone(), now);
                    }
                    // Evict entries older than 30 seconds
                    rf.retain(|_, t| t.elapsed() < Duration::from_secs(30));

                    let _ = app_clone.emit("watch:files-detected", serde_json::json!({ "files": files }));
                }
            }
        }
    });

    let pending_ev = Arc::clone(&pending);
    let last_event_ev = Arc::clone(&last_event);
    let recently_flushed_ev = Arc::clone(&recently_flushed);
    // notify recurses without limit; the scan does not. Report only what a
    // scan would find, so the two never disagree about a file's existence.
    // Roots are canonicalised once and the event path per event, so a
    // symlinked or differently-cased spelling of a root still matches;
    // the depth test fails open for anything that still does not.
    let roots: Vec<PathBuf> = paths
        .iter()
        .map(|p| std::fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p)))
        .collect();

    let mut watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
        if let Ok(event) = res {
            match event.kind {
                EventKind::Create(_) | EventKind::Modify(_) => {
                    let mut found_any = false;
                    let rf = recently_flushed_ev.lock().unwrap();
                    for path in &event.paths {
                        if path.is_file()
                            && crate::import::pipeline::is_importable_file(path)
                            && !crate::import::pipeline::too_deep_for_walk(
                                &roots,
                                &std::fs::canonicalize(path).unwrap_or_else(|_| path.clone()),
                                crate::import::pipeline::WATCH_FOLDER_MAX_DEPTH,
                            )
                        {
                            if let Some(s) = path.to_str() {
                                // Skip files that were recently flushed
                                if rf.contains_key(s) {
                                    continue;
                                }
                                let mut p = pending_ev.lock().unwrap();
                                p.insert(s.to_string());
                                found_any = true;
                            }
                        }
                    }
                    if found_any {
                        let mut last = last_event_ev.lock().unwrap();
                        *last = Instant::now();
                    }
                }
                _ => {}
            }
        }
    })
    .map_err(|e| format!("Failed to create watcher: {}", e))?;

    // What is there now is watched; the rest is looked for until it comes.
    let there = roots_there(&paths);
    for root in &there {
        let dir = Path::new(root);
        watcher.watch(dir, RecursiveMode::Recursive).map_err(|e| format!("Failed to watch {root}: {e}"))?;
    }
    std::thread::spawn(move || keep_looking_for_roots(app_handle, paths, there, pending_weak_roots, every));

    Ok(watcher)
}

/// Read current watch folder paths from the database.
pub fn get_watch_paths_from_db<R: tauri::Runtime>(app_handle: &AppHandle<R>) -> Vec<String> {
    let state = app_handle.state::<AppState>();
    let conn = match state.db.lock() {
        Ok(c) => c,
        Err(_) => return Vec::new(),
    };
    let mut stmt = match conn.prepare("SELECT path FROM watch_folder") {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let rows = match stmt.query_map([], |row| row.get::<_, String>(0)) {
        Ok(r) => r,
        Err(_) => return Vec::new(),
    };
    rows.filter_map(|r| r.ok()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{mock_app_at, ScratchDir};
    use tauri::Listener;

    fn offered(app: &tauri::App<tauri::test::MockRuntime>) -> Arc<Mutex<Vec<String>>> {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        app.handle().listen("watch:files-detected", move |e| sink.lock().unwrap().push(e.payload().to_string()));
        seen
    }

    fn none() -> Vec<String> {
        Vec::new()
    }

    fn event(files: &[&Path]) -> String {
        let files: Vec<&str> = files.iter().map(|f| f.to_str().unwrap()).collect();
        serde_json::json!({ "files": files }).to_string()
    }

    /// Waits until `done` says so of what was offered, ten seconds at most.
    fn wait_for(seen: &Arc<Mutex<Vec<String>>>, done: impl Fn(&[String]) -> bool) -> Vec<String> {
        let started = Instant::now();
        while !done(&seen.lock().unwrap()) && started.elapsed() < Duration::from_secs(10) {
            std::thread::sleep(Duration::from_millis(10));
        }
        seen.lock().unwrap().clone()
    }

    /// A watch folder that comes after the watcher started (#542) has its
    /// files offered once; one that was there is left alone, and so is one
    /// that came empty. Gone and back, it is offered again.
    #[test]
    fn a_watch_folder_that_comes_later_has_its_files_offered() {
        let vault = ScratchDir::new("watcher_roots");
        let app = mock_app_at(&vault);
        let seen = offered(&app);
        let here = vault.join("here");
        let device = vault.join("device");
        let empty = vault.join("empty");
        std::fs::create_dir(&here).unwrap();
        std::fs::write(here.join("old.gpx"), "old").unwrap();
        let paths: Vec<String> = [&here, &device, &empty].iter().map(|p| p.to_str().unwrap().to_string()).collect();

        let watcher = notify::recommended_watcher(|_: Result<Event, notify::Error>| {}).unwrap();
        *app.state::<AppState>().watcher_handle.lock().unwrap() = Some(watcher);
        let alive = Arc::new(());
        let weak = Arc::downgrade(&alive);
        let look = |there: &mut HashSet<String>| look_for_roots(app.handle(), &paths, there, &weak, &none);
        let mut there = roots_there(&paths);
        assert_eq!(there, HashSet::from([paths[0].clone()]));

        look(&mut there);
        assert!(seen.lock().unwrap().is_empty(), "nothing came");

        std::fs::create_dir(&device).unwrap();
        std::fs::write(device.join("ride.fit"), "ride").unwrap();
        std::fs::write(device.join("notes.txt"), "not a workout").unwrap();
        std::fs::create_dir(&empty).unwrap();
        look(&mut there);
        look(&mut there);
        let once = event(&[&device.join("ride.fit")]);
        assert_eq!(*seen.lock().unwrap(), vec![once.clone()]);
        assert_eq!(there.len(), 3);

        std::fs::rename(&device, vault.join("unplugged")).unwrap();
        look(&mut there);
        assert_eq!(there.len(), 2);
        std::fs::rename(vault.join("unplugged"), &device).unwrap();
        look(&mut there);
        assert_eq!(*seen.lock().unwrap(), vec![once.clone(), once]);
    }

    /// Without a watcher in the state the files are still offered. What
    /// the volume monitor reports itself is left to it, however the path
    /// is spelled; a watcher that was replaced offers nothing.
    #[test]
    fn a_folder_that_comes_is_offered_once_by_whoever_it_belongs_to() {
        let vault = ScratchDir::new("watcher_roots_whose");
        let app = mock_app_at(&vault);
        let seen = offered(&app);
        let device = vault.join("device");
        let paths = vec![device.to_str().unwrap().to_string()];
        let alive = Arc::new(());
        let weak = Arc::downgrade(&alive);
        std::fs::create_dir(&device).unwrap();
        std::fs::write(device.join("ride.gpx"), "ride").unwrap();
        std::fs::write(device.join("run.gpx"), "run").unwrap();

        // A hard link stands in for a FAT folder's other spelling, which
        // only Linux's vfat shows: one file, and no canonical path in common.
        #[cfg(unix)]
        let other_spelling = {
            std::fs::hard_link(device.join("ride.gpx"), vault.join("linked.gpx")).unwrap();
            vault.join("linked.gpx").to_str().unwrap().to_string()
        };
        #[cfg(not(unix))]
        let other_spelling = device.join("..").join("device").join("ride.gpx").to_str().unwrap().to_string();
        let monitored = move || vec![other_spelling.clone()];
        look_for_roots(app.handle(), &paths, &mut HashSet::new(), &weak, &monitored);
        assert_eq!(*seen.lock().unwrap(), vec![event(&[&device.join("run.gpx")])]);

        look_for_roots(app.handle(), &paths, &mut HashSet::new(), &weak, &none);
        assert_eq!(seen.lock().unwrap().len(), 2);

        drop(alive);
        let mut there = HashSet::new();
        look_for_roots(app.handle(), &paths, &mut there, &weak, &none);
        assert_eq!(seen.lock().unwrap().len(), 2, "the watcher was replaced");
        assert_eq!(there.len(), 1);
    }

    /// The whole of it through `start_watching` (#542): a folder that is
    /// missing does not keep the watcher from starting; a folder that is
    /// there is not offered; the one that comes is offered once, and a file
    /// it gets afterwards is reported by the watcher. With the watcher
    /// dropped the looking ends.
    #[test]
    fn start_watching_looks_for_the_folders_that_are_missing() {
        let vault = ScratchDir::new("watcher_roots_start");
        let app = mock_app_at(&vault);
        let seen = offered(&app);
        let here = vault.join("here");
        let device = vault.join("device");
        std::fs::create_dir(&here).unwrap();
        std::fs::write(here.join("old.gpx"), "old").unwrap();
        let paths: Vec<String> = [&here, &device].iter().map(|p| p.to_str().unwrap().to_string()).collect();

        let watcher = start_watching_every(app.handle().clone(), paths, Duration::from_millis(30)).unwrap();
        *app.state::<AppState>().watcher_handle.lock().unwrap() = Some(watcher);
        std::thread::sleep(Duration::from_millis(200));
        assert!(seen.lock().unwrap().is_empty(), "what was there at the start is not offered");

        // Made aside and moved in whole, as a mount brings its files.
        let aside = vault.join("aside");
        std::fs::create_dir(&aside).unwrap();
        std::fs::write(aside.join("ride.fit"), "ride").unwrap();
        std::fs::rename(&aside, &device).unwrap();
        let first = event(&[&device.join("ride.fit")]);
        assert_eq!(wait_for(&seen, |s| !s.is_empty())[0], first);

        std::thread::sleep(Duration::from_millis(200));
        std::fs::write(device.join("later.fit"), "later").unwrap();
        let all = wait_for(&seen, |s| s.iter().any(|e| e.contains("later.fit")));
        assert!(all.iter().any(|e| e.contains("later.fit")), "the watcher reports a file that arrives: {all:?}");
        assert_eq!(all.iter().filter(|e| **e == first).count(), 1, "offered once: {all:?}");

        app.state::<AppState>().watcher_handle.lock().unwrap().take();
        std::thread::sleep(Duration::from_millis(200));
        let before = seen.lock().unwrap().len();
        // Long enough away for a look to see it gone, were anybody looking.
        std::fs::rename(&device, vault.join("unplugged")).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        std::fs::rename(vault.join("unplugged"), &device).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(seen.lock().unwrap().len(), before, "nobody looks once the watcher is gone");
    }

    /// The looking goes on while the watcher's references live and ends
    /// with them: no thread is left behind by a restart.
    #[test]
    fn the_looking_ends_with_the_watcher() {
        let vault = ScratchDir::new("watcher_roots_loop");
        let app = mock_app_at(&vault);
        let seen = offered(&app);
        let device = vault.join("device");
        let paths = vec![device.to_str().unwrap().to_string()];
        let alive = Arc::new(());
        let weak = Arc::downgrade(&alive);
        let handle = app.handle().clone();
        let looking = std::thread::spawn(move || {
            keep_looking_for_roots(handle, paths, HashSet::new(), weak, Duration::from_millis(20))
        });
        std::fs::create_dir(&device).unwrap();
        std::thread::sleep(Duration::from_millis(150));
        assert!(seen.lock().unwrap().is_empty(), "an empty folder offers nothing");
        assert!(!looking.is_finished(), "it looks on while the watcher lives");
        drop(alive);
        let (done, ended) = std::sync::mpsc::channel();
        std::thread::spawn(move || done.send(looking.join().is_ok()));
        assert_eq!(ended.recv_timeout(Duration::from_secs(10)), Ok(true));
    }
}
