//! Esri's satellite imagery for the 3D ride view (#418), with the user's own
//! ArcGIS Location Platform key: without one there is no satellite.
//!
//! - The key is the user's secret. Sealed under the vault key while the vault
//!   is encrypted, as plugin secrets are. Esri takes it only in the address
//!   (a header is answered "Token Required"), so no error here may carry one.
//! - Esri answers a bad key with HTTP 200 and a JSON body: what came is a
//!   picture only if it looks like one.
//! - A tile is kept on disk for as long as the answer's own headers allow,
//!   then asked for again by its ETag (agreement E204 Platform, 3.1.d.6.A).

use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::blocking::{Client, Response};
use reqwest::header::{HeaderMap, AGE, CACHE_CONTROL, ETAG, IF_NONE_MATCH};
use rusqlite::Connection;

use super::tile_cache;
use crate::crypto;
use crate::db::settings;

/// The layer's name in `tile://` and in the cache.
pub const LAYER: &str = "esri";
/// Where the tiles come from, up to `/{z}/{y}/{x}`.
pub const UPSTREAM: &str = "https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile";

/// Read and written here alone: `get_setting` and `set_setting` refuse it.
pub const SETTING: &str = "satellite.esri_key";
const PLAIN: &str = "plain:";
const SEALED: &str = "sealed:";
/// What the sealed key is bound to: it opens as nothing else.
const AAD: &[u8] = b"syzify-satellite-key-v1";
/// Longest key taken; Esri's are a few hundred characters.
const MAX_KEY: usize = 4096;

/// Why there is no tile.
#[derive(Debug, Clone, PartialEq)]
pub enum TileError {
    /// Nothing to be told: no imagery there, or no network now.
    None(String),
    /// Esri does not take the key: wrong, expired, not allowed the imagery,
    /// or past its free tiles. Its code (498, 499, 403…) and words.
    Refused { code: u16, message: String },
}

/// Esri's code and words of a refusal, for the screen.
pub fn refusal_text(code: u16, message: &str) -> String {
    if message.is_empty() { code.to_string() } else { format!("{code}, {message}") }
}

/// The user's key, `vault_key` being the vault's if it is open. A key sealed
/// under another one cannot be read again: as good as none, to be typed in anew.
pub fn key(conn: &Connection, vault_key: Option<&[u8; 32]>) -> Result<Option<String>, String> {
    let Some(kept) = settings::get_setting(conn, SETTING).map_err(|e| e.to_string())? else { return Ok(None) };
    if let Some(plain) = kept.strip_prefix(PLAIN) {
        return Ok(Some(plain.to_string()));
    }
    let opened = kept
        .strip_prefix(SEALED)
        .and_then(|hex_text| hex::decode(hex_text).ok())
        .zip(vault_key)
        .and_then(|(blob, vault_key)| crypto::open(vault_key, AAD, &blob).ok());
    Ok(opened.and_then(|bytes| String::from_utf8(bytes).ok()))
}

/// The user's key with what is stored for it, read together: a tile asked
/// for with the key is kept, and a refusal of it clears the tiles, only while
/// that is still what is stored (#443). A key saved meanwhile, even the same
/// one sealed anew, makes the answer stale.
pub fn key_stamped(conn: &Connection, vault_key: Option<&[u8; 32]>) -> Result<Option<(String, String)>, String> {
    let stamp = settings::get_setting(conn, SETTING).map_err(|e| e.to_string())?;
    Ok(key(conn, vault_key)?.zip(stamp))
}

/// Keeps `key`, sealed under `vault_key` if the vault has one.
pub fn keep_key(conn: &Connection, vault_key: Option<&[u8; 32]>, key: &str) -> Result<(), String> {
    let kept = match vault_key {
        Some(vault_key) => format!("{SEALED}{}", hex::encode(crypto::seal(vault_key, AAD, key.as_bytes())?)),
        None => format!("{PLAIN}{key}"),
    };
    settings::set_setting(conn, SETTING, &kept).map_err(|e| e.to_string())
}

/// Takes `key` as the user's, sealed under `vault_key` if the vault has one.
/// Another key than the one kept is another account: the tiles the old one
/// brought go first (agreement, 7.3.b, #443).
pub fn take_key(conn: &Connection, vault_key: Option<&[u8; 32]>, key: &str, tiles_dir: &Path) -> Result<(), String> {
    if self::key(conn, vault_key)?.as_deref() != Some(key) {
        drop_tiles(tiles_dir)?;
    }
    keep_key(conn, vault_key, key)
}

