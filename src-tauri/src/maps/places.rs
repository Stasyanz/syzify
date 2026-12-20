//! What stands where along a course, for the generated 3D world (#436):
//! woods, fields, water, parks and buildings from OpenStreetMap, as the
//! vector tiles of OpenFreeMap. Only if the user allowed it: a tile's
//! address tells its server where the course is. No key, no account; the
//! tiles are kept in the vault's tile cache with the others.

use std::io::Read;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use reqwest::blocking::Client;
use rusqlite::Connection;

use crate::db::settings;
use crate::error::CommandError;
use crate::maps::satellite::TileError;
use crate::maps::tile_cache;

/// The layer's name in a `tile://` address and in the cache.
pub const LAYER: &str = "places";

/// Where OpenFreeMap says how its tiles are addressed now: the address
/// carries the date of the planet's build, and changes with each.
pub const ABOUT: &str = "https://tiles.openfreemap.org/planet";

/// The setting behind "The 3D world's places" in Settings: "true" once the
/// user allowed OpenStreetMap to be asked about a course's area.
pub const SETTING: &str = "world.places_enabled";

/// The code of the refusal while the places are off, which the web view
/// reads as "ask no more".
pub const OFF: u16 = 403;

/// The tiles are built to this zoom and no deeper.
const DEEPEST: u32 = 14;

/// Whether the user allowed the fetch. Off until they say so: the app makes
/// no network call the user did not ask for.
pub fn allowed(conn: &Connection) -> bool {
    matches!(settings::get_setting(conn, SETTING), Ok(Some(v)) if v == "true")
}

/// The user's word on the places, kept: `value` is "true" to allow them.
/// Turned off, what was kept of them goes at once (#441): the tiles on the
/// disk tell where the courses are. The word is kept first, so no tile is
/// asked for or kept meanwhile (`tile` keeps one only with `conn` in hand);
/// tiles that cannot be removed are said, and go at the next asking or the
/// next start (`sweep`).
pub fn switch(conn: &Connection, tiles_dir: &Path, value: &str) -> Result<(), CommandError> {
    settings::set_setting(conn, SETTING, value).map_err(|e| e.to_string())?;
    if value == "true" {
        return Ok(());
    }
    drop_tiles(tiles_dir).map_err(|e| {
        CommandError::coded("world.placesNotRemoved", format!("The 3D world's places are off, but the map tiles kept for them could not be removed: {e}")).param("detail", e)
    })
}

