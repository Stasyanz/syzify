use std::fs;
use std::path::{Path, PathBuf};

use crate::error::CommandError;

/// Get a tile from cache. Returns the file path if cached, None otherwise.
pub fn get_cached_tile(tiles_dir: &Path, layer: &str, z: u32, x: u32, y: u32) -> Option<PathBuf> {
    let path = tile_path(tiles_dir, layer, z, x, y);
    if path.exists() {
        Some(path)
    } else {
        None
    }
}

/// Save tile bytes to cache: whole or not at all. Written beside its place
/// and moved there, so a tile cut short (the app closed, the disk full) is
/// never taken for a tile and kept. What was written beside it goes when the
/// write fails; only an app closed in the middle leaves it, until the cache
/// is cleared.
pub fn save_tile(tiles_dir: &Path, layer: &str, z: u32, x: u32, y: u32, data: &[u8]) -> Result<PathBuf, String> {
    let path = tile_path(tiles_dir, layer, z, x, y);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create tile dir: {}", e))?;
    }
    static PART: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let part = path.with_extension(format!("part{}-{}", std::process::id(), PART.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
    let written = fs::write(&part, data).map_err(|e| format!("Failed to write tile: {}", e));
    let kept = written.and_then(|()| fs::rename(&part, &path).map_err(|e| format!("Failed to keep tile: {}", e)));
    if kept.is_err() {
        let _ = fs::remove_file(&part);
    }
    kept.map(|()| path)
}

/// Until when (Unix seconds) a tile may be shown without asking, and the
/// server's mark of it.
#[derive(Debug, Clone, PartialEq)]
pub struct Kept {
    pub until: u64,
    pub etag: Option<String>,
}

/// A tile kept with its time, if both are there.
pub fn get_dated_tile(tiles_dir: &Path, layer: &str, z: u32, x: u32, y: u32) -> Option<(Vec<u8>, Kept)> {
    let path = tile_path(tiles_dir, layer, z, x, y);
    let kept = fs::read_to_string(path.with_extension("kept")).ok()?;
    let (until, etag) = kept.split_once('\n')?;
    let kept = Kept { until: until.parse().ok()?, etag: (!etag.is_empty()).then(|| etag.to_string()) };
    Some((fs::read(path).ok()?, kept))
}

/// Keeps a tile with its time. The time goes first and comes back last: a
/// tile half written has none, and is asked for again.
pub fn save_dated_tile(tiles_dir: &Path, layer: &str, z: u32, x: u32, y: u32, data: &[u8], kept: &Kept) -> Result<(), String> {
    drop_dated_tile(tiles_dir, layer, z, x, y)?;
    let path = save_tile(tiles_dir, layer, z, x, y, data)?;
    let text = format!("{}\n{}", kept.until, kept.etag.as_deref().unwrap_or_default());
    fs::write(path.with_extension("kept"), text).map_err(|e| format!("Failed to write tile: {}", e))
}

/// Forgets a tile and its time.
pub fn drop_dated_tile(tiles_dir: &Path, layer: &str, z: u32, x: u32, y: u32) -> Result<(), String> {
    let path = tile_path(tiles_dir, layer, z, x, y);
    for file in [path.with_extension("kept"), path] {
        match fs::remove_file(file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(format!("Failed to remove tile: {}", e)),
            _ => {}
        }
    }
    Ok(())
}

/// Get total cache size in bytes.
pub fn cache_size_bytes(tiles_dir: &Path) -> u64 {
    if !tiles_dir.exists() {
        return 0;
    }
    dir_size(tiles_dir)
}

/// Clear the entire tile cache.
pub fn clear_cache(tiles_dir: &Path) -> Result<(), CommandError> {
    if tiles_dir.exists() {
        fs::remove_dir_all(tiles_dir).map_err(|e| {
            CommandError::coded("tiles.clearFailed", format!("Failed to clear cache: {}", e)).param("detail", e.to_string())
        })?;
        fs::create_dir_all(tiles_dir).map_err(|e| format!("Failed to recreate cache dir: {}", e))?;
    }
    Ok(())
}

fn tile_path(tiles_dir: &Path, layer: &str, z: u32, x: u32, y: u32) -> PathBuf {
    tiles_dir.join(format!("{}/{}/{}/{}.png", layer, z, x, y))
}

fn dir_size(path: &Path) -> u64 {
    let mut total = 0u64;
    if let Ok(entries) = fs::read_dir(path) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                total += dir_size(&p);
            } else if let Ok(meta) = p.metadata() {
                total += meta.len();
            }
        }
    }
    total
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A tile is whole or not there (#436): written beside its place, then moved.
    #[test]
    fn a_tile_is_kept_whole_or_not_at_all() {
        let scratch = crate::test_support::ScratchDir::new("tile_whole");
        let tmp = scratch.join("tiles");
        let path = save_tile(&tmp, "osm", 3, 1, 2, b"first").unwrap();
        // Again over the old one; nothing is left beside it.
        save_tile(&tmp, "osm", 3, 1, 2, b"second").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"second");
        let beside: Vec<_> = fs::read_dir(path.parent().unwrap()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(beside, ["2.png"]);
        // Its place is taken by a folder that is not empty: not kept, and said so.
        fs::create_dir_all(tmp.join("osm/3/1/5.png/inside")).unwrap();
        let err = save_tile(&tmp, "osm", 3, 1, 5, b"tile").unwrap_err();
        assert!(err.starts_with("Failed to keep tile"), "{err}");
        // And what was written beside it is gone (#441): the two tiles' places, and nothing else.
        let mut beside: Vec<_> = fs::read_dir(tmp.join("osm/3/1")).unwrap().map(|e| e.unwrap().file_name()).collect();
        beside.sort();
        assert_eq!(beside, ["2.png", "5.png"]);
        // Its folder cannot be made: a file stands where it should be.
        fs::write(tmp.join("osm/4"), b"").unwrap();
        assert!(save_tile(&tmp, "osm", 4, 1, 5, b"tile").unwrap_err().starts_with("Failed to create tile dir"));
    }

    #[test]
    fn save_and_get_tile() {
        // The cache root does not exist yet: a read must say "no tile" and
        // the first save must create it.
        let scratch = crate::test_support::ScratchDir::new("tile_test");
        let tmp = scratch.join("tiles");

        assert!(get_cached_tile(&tmp, "osm", 10, 500, 300).is_none());

        let path = save_tile(&tmp, "osm", 10, 500, 300, b"fake png data").unwrap();
        assert!(path.exists());

        let cached = get_cached_tile(&tmp, "osm", 10, 500, 300);
        assert!(cached.is_some());
        assert_eq!(fs::read(cached.unwrap()).unwrap(), b"fake png data");

        // Different layer should not find the tile
        assert!(get_cached_tile(&tmp, "topo", 10, 500, 300).is_none());

    }

    #[test]
    fn a_dated_tile_is_one_with_its_time() {
        let scratch = crate::test_support::ScratchDir::new("tile_dated");
        let get = || get_dated_tile(&scratch, "esri", 3, 4, 2);
        assert_eq!(get(), None);
        for etag in [Some("\"one\"".to_string()), None] {
            let kept = Kept { until: 1_800_000_000, etag };
            save_dated_tile(&scratch, "esri", 3, 4, 2, b"picture", &kept).unwrap();
            assert_eq!(get(), Some((b"picture".to_vec(), kept)));
        }
        // Without its time, or with a broken one, it is none.
        let time = scratch.join("esri/3/4/2.kept");
        fs::write(&time, "soon\n").unwrap();
        assert_eq!(get(), None);
        fs::remove_file(&time).unwrap();
        assert_eq!(get(), None);
        drop_dated_tile(&scratch, "esri", 3, 4, 2).unwrap();
        assert!(!scratch.join("esri/3/4/2.png").exists());
        drop_dated_tile(&scratch, "esri", 3, 4, 2).unwrap();
        // One that cannot be taken away is said.
        fs::create_dir_all(scratch.join("esri/3/4/2.png")).unwrap();
        assert!(drop_dated_tile(&scratch, "esri", 3, 4, 2).is_err());
    }

    #[test]
    fn cache_size_and_clear() {
        let scratch = crate::test_support::ScratchDir::new("tile_size_test");
        let tmp = scratch.join("tiles");

        assert_eq!(cache_size_bytes(&tmp), 0);

        save_tile(&tmp, "osm", 1, 0, 0, &[0u8; 1000]).unwrap();
        save_tile(&tmp, "topo", 1, 0, 1, &[0u8; 2000]).unwrap();

        assert_eq!(cache_size_bytes(&tmp), 3000);

        clear_cache(&tmp).unwrap();
        assert_eq!(cache_size_bytes(&tmp), 0);

    }

    /// A cache that cannot be removed says so in the app's words, coded,
    /// with the system's reason as the detail (#236).
    #[test]
    fn a_failed_clear_is_a_coded_error_with_the_system_detail() {
        let scratch = crate::test_support::ScratchDir::new("tile_clear_fail");
        let not_a_dir = scratch.join("tiles");
        fs::write(&not_a_dir, b"a file where the cache folder should be").unwrap();
        let e = clear_cache(&not_a_dir).unwrap_err();
        assert_eq!(e.code, Some("tiles.clearFailed"));
        let detail = e.params["detail"].as_str().unwrap().to_string();
        assert!(!detail.is_empty());
        assert_eq!(e.message, format!("Failed to clear cache: {detail}"));
    }
}