/// Forgets the key and the tiles it brought (agreement, 7.3.b). The tiles go
/// first: if they cannot, the key is still there to try again with. No tile
/// lands meanwhile, `keep_tile` waits for `conn` too.
pub fn forget_key(conn: &Connection, tiles_dir: &Path) -> Result<(), String> {
    drop_tiles(tiles_dir)?;
    settings::delete_setting(conn, SETTING).map_err(|e| e.to_string())
}

/// Every tile of the satellite on disk, gone.
fn drop_tiles(tiles_dir: &Path) -> Result<(), String> {
    match std::fs::remove_dir_all(tiles_dir.join(LAYER)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

/// Seals a key kept in the clear, when the vault's encryption is turned on
/// and on every unlock.
pub fn seal_key(conn: &Connection, vault_key: &[u8; 32]) -> Result<(), String> {
    match settings::get_setting(conn, SETTING).map_err(|e| e.to_string())? {
        Some(kept) if kept.starts_with(PLAIN) => keep_key(conn, Some(vault_key), &kept[PLAIN.len()..]),
        _ => Ok(()),
    }
}

/// Keeps the key in the clear, when the vault's encryption is turned off. One
/// that does not open is left as it is: lost already, it must not stop that.
pub fn unseal_key(conn: &Connection, vault_key: &[u8; 32]) -> Result<(), String> {
    match key(conn, Some(vault_key))? {
        Some(key) => keep_key(conn, None, &key),
        None => Ok(()),
    }
}

/// The key as typed or pasted, if it can be one.
pub fn parse_key(text: &str) -> Option<&str> {
    let key = text.trim();
    (!key.is_empty() && key.len() <= MAX_KEY && key.chars().all(|c| c.is_ascii_graphic())).then_some(key)
}

/// Whether Esri takes `key`: the whole world's one tile, asked for.
pub fn check(base: &str, key: &str) -> Result<(), TileError> {
    ask(base, key, (0, 0, 0), None).map(|_| ())
}

/// A tile: the cache's while its time lasts, else Esri's. `db` is where the
/// key is kept; not held while Esri is asked. `stamp`: what was stored for
/// `key` when it was read (`key_stamped`).
pub fn tile(
    base: &str,
    tiles_dir: &Path,
    db: &Mutex<Connection>,
    (key, stamp): (&str, &str),
    (z, x, y): (u32, u32, u32),
) -> Result<Vec<u8>, TileError> {
    let now = unix_now();
    let cached = tile_cache::get_dated_tile(tiles_dir, LAYER, z, x, y);
    if let Some((data, kept)) = &cached {
        if now < kept.until {
            return Ok(data.clone());
        }
    }
    let etag = cached.as_ref().and_then(|(_, kept)| kept.etag.clone());
    let answer = ask(base, key, (z, x, y), etag.as_deref()).inspect_err(|e| {
        // A key Esri calls invalid or missing is over, and so is the use of
        // what it brought (7.3.b, #443): nothing kept is shown any more.
        // Not if another key came meanwhile: its tiles are its own.
        // The lock held while they go, as `take_key` holds it.
        let dead = matches!(e, TileError::Refused { code: 498 | 499, .. });
        let conn = dead.then(|| db.lock().ok()).flatten();
        if conn.as_ref().is_some_and(|conn| still_stored(conn, stamp)) {
            let _ = drop_tiles(tiles_dir);
        }
    })?;
    let (data, keep_s, etag) = match (answer, cached) {
        (Answer::Unchanged { keep_s }, Some((data, kept))) => (data, keep_s, kept.etag),
        (Answer::Unchanged { .. }, None) => return Err(TileError::None("unchanged, though nothing was kept".into())),
        (Answer::Picture { data, keep_s, etag }, _) => (data, keep_s, etag),
    };
    // Best effort, as for every layer: without it the tile is asked for again.
    let _ = keep_tile(tiles_dir, db, stamp, (z, x, y), &data, keep_s.map(|s| tile_cache::Kept { until: now + s, etag }));
    Ok(data)
}

/// Whether `stamp` is still what is stored for the key.
fn still_stored(conn: &Connection, stamp: &str) -> bool {
    settings::get_setting(conn, SETTING).ok().flatten().as_deref() == Some(stamp)
}

/// Keeps a tile on disk, or takes the one there away (`kept`: None). Under
/// the lock `forget_key` and `take_key` run under: a tile asked for with a
/// key since removed or replaced may come after, and stays nowhere (#443).
fn keep_tile(
    tiles_dir: &Path,
    db: &Mutex<Connection>,
    stamp: &str,
    (z, x, y): (u32, u32, u32),
    data: &[u8],
    kept: Option<tile_cache::Kept>,
) -> Result<(), String> {
    let conn = db.lock().map_err(|e| e.to_string())?;
    let known = still_stored(&conn, stamp);
    match kept {
        // Out of date at once and nothing to ask about it by: of no use.
        Some(kept) if known && (kept.until > unix_now() || kept.etag.is_some()) => {
            tile_cache::save_dated_tile(tiles_dir, LAYER, z, x, y, data, &kept)
        }
        _ => tile_cache::drop_dated_tile(tiles_dir, LAYER, z, x, y),
    }
}

enum Answer {
    Picture { data: Vec<u8>, keep_s: Option<u64>, etag: Option<String> },
    /// The tile kept is still the tile.
    Unchanged { keep_s: Option<u64> },
}

fn ask(base: &str, key: &str, (z, x, y): (u32, u32, u32), etag: Option<&str>) -> Result<Answer, TileError> {
    // `without_url`: the address has the key in it.
    let gone = |e: reqwest::Error| TileError::None(e.without_url().to_string());
    // No picture where there is no imagery (404), not a grey one that says so.
    let mut request = client()?.get(format!("{base}/{z}/{y}/{x}")).query(&[("blankTile", "false"), ("token", key)]);
    if let Some(etag) = etag {
        request = request.header(IF_NONE_MATCH, etag);
    }
    let response = request.send().map_err(gone)?;
    let status = response.status().as_u16();
    let keep_s = keep_seconds(response.headers());
    if status == 304 {
        return Ok(Answer::Unchanged { keep_s });
    }
    let etag = header(&response, ETAG);
    let data = response.bytes().map_err(gone)?.to_vec();
    if status == 200 && is_picture(&data) {
        return Ok(Answer::Picture { data, keep_s, etag });
    }
    // Esri's own words, or a status that can mean only the key. Any other bare
    // 4xx may be a proxy's or the storage's behind Esri, about this one tile.
    match esri_error(&data) {
        Some((code @ (400..=403 | 405..=499), message)) => {
            Err(TileError::Refused { code, message: message.replace(key, "…").chars().take(200).collect() })
        }
        None if matches!(status, 401 | 429) => Err(TileError::Refused { code: status, message: String::new() }),
        _ => Err(TileError::None(format!("no picture there ({status})"))),
    }
}

fn client() -> Result<&'static Client, TileError> {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client);
    }
    let client = Client::builder()
        .user_agent(concat!("Syzify/", env!("CARGO_PKG_VERSION")))
        // Elsewhere the key has no business.
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| TileError::None(e.to_string()))?;
    Ok(CLIENT.get_or_init(|| client))
}