/// Every tile of places on disk, gone.
fn drop_tiles(tiles_dir: &Path) -> Result<(), String> {
    match std::fs::remove_dir_all(tiles_dir.join(LAYER)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

/// What is kept of the places while they are off, gone: at a start, for the
/// ways they are turned off past `switch`. A backup restored brings its own
/// word and leaves the tiles where they are; the app may have been closed
/// between the word and the tiles; the tiles may not have gone when asked.
/// Nothing is looked at where there is no folder. Best effort: a cache.
pub fn sweep(db: &Mutex<Connection>, tiles_dir: &Path) {
    if !tiles_dir.join(LAYER).exists() {
        return;
    }
    // With `db` in hand, as `tile` keeps one: none lands between the asking and the removing.
    let Ok(conn) = db.lock() else { return };
    if !allowed(&conn) {
        let _ = drop_tiles(tiles_dir);
    }
}

fn off() -> TileError {
    TileError::Refused { code: OFF, message: "the places of the 3D world are off".into() }
}

/// The tiles' address is read again once it is this old: every build of the
/// planet has its own.
const ADDRESS_AGE: Duration = Duration::from_secs(3600);
/// After this many requests in a row that failed, the server is left alone
/// for a while: a world waits for its places, and a network that swallows
/// every request must not hold it for a timeout a tile.
const FAILURES: u32 = 3;
const QUIET: Duration = Duration::from_secs(60);
/// No tile and no address is longer than this, bytes.
const LARGEST: u64 = 8 * 1024 * 1024;

/// A request that brought nothing. `gone`: the server answered that the
/// thing is not there, which is no failure of the server's.
struct Miss {
    gone: bool,
    why: String,
}

impl Miss {
    fn failed(why: String) -> Self {
        Miss { gone: false, why }
    }
}

/// What is remembered of a server of places while the app runs.
struct Server {
    about: String,
    /// The tiles' address, and when it was read.
    address: Option<(String, Instant)>,
    /// Requests failed in a row.
    failed: u32,
    quiet_until: Option<Instant>,
}

/// Look at, or change, what is remembered of the server told of at `about`.
/// Never held while the network is asked: a slow answer holds no one else.
fn server<T>(about: &str, with: impl FnOnce(&mut Server) -> T) -> T {
    static SERVERS: Mutex<Vec<Server>> = Mutex::new(Vec::new());
    let mut servers = SERVERS.lock().unwrap_or_else(|e| e.into_inner());
    let at = servers.iter().position(|s| s.about == about).unwrap_or_else(|| {
        servers.push(Server { about: about.to_string(), address: None, failed: 0, quiet_until: None });
        servers.len() - 1
    });
    with(&mut servers[at])
}

/// A tile of places: the cache's, else OpenFreeMap's, kept. `about` is where
/// the tiles' address is told (`ABOUT`). Nothing at all, not even what is
/// kept, unless the user allowed it: one switch turns the places on and off.
/// Turned off, what was kept is thrown away, at the first asking too: the
/// tiles on the disk tell where the courses are. `db` is not held while the
/// server is asked; a tile that comes after the places were turned off
/// meanwhile is neither kept nor shown.
pub fn tile(about: &str, tiles_dir: &Path, db: &Mutex<Connection>, (z, x, y): (u32, u32, u32)) -> Result<Vec<u8>, TileError> {
    // Thrown away with `db` in hand: turned on again meanwhile, a tile kept since is not taken with them.
    let on = db.lock().is_ok_and(|conn| {
        let on = allowed(&conn);
        if !on {
            let _ = drop_tiles(tiles_dir);
        }
        on
    });
    if !on {
        return Err(off());
    }
    if z > DEEPEST {
        return Err(TileError::None(format!("no tiles of places deeper than {DEEPEST}")));
    }
    if let Some(path) = tile_cache::get_cached_tile(tiles_dir, LAYER, z, x, y) {
        return std::fs::read(path).map_err(|e| TileError::None(format!("Failed to read cached tile: {e}")));
    }
    if server(about, |s| s.quiet_until.is_some_and(|until| Instant::now() < until)) {
        return Err(TileError::None("the server of places did not answer: left alone for a while".into()));
    }
    let got = address(about, ADDRESS_AGE).and_then(|template| fetch(&template, (z, x, y)));
    server(about, |s| match &got {
        Err(miss) if !miss.gone => {
            s.failed += 1;
            if s.failed >= FAILURES {
                s.failed = 0;
                s.quiet_until = Some(Instant::now() + QUIET);
            }
        }
        _ => s.failed = 0,
    });
    let data = got.map_err(|miss| TileError::None(miss.why))?;
    // Kept with `db` in hand, and only if the places are on still: `switch` holds it while it removes what was
    // kept, so no tile lands after that. Best effort, as for every layer: without it the tile is asked for again.
    let keep = |conn: &Connection| {
        let on = allowed(conn);
        if on {
            let _ = tile_cache::save_tile(tiles_dir, LAYER, z, x, y, &data);
        }
        on
    };
    if !db.lock().map(|conn| keep(&conn)).unwrap_or(false) {
        return Err(off());
    }
    Ok(data)
}

/// The tiles' address with `{z}`, `{x}` and `{y}` in it, as `about` tells
/// it; remembered while the app runs, and read again once older than `age`.
fn address(about: &str, age: Duration) -> Result<String, Miss> {
    if let Some(template) = server(about, |s| s.address.clone().filter(|(_, read)| read.elapsed() < age)) {
        return Ok(template.0);
    }
    let text = String::from_utf8(get_bytes(about)?).map_err(|e| Miss::failed(e.to_string()))?;
    let template = parse_address(about, &text).ok_or_else(|| Miss::failed("the tiles' address is not told".into()))?;
    server(about, |s| s.address = Some((template.clone(), Instant::now())));
    Ok(template)
}

/// The first address of tiles in a TileJSON, if it is one of tiles on the
/// very server that was asked: what the server says is not followed elsewhere.
pub fn parse_address(about: &str, tilejson: &str) -> Option<String> {
    let json: serde_json::Value = serde_json::from_str(tilejson).ok()?;
    let template = json.get("tiles")?.get(0)?.as_str()?;
    let whole = ["{z}", "{x}", "{y}"].iter().all(|part| template.matches(part).count() == 1);
    (whole && origin(template)? == origin(about)?).then(|| template.to_string())
}

/// `https://host[:port]` of an address.
fn origin(url: &str) -> Option<&str> {
    let after = url.find("://")? + 3;
    let end = url[after..].find('/').map_or(url.len(), |i| after + i);
    (end > after).then(|| &url[..end])
}

fn fetch(template: &str, (z, x, y): (u32, u32, u32)) -> Result<Vec<u8>, Miss> {
    let url = template.replace("{z}", &z.to_string()).replace("{x}", &x.to_string()).replace("{y}", &y.to_string());
    get_bytes(&url)
}

fn get_bytes(url: &str) -> Result<Vec<u8>, Miss> {
    let response = client()?.get(url).send().map_err(|e| Miss::failed(format!("Failed to download tile: {e}")))?;
    let status = response.status();
    if !status.is_success() {
        return Err(Miss { gone: status.as_u16() == 404 || status.as_u16() == 410, why: format!("Tile download failed: {status}") });
    }
    let mut data = Vec::new();
    response.take(LARGEST + 1).read_to_end(&mut data).map_err(|e| Miss::failed(format!("Failed to read tile bytes: {e}")))?;
    if data.len() as u64 > LARGEST {
        return Err(Miss::failed("the tile is longer than a tile may be".into()));
    }
    Ok(data)
}

fn client() -> Result<&'static Client, Miss> {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client);
    }
    let client = Client::builder()
        .user_agent(concat!("Syzify/", env!("CARGO_PKG_VERSION")))
        // The course's area is told to the one server the user was told of.
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(20))
        .build().map_err(|e| Miss::failed(e.to_string()))?;
    Ok(CLIENT.get_or_init(|| client))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::maps::satellite::fake;
    use crate::test_support::ScratchDir;
    use std::net::TcpListener;
    use std::sync::Arc;

    const TILE: &[u8] = &[0x1a, 0x03, 0x0a, 0x01, b'w'];

    fn db(on: Option<&str>) -> Mutex<Connection> {
        let conn = crate::db::test_db();
        if let Some(value) = on {
            settings::set_setting(&conn, SETTING, value).unwrap();
        }
        Mutex::new(conn)
    }

    /// OpenFreeMap for the tests: answers each connection with the next of
    /// `answers`; a body of `@tiles` is the TileJSON of the server itself.
    fn server(answers: Vec<(&'static str, &'static [u8])>) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let about = format!("{origin}/planet");
        let asked = Arc::new(Mutex::new(Vec::new()));
        let log = asked.clone();
        std::thread::spawn(move || {
            for (status, body) in answers {
                let Ok((mut stream, _)) = listener.accept() else { return };
                let json = format!(r#"{{"tiles":["{origin}/planet/build/{{z}}/{{x}}/{{y}}.pbf"]}}"#);
                let body = if body == b"@tiles" { json.as_bytes() } else { body };
                let request = fake::answer(&mut stream, status, "", body);
                log.lock().unwrap().push(request.lines().next().unwrap_or_default().to_string());
            }
        });
        (about, asked)
    }

    #[test]
    fn nothing_is_asked_or_shown_unless_the_user_allowed_it() {
        let dir = ScratchDir::new("places-off");
        // No server stands at this address: asking it would say so.
        for value in [None, Some("false"), Some("yes")] {
            // Tiles are kept from when it was allowed, of this layer and of another.
            tile_cache::save_tile(&dir, LAYER, 14, 1, 2, TILE).unwrap();
            tile_cache::save_tile(&dir, "osm", 14, 1, 2, TILE).unwrap();
            let err = tile("http://127.0.0.1:1/planet", &dir, &db(value), (14, 1, 2)).unwrap_err();
            assert_eq!(err, TileError::Refused { code: 403, message: "the places of the 3D world are off".into() });
            // Thrown away: they told where the courses are. The other layer's stay.
            assert!(!dir.join(LAYER).exists());
            assert!(tile_cache::get_cached_tile(&dir, "osm", 14, 1, 2).is_some());
        }
        // Nothing was kept: turned off, there is nothing to throw away either.
        assert!(tile("http://127.0.0.1:1/planet", &dir, &db(None), (14, 1, 2)).is_err());
        assert!(!allowed(&db(None).lock().unwrap()));
        assert!(allowed(&db(Some("true")).lock().unwrap()));
    }

    #[test]
    fn turned_off_the_places_take_what_was_kept_of_them_at_once() {
        let dir = ScratchDir::new("places-switch");
        let conn = crate::db::test_db();
        for layer in [LAYER, "osm"] {
            tile_cache::save_tile(&dir, layer, 14, 1, 2, TILE).unwrap();
        }
        // Turned on: nothing is touched.
        switch(&conn, &dir, "true").unwrap();
        assert!(allowed(&conn) && tile_cache::get_cached_tile(&dir, LAYER, 14, 1, 2).is_some());
        // Turned off: the places' tiles are gone, the other layers' stay.
        switch(&conn, &dir, "false").unwrap();
        assert!(!allowed(&conn));
        assert!(!dir.join(LAYER).exists() && tile_cache::get_cached_tile(&dir, "osm", 14, 1, 2).is_some());
        // Nothing kept: nothing to take.
        switch(&conn, &dir, "false").unwrap();
        // Tiles that cannot be removed are said, and the places are off all the same.
        switch(&conn, &dir, "true").unwrap();
        std::fs::write(dir.join(LAYER), b"a file").unwrap();
        let err = switch(&conn, &dir, "false").unwrap_err();
        assert_eq!(err.code, Some("world.placesNotRemoved"));
        assert!(err.message.starts_with("The 3D world's places are off, but the map tiles kept for them could not be removed: "), "{}", err.message);
        assert!(!allowed(&conn));
        // Any word but the one that allows them turns them off.
        std::fs::remove_file(dir.join(LAYER)).unwrap();
        for word in ["", "yes", "TRUE", " true", "1"] {
            switch(&conn, &dir, "true").unwrap();
            tile_cache::save_tile(&dir, LAYER, 14, 1, 2, TILE).unwrap();
            switch(&conn, &dir, word).unwrap();
            assert!(!allowed(&conn) && !dir.join(LAYER).exists(), "{word:?}");
        }
    }

    #[test]
    fn at_a_start_what_is_kept_of_places_that_are_off_goes() {
        let dir = ScratchDir::new("places-sweep");
        let keep = || {
            for layer in [LAYER, "osm"] {
                tile_cache::save_tile(&dir, layer, 14, 1, 2, TILE).unwrap();
            }
        };
        // Allowed: nothing is touched.
        keep();
        sweep(&db(Some("true")), &dir);
        assert!(tile_cache::get_cached_tile(&dir, LAYER, 14, 1, 2).is_some());
        // Off, as a backup restored may leave them, or never asked about: the places' tiles go, the others stay.
        for word in [Some("false"), None] {
            keep();
            sweep(&db(word), &dir);
            assert!(!dir.join(LAYER).exists(), "{word:?}");
            assert!(tile_cache::get_cached_tile(&dir, "osm", 14, 1, 2).is_some());
        }
        // Nothing kept, or nothing that can be removed: no harm done.
        sweep(&db(None), &dir);
        std::fs::write(dir.join(LAYER), b"a file").unwrap();
        sweep(&db(None), &dir);
        assert!(dir.join(LAYER).exists());
    }

    #[test]
    fn a_tile_that_comes_after_the_places_were_turned_off_is_neither_kept_nor_shown() {
        let dir = ScratchDir::new("places-late");
        let db = Arc::new(db(Some("true")));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let (theirs, tiles) = (db.clone(), dir.to_path_buf());
        let json = format!(r#"{{"tiles":["{origin}/planet/build/{{z}}/{{x}}/{{y}}.pbf"]}}"#);
        let served = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            fake::answer(&mut stream, "200 OK", "", json.as_bytes());
            // The tile is asked for; before it is answered the user turns the places off.
            let (mut stream, _) = listener.accept().unwrap();
            switch(&theirs.lock().unwrap(), &tiles, "false").unwrap();
            fake::answer(&mut stream, "200 OK", "", TILE);
        });
        let err = tile(&format!("{origin}/planet"), &dir, &db, (14, 3, 4)).unwrap_err();
        served.join().unwrap();
        assert_eq!(err, TileError::Refused { code: 403, message: "the places of the 3D world are off".into() });
        assert!(!dir.join(LAYER).exists());
    }

    #[test]
    fn a_tile_is_asked_once_at_the_address_the_server_tells_and_kept() {
        let dir = ScratchDir::new("places-kept");
        let (about, asked) = server(vec![("200 OK", b"@tiles"), ("200 OK", TILE), ("200 OK", TILE)]);
        let db = db(Some("true"));
        assert_eq!(tile(&about, &dir, &db, (14, 8674, 5832)).unwrap(), TILE);
        // Kept: the same tile again asks no one.
        assert_eq!(tile(&about, &dir, &db, (14, 8674, 5832)).unwrap(), TILE);
        // Another tile: the address is remembered, only the tile is asked.
        assert_eq!(tile(&about, &dir, &db, (14, 8675, 5832)).unwrap(), TILE);
        assert_eq!(
            *asked.lock().unwrap(),
            ["GET /planet HTTP/1.1", "GET /planet/build/14/8674/5832.pbf HTTP/1.1", "GET /planet/build/14/8675/5832.pbf HTTP/1.1"]
        );
        assert!(tile_cache::get_cached_tile(&dir, LAYER, 14, 8674, 5832).is_some());
    }

    #[test]
    fn a_tile_that_is_not_there_is_none_and_the_address_is_read_again_only_when_old() {
        let dir = ScratchDir::new("places-anew");
        let (about, asked) = server(vec![("200 OK", b"@tiles"), ("404 Not Found", b""), ("410 Gone", b""), ("200 OK", b"@tiles"), ("200 OK", b"@tiles")]);
        let err = tile(&about, &dir, &db(Some("true")), (14, 7, 8)).unwrap_err();
        assert_eq!(err, TileError::None("Tile download failed: 404 Not Found".into()));
        assert!(tile(&about, &dir, &db(Some("true")), (14, 7, 9)).is_err());
        // Nothing kept, and the address not asked for again.
        assert!(tile_cache::get_cached_tile(&dir, LAYER, 14, 7, 8).is_none());
        assert_eq!(asked.lock().unwrap().len(), 3);
        // Remembered while it is fresh; read again once it is old.
        let fresh = address(&about, ADDRESS_AGE).ok().unwrap();
        assert!(fresh.ends_with("/planet/build/{z}/{x}/{y}.pbf"));
        assert_eq!(asked.lock().unwrap().len(), 3);
        assert_eq!(address(&about, Duration::ZERO).ok().unwrap(), fresh);
        assert_eq!(asked.lock().unwrap().len(), 4);
        // "Not there" is an answer: however many, the server is not left alone.
        assert_eq!(super::server(&about, |s| (s.failed, s.quiet_until.is_some())), (0, false));
    }

    #[test]
    fn a_server_that_fails_three_times_in_a_row_is_left_alone_for_a_while() {
        let dir = ScratchDir::new("places-quiet");
        let db = db(Some("true"));
        let (about, asked) = server(vec![
            ("200 OK", b"@tiles"),
            ("500 Internal Server Error", b""),
            ("200 OK", TILE),
            ("503 Service Unavailable", b""),
            ("502 Bad Gateway", b""),
            ("500 Internal Server Error", b""),
            ("200 OK", TILE),
        ]);
        // One failure, then a tile: the count begins again.
        assert!(tile(&about, &dir, &db, (14, 1, 1)).is_err());
        assert_eq!(tile(&about, &dir, &db, (14, 1, 2)).unwrap(), TILE);
        assert_eq!(super::server(&about, |s| s.failed), 0);
        for y in 3..5 {
            assert!(tile(&about, &dir, &db, (14, 1, y)).is_err());
        }
        assert_eq!(super::server(&about, |s| (s.failed, s.quiet_until.is_some())), (2, false));
        assert!(tile(&about, &dir, &db, (14, 1, 5)).is_err());
        // Left alone: the next tile asks no one. What is kept still comes.
        let err = tile(&about, &dir, &db, (14, 1, 6)).unwrap_err();
        assert_eq!(err, TileError::None("the server of places did not answer: left alone for a while".into()));
        assert_eq!(asked.lock().unwrap().len(), 6);
        assert_eq!(tile(&about, &dir, &db, (14, 1, 2)).unwrap(), TILE);
        let until = super::server(&about, |s| s.quiet_until).unwrap();
        let left = until - Instant::now();
        assert!(left > QUIET - Duration::from_secs(5) && left <= QUIET);
        // The while is over: asked again.
        super::server(&about, |s| s.quiet_until = Some(Instant::now()));
        assert_eq!(tile(&about, &dir, &db, (14, 1, 6)).unwrap(), TILE);
        assert_eq!(asked.lock().unwrap().len(), 7);
    }

    #[test]
    fn a_tile_longer_than_a_tile_may_be_is_not_taken() {
        let dir = ScratchDir::new("places-long");
        let long: &'static [u8] = vec![7u8; LARGEST as usize + 1].leak();
        let (about, _) = server(vec![("200 OK", b"@tiles"), ("200 OK", long), ("200 OK", &long[1..])]);
        let err = tile(&about, &dir, &db(Some("true")), (14, 1, 1)).unwrap_err();
        assert_eq!(err, TileError::None("the tile is longer than a tile may be".into()));
        assert!(tile_cache::get_cached_tile(&dir, LAYER, 14, 1, 1).is_none());
        // As long as one may be: taken.
        assert_eq!(tile(&about, &dir, &db(Some("true")), (14, 1, 2)).unwrap().len() as u64, LARGEST);
    }

    #[test]
    fn no_tile_where_the_address_is_not_told_or_no_one_answers() {
        let dir = ScratchDir::new("places-none");
        let (about, _) = server(vec![("200 OK", b"{}")]);
        let err = tile(&about, &dir, &db(Some("true")), (14, 1, 1)).unwrap_err();
        assert_eq!(err, TileError::None("the tiles' address is not told".into()));
        let (about, _) = server(vec![("500 Internal Server Error", b"")]);
        assert!(matches!(tile(&about, &dir, &db(Some("true")), (14, 1, 1)), Err(TileError::None(_))));
        // Not text at all.
        let (about, _) = server(vec![("200 OK", &[0xFF, 0xFE])]);
        assert!(matches!(tile(&about, &dir, &db(Some("true")), (14, 1, 1)), Err(TileError::None(_))));
        // No one there.
        let gone = TcpListener::bind("127.0.0.1:0").unwrap();
        let about = format!("http://{}/planet", gone.local_addr().unwrap());
        drop(gone);
        let err = tile(&about, &dir, &db(Some("true")), (14, 1, 1)).unwrap_err();
        assert!(matches!(err, TileError::None(why) if why.starts_with("Failed to download tile")));
        // Deeper than the tiles go: no one is asked.
        let err = tile("http://127.0.0.1:1/planet", &dir, &db(Some("true")), (15, 1, 1)).unwrap_err();
        assert_eq!(err, TileError::None("no tiles of places deeper than 14".into()));
    }

    #[test]
    fn a_redirect_is_not_followed() {
        let dir = ScratchDir::new("places-redirect");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let about = format!("http://{}/planet", listener.local_addr().unwrap());
        let served = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            fake::answer(&mut stream, "302 Found", "Location: http://127.0.0.1:1/elsewhere\r\n", b"");
            // No second request comes to this server either.
            listener.set_nonblocking(true).unwrap();
            std::thread::sleep(Duration::from_millis(100));
            listener.accept().is_err()
        });
        let err = tile(&about, &dir, &db(Some("true")), (14, 1, 1)).unwrap_err();
        assert_eq!(err, TileError::None("Tile download failed: 302 Found".into()));
        assert!(served.join().unwrap());
    }

    #[test]
    fn the_address_is_one_of_tiles_on_the_server_asked() {
        let about = "https://tiles.openfreemap.org/planet";
        let told = |tiles: &str| parse_address(about, &format!(r#"{{"tiles":[{tiles}]}}"#));
        assert_eq!(
            told(r#""https://tiles.openfreemap.org/planet/20261214_190122_pt/{z}/{x}/{y}.pbf""#).as_deref(),
            Some("https://tiles.openfreemap.org/planet/20261214_190122_pt/{z}/{x}/{y}.pbf")
        );
        // Another server, or one whose name only begins the same.
        assert_eq!(told(r#""https://elsewhere.example/{z}/{x}/{y}.pbf""#), None);
        assert_eq!(told(r#""https://tiles.openfreemap.org.evil.example/{z}/{x}/{y}.pbf""#), None);
        assert_eq!(told(r#""http://tiles.openfreemap.org/{z}/{x}/{y}.pbf""#), None);
        // Not an address of tiles.
        assert_eq!(told(r#""https://tiles.openfreemap.org/planet/{z}/{x}.pbf""#), None);
        assert_eq!(told(r#""https://tiles.openfreemap.org/{z}/{z}/{x}/{y}.pbf""#), None);
        assert_eq!(told(r#""tiles.openfreemap.org/{z}/{x}/{y}""#), None);
        assert_eq!(told("7"), None);
        assert_eq!(told(""), None);
        assert_eq!(parse_address(about, "not json"), None);
        assert_eq!(parse_address(about, "{}"), None);
        // An address that is asked must be one itself.
        assert_eq!(parse_address("nowhere", r#"{"tiles":["https://a.example/{z}/{x}/{y}"]}"#), None);
        assert_eq!(origin("https://a.example"), Some("https://a.example"));
        assert_eq!(origin("https:///path"), None);
    }
}