fn header(response: &Response, name: reqwest::header::HeaderName) -> Option<String> {
    response.headers().get(name)?.to_str().ok().map(str::to_string)
}

/// For how many seconds more the answer may be shown without asking (0: it is
/// asked about every time, by its ETag); None: it may not be kept at all.
fn keep_seconds(headers: &HeaderMap) -> Option<u64> {
    let text = |name| headers.get(name).and_then(|v| v.to_str().ok());
    let control = text(CACHE_CONTROL).unwrap_or_default().to_ascii_lowercase();
    let directives = || control.split(',').map(str::trim);
    if directives().any(|d| d == "no-store") {
        return None;
    }
    if directives().any(|d| d == "no-cache") {
        return Some(0);
    }
    let max_age = directives().find_map(|d| d.strip_prefix("max-age=")?.trim_matches('"').parse::<u64>().ok()).unwrap_or(0);
    let age = text(AGE).and_then(|a| a.parse().ok()).unwrap_or(0);
    // A year at most, whatever a server says: no overflow, no forever.
    Some(max_age.min(31_536_000).saturating_sub(age))
}

fn is_picture(data: &[u8]) -> bool {
    data.starts_with(&[0xFF, 0xD8, 0xFF]) || data.starts_with(b"\x89PNG\r\n\x1a\n")
}

/// `{"error":{"code":498,"message":"Token Invalid.",…}}`
fn esri_error(data: &[u8]) -> Option<(u16, String)> {
    let body: serde_json::Value = serde_json::from_slice(data).ok()?;
    let error = body.get("error")?;
    let code = u16::try_from(error.get("code")?.as_u64()?).ok()?;
    Some((code, error.get("message").and_then(|m| m.as_str()).unwrap_or_default().to_string()))
}

fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// Esri for the tests: answers each connection with the next of `answers`
/// and keeps what it was asked.
#[cfg(test)]
pub mod fake {
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{Arc, Mutex};

    pub const JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3];
    pub const BAD_KEY: &[u8] = br#"{"error":{"code":498,"message":"Token Invalid.","details":["my-key"]}}"#;

    pub fn esri(answers: Vec<(&'static str, &'static str, &'static [u8])>) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/tile", listener.local_addr().unwrap());
        let asked = Arc::new(Mutex::new(Vec::new()));
        let log = asked.clone();
        std::thread::spawn(move || {
            for (status, headers, body) in answers {
                let Ok((mut stream, _)) = listener.accept() else { return };
                log.lock().unwrap().push(answer(&mut stream, status, headers, body));
            }
        });
        (base, asked)
    }

    /// Reads one request and answers it; what was asked.
    pub fn answer(stream: &mut TcpStream, status: &str, headers: &str, body: &[u8]) -> String {
        let mut request = Vec::new();
        let mut part = [0u8; 1024];
        while !request.ends_with(b"\r\n\r\n") {
            let n = stream.read(&mut part).expect("a whole request");
            assert!(n > 0, "a whole request");
            request.extend_from_slice(&part[..n]);
        }
        let head = format!("HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n", body.len());
        let _ = stream.write_all(head.as_bytes()).and_then(|()| stream.write_all(body));
        String::from_utf8_lossy(&request).into_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::fake::{esri, BAD_KEY, JPEG};
    use super::*;
    use crate::test_support::ScratchDir;

    const KEY: &str = "my-key";
    /// What `db_with_key` stores for it.
    const STAMP: &str = "plain:my-key";
    const DAY: &str = "Cache-Control: max-age=86400\r\nETag: \"one\"\r\n";

    fn db_with_key() -> Mutex<Connection> {
        let conn = crate::db::test_db();
        keep_key(&conn, None, KEY).unwrap();
        Mutex::new(conn)
    }

    fn kept(conn: &Connection) -> Option<String> {
        settings::get_setting(conn, SETTING).unwrap()
    }

    #[test]
    fn the_key_follows_the_vaults_encryption() {
        let conn = crate::db::test_db();
        let vault = [7u8; 32];
        assert_eq!(key(&conn, None).unwrap(), None);
        // Nothing to seal or open yet.
        seal_key(&conn, &vault).unwrap();
        unseal_key(&conn, &vault).unwrap();
        assert_eq!(kept(&conn), None);

        keep_key(&conn, None, KEY).unwrap();
        assert_eq!(key(&conn, None).unwrap().as_deref(), Some(KEY));
        // Encryption on: sealed, once, and read only with the vault's key.
        seal_key(&conn, &vault).unwrap();
        let sealed = kept(&conn).unwrap();
        assert!(sealed.starts_with(SEALED) && !sealed.contains(KEY) && !sealed.contains(&hex::encode(KEY)));
        seal_key(&conn, &vault).unwrap();
        assert_eq!(kept(&conn).unwrap(), sealed);
        assert_eq!(key(&conn, Some(&vault)).unwrap().as_deref(), Some(KEY));
        assert_eq!(key(&conn, None).unwrap(), None, "the vault is locked");
        assert_eq!(key(&conn, Some(&[8; 32])).unwrap(), None, "another vault's");
        // A key that does not open does not stand in the way of Disable.
        unseal_key(&conn, &[8; 32]).unwrap();
        assert_eq!(kept(&conn).unwrap(), sealed);
        // Encryption off: in the clear again.
        unseal_key(&conn, &vault).unwrap();
        assert_eq!(key(&conn, None).unwrap().as_deref(), Some(KEY));
        // Kept under an encrypted vault at once.
        keep_key(&conn, Some(&vault), "other").unwrap();
        assert!(kept(&conn).unwrap().starts_with(SEALED));
        settings::set_setting(&conn, SETTING, "sealed:zz").unwrap();
        assert_eq!(key(&conn, Some(&vault)).unwrap(), None);
    }

    #[test]
    fn forgetting_the_key_takes_its_tiles_and_no_others() {
        let conn = crate::db::test_db();
        let tiles = ScratchDir::new("satellite_forget");
        keep_key(&conn, None, KEY).unwrap();
        for layer in [LAYER, "osm"] {
            tile_cache::save_tile(&tiles, layer, 1, 0, 0, JPEG).unwrap();
        }
        forget_key(&conn, &tiles).unwrap();
        assert_eq!(key(&conn, None).unwrap(), None);
        assert!(!tiles.join(LAYER).exists() && tiles.join("osm").exists());
        // No tiles yet: nothing to take.
        forget_key(&conn, &tiles).unwrap();
        // Tiles that cannot be taken are said, and the key is there to try again.
        keep_key(&conn, None, KEY).unwrap();
        std::fs::write(tiles.join(LAYER), b"a file").unwrap();
        assert!(forget_key(&conn, &tiles).is_err());
        assert!(key(&conn, None).unwrap().is_some());
    }

    #[test]
    fn a_key_is_one_word_of_plain_letters() {
        assert_eq!(parse_key("  AAPT3x-_.~ab\n"), Some("AAPT3x-_.~ab"));
        for not in ["", "  ", "two words", "ключ", "a\u{7}b"] {
            assert_eq!(parse_key(not), None, "{not:?}");
        }
        assert_eq!(parse_key(&"a".repeat(MAX_KEY + 1)), None);
    }

    #[test]
    fn a_tile_is_kept_while_its_headers_allow_then_asked_by_its_etag() {
        let tiles = ScratchDir::new("satellite_cache");
        let db = db_with_key();
        let (base, asked) = esri(vec![
            ("200 OK", DAY, JPEG),
            ("304 Not Modified", DAY, b""),
            ("200 OK", "Cache-Control: no-store\r\nETag: \"two\"\r\n", b"\x89PNG\r\n\x1a\nnew"),
        ]);
        let get = || tile(&base, &tiles, &db, (KEY, STAMP), (3, 4, 2));
        assert_eq!(get().unwrap(), JPEG);
        assert_eq!(get().unwrap(), JPEG);
        assert_eq!(asked.lock().unwrap().len(), 1, "the second came from the cache");
        // Row before column, no grey picture, the key.
        assert!(asked.lock().unwrap()[0].starts_with("GET /tile/3/2/4?blankTile=false&token=my-key "), "{}", asked.lock().unwrap()[0]);
        assert!(!asked.lock().unwrap()[0].to_lowercase().contains("if-none-match"));

        let expire = || {
            let (data, kept) = tile_cache::get_dated_tile(&tiles, LAYER, 3, 4, 2).unwrap();
            assert!(kept.until > unix_now() + 86_000 && kept.until <= unix_now() + 86_400);
            tile_cache::save_dated_tile(&tiles, LAYER, 3, 4, 2, &data, &tile_cache::Kept { until: unix_now() - 1, ..kept }).unwrap();
        };
        // Past its time: asked whether it changed. It did not, and lives on.
        expire();
        assert_eq!(get().unwrap(), JPEG);
        assert!(asked.lock().unwrap()[1].to_lowercase().contains("if-none-match: \"one\""), "{}", asked.lock().unwrap()[1]);
        assert_eq!(get().unwrap(), JPEG);
        assert_eq!(asked.lock().unwrap().len(), 2);
        // It changed, and the new one may not be kept: nothing is.
        expire();
        assert_eq!(get().unwrap(), b"\x89PNG\r\n\x1a\nnew");
        assert!(tile_cache::get_dated_tile(&tiles, LAYER, 3, 4, 2).is_none());
        // Nobody answers any more: no tile, and no key in the words.
        let TileError::None(why) = get().unwrap_err() else { panic!("no refusal") };
        assert!(!why.contains(KEY) && !why.contains("http://"), "{why}");
    }

    /// May be kept but not shown unasked: asked about by its ETag, and the
    /// answer "unchanged", with or without a time of its own, brings no bytes.
    #[test]
    fn a_tile_out_of_date_at_once_is_kept_for_its_etag() {
        let tiles = ScratchDir::new("satellite_revalidate");
        let db = db_with_key();
        let (base, asked) = esri(vec![
            ("200 OK", "Cache-Control: max-age=0, must-revalidate\r\nETag: \"one\"\r\n", JPEG),
            ("304 Not Modified", "", b""),
            ("304 Not Modified", "Cache-Control: no-store\r\n", b""),
            ("200 OK", "", JPEG),
        ]);
        let get = || tile(&base, &tiles, &db, (KEY, STAMP), (3, 4, 2)).unwrap();
        for _ in 0..4 {
            assert_eq!(get(), JPEG);
        }
        let by_etag: Vec<bool> = asked.lock().unwrap().iter().map(|a| a.to_lowercase().contains("if-none-match: \"one\"")).collect();
        assert_eq!(by_etag, [false, true, true, false], "no longer kept once it may not be");
        // No time and no ETag: of no use on the disk.
        assert!(!tiles.join("esri/3/4/2.png").exists());
    }

    /// The key removed while Esri was answering: the tile is drawn, and is
    /// not left on the disk after "the imagery is deleted".
    #[test]
    fn a_tile_that_comes_after_the_key_is_gone_is_not_kept() {
        let tiles = ScratchDir::new("satellite_late");
        let db = db_with_key();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/tile", listener.local_addr().unwrap());
        std::thread::scope(|s| {
            let late = s.spawn(|| tile(&base, &tiles, &db, (KEY, STAMP), (3, 4, 2)));
            let (mut stream, _) = listener.accept().unwrap();
            forget_key(&db.lock().unwrap(), &tiles).unwrap();
            super::fake::answer(&mut stream, "200 OK", DAY, JPEG);
            assert_eq!(late.join().unwrap().unwrap(), JPEG);
        });
        assert!(!tiles.join("esri/3/4/2.png").exists() && !tiles.join("esri/3/4/2.kept").exists());
    }

    /// A tile asked for with the old key and come after another took its
    /// place stays nowhere; a refusal of the old key, come as late, leaves
    /// the new one's tiles (#443).
    #[test]
    fn a_late_answer_for_a_key_replaced_touches_nothing_of_the_new_one() {
        let tiles = ScratchDir::new("satellite_replaced");
        let db = db_with_key();
        let fresh = tile_cache::Kept { until: unix_now() + 3600, etag: None };
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/tile", listener.local_addr().unwrap());
        let replaced_meanwhile = |status: &str, body: &[u8]| {
            std::thread::scope(|s| {
                let late = s.spawn(|| tile(&base, &tiles, &db, (KEY, STAMP), (3, 4, 2)));
                let (mut stream, _) = listener.accept().unwrap();
                {
                    let conn = db.lock().unwrap();
                    forget_key(&conn, &tiles).unwrap();
                    take_key(&conn, None, "new-key", &tiles).unwrap();
                }
                tile_cache::save_dated_tile(&tiles, LAYER, 1, 0, 0, JPEG, &fresh).unwrap();
                super::fake::answer(&mut stream, status, DAY, body);
                let _ = late.join().unwrap();
            });
            keep_key(&db.lock().unwrap(), None, KEY).unwrap();
        };
        replaced_meanwhile("200 OK", JPEG);
        assert!(tile_cache::get_dated_tile(&tiles, LAYER, 3, 4, 2).is_none(), "the old key's tile");
        assert!(tile_cache::get_dated_tile(&tiles, LAYER, 1, 0, 0).is_some());
        replaced_meanwhile("200 OK", BAD_KEY);
        assert!(tile_cache::get_dated_tile(&tiles, LAYER, 1, 0, 0).is_some(), "the new key's tiles stay");
        // The key still stored, refused: its tiles go.
        let (base, _) = esri(vec![("200 OK", "", BAD_KEY)]);
        assert!(tile(&base, &tiles, &db, (KEY, STAMP), (2, 0, 0)).is_err());
        assert!(tile_cache::get_dated_tile(&tiles, LAYER, 1, 0, 0).is_none());
    }

    #[test]
    fn a_key_is_read_with_what_is_stored_for_it() {
        let conn = crate::db::test_db();
        assert_eq!(key_stamped(&conn, None).unwrap(), None);
        keep_key(&conn, None, KEY).unwrap();
        assert_eq!(key_stamped(&conn, None).unwrap(), Some((KEY.to_string(), STAMP.to_string())));
        // Sealed: the stamp is the sealed text, and anew at every sealing.
        let vault = [5u8; 32];
        seal_key(&conn, &vault).unwrap();
        let (key, first) = key_stamped(&conn, Some(&vault)).unwrap().unwrap();
        assert_eq!(key, KEY);
        assert!(first.starts_with(SEALED));
        keep_key(&conn, Some(&vault), KEY).unwrap();
        assert_ne!(key_stamped(&conn, Some(&vault)).unwrap().unwrap().1, first);
        // Sealed under a key the vault no longer has: none.
        assert_eq!(key_stamped(&conn, None).unwrap(), None);
    }

    /// The key is in the address: it goes nowhere else.
    #[test]
    fn a_redirect_is_not_followed() {
        let tiles = ScratchDir::new("satellite_redirect");
        let (elsewhere, asked) = esri(vec![("200 OK", DAY, JPEG)]);
        let to: &'static str = Box::leak(format!("Location: {elsewhere}/stolen\r\n").into_boxed_str());
        let (base, _) = esri(vec![("302 Found", to, b"")]);
        assert!(matches!(tile(&base, &tiles, &db_with_key(), (KEY, STAMP), (3, 4, 2)), Err(TileError::None(_))));
        assert!(asked.lock().unwrap().is_empty());
    }

    /// Past its time and no network: not shown, though it is there.
    #[test]
    fn a_tile_past_its_time_is_not_shown_without_esri() {
        let tiles = ScratchDir::new("satellite_stale");
        tile_cache::save_dated_tile(&tiles, LAYER, 1, 0, 0, JPEG, &tile_cache::Kept { until: 5, etag: None }).unwrap();
        let (base, _) = esri(vec![]);
        assert!(matches!(tile(&base, &tiles, &db_with_key(), (KEY, STAMP), (1, 0, 0)), Err(TileError::None(_))));
        // "Unchanged", about nothing: no tile either.
        let (base, _) = esri(vec![("304 Not Modified", DAY, b"")]);
        assert!(matches!(tile(&base, &tiles, &db_with_key(), (KEY, STAMP), (1, 1, 0)), Err(TileError::None(_))));
    }

    /// A key Esri calls invalid or missing takes the tiles it brought; a
    /// refusal of another kind (over the limit, too many asked) leaves them
    /// for their time (#443).
    #[test]
    fn a_dead_key_takes_its_tiles() {
        let tiles = ScratchDir::new("satellite_dead");
        let fresh = tile_cache::Kept { until: unix_now() + 3600, etag: None };
        let left = |status, body: &'static [u8]| {
            tile_cache::save_dated_tile(&tiles, LAYER, 1, 0, 0, JPEG, &fresh).unwrap();
            tile_cache::save_tile(&tiles, "osm", 1, 0, 0, JPEG).unwrap();
            let (base, _) = esri(vec![(status, "", body)]);
            assert!(matches!(tile(&base, &tiles, &db_with_key(), (KEY, STAMP), (2, 0, 0)), Err(TileError::Refused { .. })));
            assert!(tiles.join("osm").exists(), "another layer's stay");
            tile_cache::get_dated_tile(&tiles, LAYER, 1, 0, 0).is_some()
        };
        assert!(!left("200 OK", BAD_KEY));
        assert!(!left("200 OK", br#"{"error":{"code":499,"message":"Token Required"}}"#));
        assert!(left("200 OK", br#"{"error":{"code":403,"message":"over its limit"}}"#));
        assert!(left("429 Too Many Requests", b""));
        assert!(left("401 Unauthorized", b""));
    }

    /// Another key is another account: the old one's tiles go. The same key
    /// again keeps them (#443).
    #[test]
    fn another_key_takes_the_old_ones_tiles() {
        let conn = crate::db::test_db();
        let tiles = ScratchDir::new("satellite_take");
        let vault = [3u8; 32];
        take_key(&conn, Some(&vault), KEY, &tiles).unwrap();
        tile_cache::save_tile(&tiles, LAYER, 1, 0, 0, JPEG).unwrap();
        take_key(&conn, Some(&vault), KEY, &tiles).unwrap();
        assert!(tiles.join(LAYER).exists(), "the same key");
        take_key(&conn, Some(&vault), "other-key", &tiles).unwrap();
        assert!(!tiles.join(LAYER).exists());
        assert_eq!(key(&conn, Some(&vault)).unwrap().as_deref(), Some("other-key"));
        // Tiles that cannot be taken are said, and the old key stays.
        std::fs::write(tiles.join(LAYER), b"a file").unwrap();
        assert!(take_key(&conn, Some(&vault), KEY, &tiles).is_err());
        assert_eq!(key(&conn, Some(&vault)).unwrap().as_deref(), Some("other-key"));
    }

    #[test]
    fn a_refusal_is_no_picture_whatever_the_status_and_never_says_the_key() {
        let tiles = ScratchDir::new("satellite_refused");
        let refused = |status, body| {
            let (base, _) = esri(vec![(status, DAY, body)]);
            let e = tile(&base, &tiles, &db_with_key(), (KEY, STAMP), (3, 4, 2)).unwrap_err();
            assert!(tile_cache::get_dated_tile(&tiles, LAYER, 3, 4, 2).is_none(), "nothing kept");
            e
        };
        let no = |code, message: &str| TileError::Refused { code, message: message.into() };
        assert_eq!(refused("200 OK", BAD_KEY), no(498, "Token Invalid."));
        assert_eq!(refused("200 OK", br#"{"error":{"code":403,"message":"my-key is over its limit"}}"#), no(403, "… is over its limit"));
        assert_eq!(refused("400 Bad Request", BAD_KEY), no(498, "Token Invalid."));
        assert_eq!(refused("401 Unauthorized", b"<html>"), no(401, ""));
        assert_eq!(refused("429 Too Many Requests", b""), no(429, ""));
        // Not the key's fault: a gap in the map, no more.
        for (status, body) in [
            ("404 Not Found", &b"<html>"[..]),
            ("200 OK", br#"{"error":{"code":404,"message":"Tile not found"}}"#),
            // The storage behind Esri, of a tile it does not have; a proxy.
            ("403 Forbidden", b"<?xml version=\"1.0\"?><Error><Code>AccessDenied</Code></Error>"),
            ("407 Proxy Authentication Required", b""),
            ("408 Request Timeout", b""),
            ("400 Bad Request", b"<html>"),
            ("500 Internal Server Error", b""),
            ("302 Found", b""),
            ("200 OK", b"<html>a login page"),
            ("200 OK", br#"{"error":{"code":500,"message":"Error"}}"#),
            ("200 OK", br#"{"error":{}}"#),
        ] {
            assert!(matches!(refused(status, body), TileError::None(_)), "{status}");
        }
    }

    #[test]
    fn a_key_is_checked_with_one_tile() {
        let (base, asked) = esri(vec![("200 OK", DAY, JPEG), ("200 OK", "", BAD_KEY)]);
        assert_eq!(check(&base, KEY), Ok(()));
        assert!(asked.lock().unwrap()[0].starts_with("GET /tile/0/0/0?"));
        assert!(matches!(check(&base, KEY), Err(TileError::Refused { code: 498, .. })));
    }

    #[test]
    fn the_headers_say_how_long() {
        let keep = |pairs: &[(&'static str, &'static str)]| {
            keep_seconds(&pairs.iter().map(|(k, v)| (k.parse().unwrap(), v.parse().unwrap())).collect::<HeaderMap>())
        };
        assert_eq!(keep(&[("cache-control", "public, Max-Age=600")]), Some(600));
        assert_eq!(keep(&[("cache-control", "max-age=600"), ("age", "100")]), Some(500));
        assert_eq!(keep(&[("cache-control", "max-age=99999999999")]), Some(31_536_000));
        for ask in ["max-age=600, no-cache", "max-age=0, must-revalidate", "public", "max-age=soon"] {
            assert_eq!(keep(&[("cache-control", ask)]), Some(0), "{ask}");
        }
        assert_eq!(keep(&[("cache-control", "max-age=600"), ("age", "700")]), Some(0));
        assert_eq!(keep(&[]), Some(0));
        assert_eq!(keep(&[("cache-control", "max-age=600, No-Store")]), None);
    }
}
