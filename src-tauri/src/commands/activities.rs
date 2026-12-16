use tauri::{AppHandle, Manager, State};

use crate::db;
use crate::models::activity::{
    Activity, ActivityFilters, ActivityLocation, ActivitySummary, ActivityUpdate, DaySummary,
};
use crate::models::exercise_set::ExerciseSet;
use crate::models::hrv_sample::HrvSample;
use crate::models::lap::Lap;
use crate::models::swim_length::SwimLength;
use crate::models::time_in_zone::TimeInZone;
use crate::models::trackpoint::TrackPointColumns;
use crate::error::CommandError;
use crate::geocoding::LocationHit;
use crate::state::AppState;

#[tauri::command]
pub fn get_activities(
    filters: ActivityFilters,
    state: State<AppState>,
) -> Result<Vec<ActivitySummary>, CommandError> {
    get_activities_core(&state, &filters)
}

pub(crate) fn get_activities_core(
    state: &AppState,
    filters: &ActivityFilters,
) -> Result<Vec<ActivitySummary>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(db::activities::get_activities(&conn, filters).map_err(|e| e.to_string())?)
}

/// The app's words for an activity id that names nothing.
pub(crate) fn activity_not_found(id: &str) -> CommandError {
    CommandError::coded("activity.notFound", format!("Activity not found: {id}")).param("id", id)
}

#[tauri::command]
pub fn get_activity_detail(
    id: String,
    state: State<AppState>,
) -> Result<ActivityDetail, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;

    let activity = db::activities::get_activity_by_id(&conn, &id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| activity_not_found(&id))?;

    let trackpoints = db::trackpoints::get_trackpoints_columnar(&conn, &id)
        .map_err(|e| e.to_string())?;

    let laps = db::laps::get_laps(&conn, &id).map_err(|e| e.to_string())?;
    let legs = db::multisport_legs::get_legs(&conn, &id).map_err(|e| e.to_string())?;
    let lengths = db::swim_lengths::get_swim_lengths(&conn, &id).map_err(|e| e.to_string())?;
    let sets = db::exercise_sets::get_exercise_sets(&conn, &id).map_err(|e| e.to_string())?;
    let mut time_in_zones = db::time_in_zones::get_time_in_zones(&conn, &id).map_err(|e| e.to_string())?;
    // No HR rows from the device (Zwift, Syzify's own rides): worked out
    // from the heart rate on the recovery load's tops, fitted to the timer
    // (#298). Rows the
    // device did write — even all zero — stay its word; they come back
    // with an id, these without one.
    if !time_in_zones.iter().any(|z| z.zone_type == "hr") {
        let worked_out = db::training_load::hr_zones_from_stream(
            &conn,
            &id,
            &activity.start_time,
            &activity.sport_type,
            activity.duration_s,
            &trackpoints.t,
            &trackpoints.hr,
        )
        .map_err(|e| e.to_string())?;
        time_in_zones.extend(worked_out);
    }
    let hrv_samples = db::hrv_samples::get_hrv_samples(&conn, &id).map_err(|e| e.to_string())?;
    let gear_id = db::gear::gear_of_activity(&conn, &id).map_err(|e| e.to_string())?;
    let is_multisport = db::multisport_legs::is_multisport(&conn, &id).map_err(|e| e.to_string())?;
    let has_fit = db::raw_files::source_fit(&conn, &id).map_err(|e| e.to_string())?.is_some();
    let recent_power = if activity.threshold_power_w.is_some() {
        let peers = crate::import::power_summary::ftp_peers(&activity.sport_type);
        db::activities::recent_power_activities(&conn, &id, &peers, db::activities::RECENT_POWER_RIDES)
            .map_err(|e| e.to_string())?
    } else {
        Vec::new()
    };

    Ok(ActivityDetail {
        activity,
        trackpoints,
        laps,
        legs,
        lengths,
        sets,
        time_in_zones,
        hrv_samples,
        recent_power,
        gear_id,
        is_multisport,
        has_fit,
    })
}

#[derive(serde::Serialize)]
pub struct ActivityDetail {
    pub activity: Activity,
    pub trackpoints: TrackPointColumns,
    /// The gear item the activity is on (ADR 0003); None when unassigned.
    pub gear_id: Option<String>,
    /// A multisport whole (merged container or FIT-native file): the one
    /// rule the backend applies, so the page offers no gear exactly when
    /// the command would refuse it.
    pub is_multisport: bool,
    /// The file the activity was imported from is a FIT: the page offers it
    /// for export (#447).
    pub has_fit: bool,
    pub laps: Vec<Lap>,
    pub legs: Vec<crate::models::multisport_leg::MultisportLeg>,
    pub lengths: Vec<SwimLength>,
    pub sets: Vec<ExerciseSet>,
    pub time_in_zones: Vec<TimeInZone>,
    pub hrv_samples: Vec<HrvSample>,
    /// The newest earlier activities with an FTP, newest first, for the
    /// "recorded with a different FTP" hint (#139); empty when none.
    pub recent_power: Vec<db::activities::PreviousPower>,
}

#[tauri::command]
pub fn update_activity(
    id: String,
    updates: ActivityUpdate,
    state: State<AppState>,
) -> Result<(), CommandError> {
    update_activity_core(&state, &id, &updates)
}

/// The State-free part of `update_activity`, testable against a bare
/// [`AppState`].
pub(crate) fn update_activity_core(state: &AppState, id: &str, updates: &ActivityUpdate) -> Result<(), CommandError> {
    use crate::models::activity::has_simulated_course;
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    // The sport before the write: the edit modal sends sport_type on every
    // save, changed or not, so "changed" is decided here, not by presence.
    let before = db::segments::activity_sport(&conn, id).map_err(|e| e.to_string())?;
    db::activities::update_activity(&conn, id, updates).map_err(|e| e.to_string())?;
    // A sport change flips whether this activity earns running distance PBs —
    // recompute (or clear) its best-effort splits so records stay correct.
    if let Some(sport) = updates.sport_type.as_deref() {
        db::best_efforts::recompute_for_activity(&conn, id).map_err(|e| e.to_string())?;
        // Segment efforts are sport-scoped too: drop the ones earned under
        // the old sport and rematch against the new sport's segments.
        db::segment_efforts::rematch_activity(&conn, id).map_err(|e| e.to_string())?;
        // Just turned into a simulated course (#190): the name the geocoder
        // gave it was for a real place the ride never was. Only on the
        // change — a save that keeps the sport must keep a typed name.
        let was_real = !before.as_deref().is_some_and(has_simulated_course);
        if was_real && has_simulated_course(sport) {
            let geocoder_on = crate::import::geocoding::geocoding_enabled(&conn);
            db::activities::scrub_simulated_course(&conn, Some(id), geocoder_on).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn delete_activity(id: String, state: State<AppState>) -> Result<(), CommandError> {
    delete_activity_core(&state, &id)
}

/// Combine several standalone same-day activities into one triathlon
/// container. Returns the new container's id (the frontend navigates to it).
#[tauri::command]
pub fn merge_into_triathlon(
    activity_ids: Vec<String>,
    state: State<AppState>,
) -> Result<String, CommandError> {
    let new_id = uuid::Uuid::new_v4().to_string();
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(db::multisport_legs::merge_into_triathlon(&mut conn, &new_id, &activity_ids).map_err(|e| e.to_string())?)
}

/// Reverse a merge: free the legs and delete the container.
#[tauri::command]
pub fn unmerge_triathlon(id: String, state: State<AppState>) -> Result<(), CommandError> {
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(db::multisport_legs::unmerge(&mut conn, &id).map_err(|e| e.to_string())?)
}

/// The State-free part of delete, testable against a bare [`AppState`].
pub(crate) fn delete_activity_core(state: &AppState, id: &str) -> Result<(), CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;

    // Remove photo files from vault before deleting the activity row
    // (DB rows themselves are removed via ON DELETE CASCADE on photo.activity_id)
    if let Ok(photos) = db::photos::get_photos_for_activity(&conn, id) {
        for p in &photos {
            let _ = std::fs::remove_file(state.vault_path.join(&p.path_in_vault));
            if let Some(thumb) = &p.thumbnail_path {
                let _ = std::fs::remove_file(state.vault_path.join(thumb));
            }
        }
    }
    let _ = std::fs::remove_dir_all(state.vault_path.join("photos").join(id));

    // Remove the raw source files and their rows too. The FK is ON DELETE SET
    // NULL, so leaving the rows would (a) keep the file's hash in the dedup
    // index forever — the same workout could never be imported again, silently
    // Skipped — and (b) leave the GPS track sitting in raw/ after the user
    // deleted it.
    if let Ok(raws) = db::raw_files::get_raw_files_for_activity(&conn, id) {
        for r in &raws {
            let _ = std::fs::remove_file(state.vault_path.join(&r.path_in_vault));
            // Crash-drift sibling (x ↔ x.enc): the DB path can lag the disk
            // name after an interrupted encryption toggle — remove both.
            let sibling = match r.path_in_vault.strip_suffix(".enc") {
                Some(plain) => plain.to_string(),
                None => format!("{}.enc", r.path_in_vault),
            };
            let _ = std::fs::remove_file(state.vault_path.join(&sibling));
        }
    }
    db::raw_files::delete_for_activity(&conn, id).map_err(|e| e.to_string())?;

    Ok(db::activities::delete_activity(&conn, id).map_err(|e| e.to_string())?)
}

#[tauri::command]
pub fn get_calendar_data(
    year: i32,
    month: u32,
    filters: Option<ActivityFilters>,
    state: State<AppState>,
) -> Result<Vec<DaySummary>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let filters = filters.unwrap_or_default();
    Ok(db::activities::get_calendar_data(&conn, year, month, &filters).map_err(|e| e.to_string())?)
}

// Sport-type and best-effort recomputes are no longer manual actions: they run
// as one-time startup backfills (see configure_and_migrate in lib.rs). The
// db-layer functions (db::activities::recompute_sport_types,
// db::best_efforts::recompute_running) live on for those backfills.

#[tauri::command]
pub fn get_used_sport_types(state: State<AppState>) -> Result<Vec<String>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(db::activities::get_used_sport_types(&conn).map_err(|e| e.to_string())?)
}

#[tauri::command]
pub fn get_activity_year_range(
    state: State<AppState>,
) -> Result<Option<(i32, i32)>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(db::activities::get_activity_year_range(&conn).map_err(|e| e.to_string())?)
}

#[tauri::command]
pub fn get_activity_record_badges(
    id: String,
    state: State<AppState>,
) -> Result<Vec<crate::models::activity::RecordBadge>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(db::activities::get_record_badges(&conn, &id).map_err(|e| e.to_string())?)
}

/// The activity's mean-max power curve plus its sport group's all-time
/// envelope, in one fetch — the Power Curve panel always draws them together.
#[tauri::command]
pub fn get_power_curve(
    id: String,
    state: State<AppState>,
) -> Result<crate::models::power_curve::PowerCurveData, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(db::power_curve::get_data(&conn, &id).map_err(|e| e.to_string())?)
}

#[tauri::command]
pub fn get_adjacent_activities(
    id: String,
    state: State<AppState>,
) -> Result<AdjacentActivities, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let (prev_id, next_id) =
        db::activities::get_adjacent_activity_ids(&conn, &id).map_err(|e| e.to_string())?;
    Ok(AdjacentActivities { prev_id, next_id })
}

#[derive(serde::Serialize)]
pub struct AdjacentActivities {
    pub prev_id: Option<String>,
    pub next_id: Option<String>,
}

#[tauri::command]
pub fn get_activity_locations(
    filters: Option<ActivityFilters>,
    state: State<AppState>,
) -> Result<Vec<ActivityLocation>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let filters = filters.unwrap_or_default();
    Ok(db::activities::get_activity_start_locations(&conn, &filters).map_err(|e| e.to_string())?)
}

#[derive(serde::Serialize)]
pub struct LocationUpdateResult {
    pub geocoded: bool,
    /// Not geocoded because the user keeps geocoding off — a choice, not
    /// a failure, and the UI must not call it a network problem.
    pub geocoding_off: bool,
    pub location_name: String,
}

/// Waits for the shared Nominatim slot and then blocks on HTTP, so it runs
/// on the blocking pool: neither the main thread nor an async worker (a
/// sync fn marked `async` would run inline on one) sits through it.
#[tauri::command]
pub async fn update_activity_location<R: tauri::Runtime>(
    id: String,
    location_text: String,
    app: AppHandle<R>,
) -> Result<LocationUpdateResult, CommandError> {
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        update_activity_location_core(&state, &id, &location_text, crate::geocoding::forward_geocode)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

/// Free text typed into the Location field without picking a suggestion
/// is filed under the locality of its best match — "Mahmutlar cebeci 6"
/// becomes "Mahmutlar, Alanya" with that match's coordinates — not under
/// the match's own name ("Cebeci Towers" is not what was meant) and not
/// the raw text (a house address is no library label). Picking from the
/// list is the way to store a precise name, see set_activity_location_named.
/// The State-free part, testable against a bare [`AppState`].
pub(crate) fn update_activity_location_core(
    state: &AppState,
    id: &str,
    location_text: &str,
    geocode: impl Fn(&str) -> Result<(f64, f64, String), String>,
) -> Result<LocationUpdateResult, CommandError> {
    let trimmed = location_text.trim().to_string();
    if trimmed.is_empty() {
        // Clear location
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        db::activities::clear_location(&conn, id).map_err(|e| e.to_string())?;
        return Ok(LocationUpdateResult {
            geocoded: false,
            geocoding_off: false,
            location_name: String::new(),
        });
    }

    // Forward geocoding sends the typed text to nominatim.openstreetmap.org —
    // gated behind the same Settings toggle as the background pass (PRD §16:
    // no network call the user didn't opt into). Toggle off, like a network
    // failure, degrades to saving the text as typed. Read the toggle and drop
    // the lock BEFORE the network call — never hold the DB mutex across it.
    let allowed = {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        crate::import::geocoding::geocoding_enabled(&conn)
    };
    let resolved = if allowed { geocode(&trimmed).ok() } else { None };

    match resolved {
        Some((lat, lon, locality)) => {
            let conn = state.db.lock().map_err(|e| e.to_string())?;
            let updates = ActivityUpdate {
                title: None,
                notes: None,
                sport_type: None,
                location_name: Some(locality.clone()),
                start_lat: Some(lat),
                start_lon: Some(lon),
            };
            db::activities::update_activity(&conn, id, &updates).map_err(|e| e.to_string())?;
            Ok(LocationUpdateResult {
                geocoded: true,
                geocoding_off: false,
                location_name: locality,
            })
        }
        None => {
            // Geocoding off or network failure — save the text as-is; the
            // coordinates already on the row, if any, stay (None = untouched).
            let conn = state.db.lock().map_err(|e| e.to_string())?;
            let updates = ActivityUpdate {
                title: None,
                notes: None,
                sport_type: None,
                location_name: Some(trimmed.clone()),
                start_lat: None,
                start_lon: None,
            };
            db::activities::update_activity(&conn, id, &updates).map_err(|e| e.to_string())?;
            Ok(LocationUpdateResult {
                geocoded: false,
                geocoding_off: !allowed,
                location_name: trimmed,
            })
        }
    }
}

/// Network-bound like update_activity_location: on the blocking pool.
#[tauri::command]
pub async fn set_activity_location_point<R: tauri::Runtime>(
    id: String,
    lat: f64,
    lon: f64,
    app: AppHandle<R>,
) -> Result<LocationUpdateResult, CommandError> {
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        set_activity_location_point_core(&state, &id, lat, lon)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

/// Refuse a place for an activity whose course is simulated (#190): a point
/// of a virtual world names no place. A ride the app recorded along a real
/// route is on the ground and takes one (#413).
/// Uncoded: the UI shows no map for a simulated course, so only a caller
/// of the bare command meets it.
fn refuse_simulated_course(conn: &rusqlite::Connection, id: &str) -> Result<(), CommandError> {
    let (sport, device) = crate::db::activities::sport_and_device(conn, id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "activity not found".to_string())?;
    if !crate::models::activity::on_real_ground(&sport, device.as_deref()) {
        return Err(format!(
            "A {}'s course is simulated — its points name no place",
            crate::models::activity::SportType::from_str(&sport).label().to_lowercase()
        )
        .into());
    }
    Ok(())
}

/// "Set as destination point" on the route map: a picked trackpoint becomes
/// the activity's location — the same (location_name, start_lat, start_lon)
/// triple that manual text entry writes, so the library map and search pick
/// it up with no extra schema. State-free part, testable against a bare
/// [`AppState`].
pub(crate) fn set_activity_location_point_core(
    state: &AppState,
    id: &str,
    lat: f64,
    lon: f64,
) -> Result<LocationUpdateResult, CommandError> {
    if !(lat.is_finite() && lon.is_finite() && (-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lon))
    {
        return Err(format!("invalid coordinates: {lat}, {lon}").into());
    }
    // The map is not shown for a simulated course (#190), but the command
    // is reachable on its own: a point of a virtual world names no place.
    {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        refuse_simulated_course(&conn, id)?;
    }

    // Reverse geocoding sends the picked point to nominatim.openstreetmap.org —
    // gated behind the same Settings toggle as every other lookup (PRD §16).
    // Read the toggle and drop the lock BEFORE the network call.
    let allowed = {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        crate::import::geocoding::geocoding_enabled(&conn)
    };
    let resolved = if allowed {
        crate::geocoding::reverse_geocode(lat, lon).ok().flatten()
    } else {
        None
    };

    // Toggle off, network failure or "Nominatim knows no name here" all
    // degrade to showing the coordinates themselves (~1 m at 5 decimals):
    // the user asked for THIS point, an empty location would discard it.
    let (geocoded, name) = match resolved {
        Some(name) => (true, name),
        None => (false, format!("{lat:.5}, {lon:.5}")),
    };

    let conn = state.db.lock().map_err(|e| e.to_string())?;
    // Asked again under the lock that writes: the sport may have turned
    // virtual during the lookup (#198), and the scrub would not take a
    // name that comes with coordinates off.
    refuse_simulated_course(&conn, id)?;
    let updates = ActivityUpdate {
        title: None,
        notes: None,
        sport_type: None,
        location_name: Some(name.clone()),
        start_lat: Some(lat),
        start_lon: Some(lon),
    };
    db::activities::update_activity(&conn, id, &updates).map_err(|e| e.to_string())?;
    Ok(LocationUpdateResult {
        geocoded,
        geocoding_off: !allowed,
        location_name: name,
    })
}

/// A location query shorter than this is not worth a network round trip;
/// one longer than this is not a place name, and is not sent either.
pub(crate) const LOCATION_SEARCH_MIN_CHARS: usize = 3;
pub(crate) const LOCATION_SEARCH_MAX_CHARS: usize = 200;

/// The search sleeps for its Nominatim slot and then blocks on HTTP — on
/// the main thread that would freeze the UI mid-typing, and a sync fn
/// marked `#[tauri::command(async)]` would run inline on a tokio worker,
/// where `reqwest::blocking` panics in debug builds (it builds and drops a
/// throwaway runtime, which tokio forbids inside a runtime context) and
/// Tauri has no catch_unwind: the invoke promise then never settles. RULE:
/// every command that touches `reqwest::blocking` is an `async fn` that
/// does the work in `spawn_blocking`; the `(async)` attribute is not that.
#[tauri::command]
pub async fn search_locations<R: tauri::Runtime>(
    query: String,
    app: AppHandle<R>,
) -> Result<Vec<LocationHit>, CommandError> {
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        search_locations_core(&state, &query, crate::geocoding::search_locations)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

/// The suggestion list under the Location field: the typed text → hits to
/// pick from. Sends the text to nominatim.openstreetmap.org, so it sits
/// behind the same Settings toggle as every other lookup (PRD §16); toggle
/// off, or a query too short to mean anything, is an empty list and no
/// request. The toggle is read and the lock dropped BEFORE `fetch`. State-
/// free part with the network call injected, testable against a bare
/// [`AppState`].
pub(crate) fn search_locations_core(
    state: &AppState,
    query: &str,
    fetch: impl Fn(&str) -> Result<Vec<LocationHit>, String>,
) -> Result<Vec<LocationHit>, CommandError> {
    let trimmed = query.trim();
    let len = trimmed.chars().count();
    if !(LOCATION_SEARCH_MIN_CHARS..=LOCATION_SEARCH_MAX_CHARS).contains(&len) {
        return Ok(Vec::new());
    }
    let allowed = {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        crate::import::geocoding::geocoding_enabled(&conn)
    };
    if !allowed {
        return Ok(Vec::new());
    }
    Ok(fetch(trimmed)?)
}

#[tauri::command]
pub fn set_activity_location_named(
    id: String,
    name: String,
    lat: f64,
    lon: f64,
    state: State<AppState>,
) -> Result<LocationUpdateResult, CommandError> {
    set_activity_location_named_core(&state, &id, &name, lat, lon)
}

/// A suggestion picked from the list becomes the activity's location: the
/// same (location_name, start_lat, start_lon) triple manual text entry
/// writes, with the coordinates the search already returned — no second
/// geocoding round trip, no network at all. State-free part, testable
/// against a bare [`AppState`].
pub(crate) fn set_activity_location_named_core(
    state: &AppState,
    id: &str,
    name: &str,
    lat: f64,
    lon: f64,
) -> Result<LocationUpdateResult, CommandError> {
    let name = name.trim();
    // Uncoded guards: a picked suggestion always has a name and coordinates.
    if name.is_empty() {
        return Err("empty location name".into());
    }
    if !(lat.is_finite() && lon.is_finite() && (-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lon))
    {
        return Err(format!("invalid coordinates: {lat}, {lon}").into());
    }
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let updates = ActivityUpdate {
        title: None,
        notes: None,
        sport_type: None,
        location_name: Some(name.to_string()),
        start_lat: Some(lat),
        start_lon: Some(lon),
    };
    db::activities::update_activity(&conn, id, &updates).map_err(|e| e.to_string())?;
    Ok(LocationUpdateResult {
        geocoded: true,
        geocoding_off: false,
        location_name: name.to_string(),
    })
}

/// What set_activity_ftp wrote back: the FTP and the two numbers that
/// follow from it.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct FtpUpdateResult {
    pub threshold_power_w: f64,
    pub intensity_factor: f64,
    pub training_stress_score: f64,
}

#[tauri::command]
pub fn set_activity_ftp(id: String, ftp_w: f64, state: State<AppState>) -> Result<FtpUpdateResult, CommandError> {
    set_activity_ftp_core(&state, &id, ftp_w)
}

/// Correct the FTP an activity was recorded with. The device wrote its own
/// FTP, IF and TSS into the file (a Garmin Edge still at 200 W while the
/// rider's FTP was 238), and nothing recomputes them on import — so this
/// is the one place the numbers can be put right: IF = NP / FTP, TSS =
/// duration × NP² / (FTP² × 3600) × 100 — the device's own formula on the
/// stored duration, which is the timer time whenever the file carried one
/// (import prefers total_timer_time, then elapsed, then the track's span).
/// The power time-in-zones are rebuilt from the trackpoints on the Coggan
/// ladder of the new FTP, so the zones card and the charts' fallback
/// follow; the three writes are one transaction, so a failure leaves the
/// old FTP with the old zones rather than a new FTP over stale ones. The
/// raw file stays as recorded; this is a database correction, like a
/// title. Needs normalized power. State-free part, testable against a
/// bare [`AppState`].
pub(crate) fn set_activity_ftp_core(state: &AppState, id: &str, ftp_w: f64) -> Result<FtpUpdateResult, CommandError> {
    if !(ftp_w.is_finite() && (1.0..=2000.0).contains(&ftp_w)) {
        return Err(CommandError::coded("activity.invalidFtp", format!("invalid FTP: {ftp_w}")).param("ftp", ftp_w));
    }
    use crate::import::power_summary::{intensity_and_stress, recompute_power_zones};
    let ftp_w = ftp_w.round();
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let stored = db::activities::power_summary(&conn, id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| activity_not_found(id))?;
    let np = stored.normalized_power_w.filter(|v| v.is_finite() && *v > 0.0).ok_or_else(|| {
        CommandError::coded(
            "activity.ftpNoPower",
            "this activity has no normalized power, so IF and TSS cannot be recomputed",
        )
    })?;
    let positive = |v: Option<f64>| v.filter(|v| v.is_finite() && *v > 0.0);
    // A stored TSS is rescaled, not recomputed: TSS ∝ 1/FTP², so this keeps
    // the time it was figured over — the device's timer, or the track's
    // timer seconds a filled one used (#224) — where the stored duration
    // of a file with no session timer is the track's span, stops and all.
    let training_stress_score = match (positive(stored.threshold_power_w), positive(stored.training_stress_score)) {
        (Some(old_ftp), Some(tss)) => tss * (old_ftp / ftp_w).powi(2),
        _ => {
            let duration_s = positive(stored.duration_s).ok_or_else(|| {
                CommandError::coded(
                    "activity.ftpNoDuration",
                    "this activity has no recorded duration, so TSS cannot be recomputed",
                )
            })?;
            intensity_and_stress(np, ftp_w, Some(duration_s)).1.unwrap_or_default()
        }
    };
    let (intensity_factor, _) = intensity_and_stress(np, ftp_w, None);
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    db::activities::set_power_metrics(&tx, id, ftp_w, intensity_factor, training_stress_score)
        .map_err(|e| e.to_string())?;
    recompute_power_zones(&tx, id, ftp_w).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(FtpUpdateResult {
        threshold_power_w: ftp_w,
        intensity_factor,
        training_stress_score,
    })
}

#[tauri::command]
pub fn search_activities(
    query: String,
    state: State<AppState>,
) -> Result<Vec<ActivitySummary>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(db::activities::search_activities(&conn, &query).map_err(|e| e.to_string())?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::ScratchDir;
    use crate::models::raw_file::RawFile;
    use std::sync::{Arc, Mutex};

    fn test_state(vault: &std::path::Path) -> AppState {
        AppState {
            db: Arc::new(Mutex::new(crate::db::test_db())),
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

    fn state_with_activity() -> (ScratchDir, AppState) {
        let vault = ScratchDir::new("locsearch");
        let state = test_state(&vault);
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "INSERT INTO activity (id, start_time) VALUES ('act-1', '2026-01-01T10:00:00+00:00')",
                [],
            )
            .unwrap();
        }
        (vault, state)
    }

    fn hit(name: &str) -> LocationHit {
        LocationHit {
            name: name.to_string(),
            place: name.to_string(),
            detail: "Alanya, Türkiye".to_string(),
            lat: 36.49,
            lon: 32.09,
            kind: "suburb".to_string(),
        }
    }

    /// The list is the db query as it is: one summary per stored activity,
    /// nothing filled in afterwards.
    #[test]
    fn get_activities_core_lists_the_stored_summaries() {
        let (_vault, state) = state_with_activity();
        let rows = get_activities_core(&state, &ActivityFilters::default()).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "act-1");
        let none = get_activities_core(
            &state,
            &ActivityFilters { search: Some("nowhere".into()), ..Default::default() },
        )
        .unwrap();
        assert!(none.is_empty());
    }

    /// The suggestion search never touches the network for a query too short
    /// to mean anything or with the geocoding toggle off; with it on, the
    /// trimmed query goes out and the hits come back as they are.
    /// The command itself: a query too short to send answers nothing,
    /// without the network.
    #[test]
    fn search_locations_sends_nothing_for_a_short_query() {
        let vault = ScratchDir::new("locsearch_cmd");
        let app = crate::test_support::mock_app_at(&vault);
        let hits = tauri::async_runtime::block_on(search_locations(" ".into(), app.handle().clone())).unwrap();
        assert!(hits.is_empty());
    }

    #[test]
    fn search_locations_core_gates_on_length_and_the_toggle() {
        let (_vault, state) = state_with_activity();
        let calls = std::cell::RefCell::new(Vec::<String>::new());
        let fetch = |q: &str| {
            calls.borrow_mut().push(q.to_string());
            Ok(vec![hit("Mahmutlar")])
        };

        assert!(search_locations_core(&state, "  ma ", fetch).unwrap().is_empty());
        assert!(search_locations_core(&state, "mah", fetch).unwrap().is_empty(), "toggle off");
        assert!(calls.borrow().is_empty(), "no request without the opt-in");

        {
            let conn = state.db.lock().unwrap();
            crate::db::settings::set_setting(&conn, crate::import::geocoding::GEOCODING_SETTING, "true").unwrap();
        }
        let hits = search_locations_core(&state, "  mahmutlar ", fetch).unwrap();
        assert_eq!(hits, vec![hit("Mahmutlar")]);
        assert_eq!(calls.borrow().as_slice(), ["mahmutlar"], "trimmed, sent once");
        // A short query is still short with the toggle on; a novel is not a place.
        assert!(search_locations_core(&state, "ма", fetch).unwrap().is_empty());
        assert!(search_locations_core(&state, &"x".repeat(LOCATION_SEARCH_MAX_CHARS + 1), fetch).unwrap().is_empty());
        assert_eq!(calls.borrow().len(), 1);
        // Network failure surfaces as Err — the UI decides to stay quiet.
        let failing = |_: &str| Err("Nominatim request failed".to_string());
        assert!(search_locations_core(&state, "mah", failing).is_err());
    }

    /// Free text is filed under the locality the geocoder resolves it to,
    /// with its coordinates — not the raw text, not the match's own name.
    #[test]
    fn update_activity_location_core_files_free_text_under_the_resolved_locality() {
        let (_vault, state) = state_with_activity();
        {
            let conn = state.db.lock().unwrap();
            crate::db::settings::set_setting(&conn, crate::import::geocoding::GEOCODING_SETTING, "true").unwrap();
        }
        let geocode = |q: &str| {
            assert_eq!(q, "Mahmutlar cebeci 6", "trimmed text goes out");
            Ok((36.49, 32.09, "Mahmutlar, Alanya".to_string()))
        };
        let result = update_activity_location_core(&state, "act-1", " Mahmutlar cebeci 6 ", geocode).unwrap();
        assert!(result.geocoded);
        assert_eq!(result.location_name, "Mahmutlar, Alanya");
        let conn = state.db.lock().unwrap();
        let (name, lat, lon): (String, f64, f64) = conn
            .query_row(
                "SELECT location_name, start_lat, start_lon FROM activity WHERE id='act-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!((name.as_str(), lat, lon), ("Mahmutlar, Alanya", 36.49, 32.09));
        drop(conn);
        // A failed lookup saves the text alone; the coordinates already on
        // the row stay (a None in ActivityUpdate leaves a column untouched),
        // so a network blip does not knock the activity off the map.
        let failing = |_: &str| Err("Nominatim request failed".to_string());
        let result = update_activity_location_core(&state, "act-1", "Nowhere", failing).unwrap();
        assert!(!result.geocoded);
        assert!(!result.geocoding_off, "a network failure is not an opt-out");
        let conn = state.db.lock().unwrap();
        let (name, lat): (String, Option<f64>) = conn
            .query_row("SELECT location_name, start_lat FROM activity WHERE id='act-1'", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((name.as_str(), lat), ("Nowhere", Some(36.49)));
    }

    /// A corrected FTP rewrites IF and TSS by the device's own formula on the
    /// timer time, and rebuilds the power zones from the trackpoints; the
    /// heart-rate zones the device wrote stay.
    #[test]
    fn set_activity_ftp_core_recomputes_if_tss_and_power_zones() {
        let (_vault, state) = state_with_activity();
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "UPDATE activity SET normalized_power_w = 200, duration_s = 3600, threshold_power_w = 200,
                 intensity_factor = 1.0, training_stress_score = 100 WHERE id = 'act-1'",
                [],
            )
            .unwrap();
            // 30 s at 100 W (Z1 of 250), a 60 s auto-pause with no samples,
            // then 30 s at 240 W (Z4: 225 < 240 ≤ 263), 1 Hz. The pause is
            // elapsed time, not timer time, and must not land in any zone.
            for i in 0..60 {
                let (p, sec) = if i < 30 { (100, i) } else { (240, i + 60) };
                conn.execute(
                    "INSERT INTO trackpoint (activity_id, t, power_w) VALUES ('act-1', ?1, ?2)",
                    rusqlite::params![format!("2026-01-01T10:{:02}:{:02}+00:00", sec / 60, sec % 60), p],
                )
                .unwrap();
            }
            crate::db::time_in_zones::insert_time_in_zones(
                &conn,
                &[
                    crate::models::time_in_zone::TimeInZone { id: None, activity_id: "act-1".into(), zone_type: "hr".into(), zone_index: 0, time_s: 60.0, zone_high_boundary: Some(120.0) },
                    crate::models::time_in_zone::TimeInZone { id: None, activity_id: "act-1".into(), zone_type: "power".into(), zone_index: 0, time_s: 60.0, zone_high_boundary: None },
                ],
            )
            .unwrap();
        }

        let r = set_activity_ftp_core(&state, "act-1", 250.4).unwrap();
        assert_eq!(r.threshold_power_w, 250.0, "rounded to whole watts");
        assert!((r.intensity_factor - 0.8).abs() < 1e-9);
        assert!((r.training_stress_score - 64.0).abs() < 1e-9, "3600 × 200² / (250² × 3600) × 100");

        let conn = state.db.lock().unwrap();
        let (ftp, iff, tss): (f64, f64, f64) = conn
            .query_row(
                "SELECT threshold_power_w, intensity_factor, training_stress_score FROM activity WHERE id='act-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!((ftp, iff), (250.0, 0.8));
        assert!((tss - 64.0).abs() < 1e-9, "the stored 100 at FTP 200, rescaled: 100 × (200/250)²");
        let zones = crate::db::time_in_zones::get_time_in_zones(&conn, "act-1").unwrap();
        let hr: Vec<_> = zones.iter().filter(|z| z.zone_type == "hr").collect();
        assert_eq!(hr.len(), 1, "heart-rate rows untouched");
        let mut power: Vec<_> = zones.iter().filter(|z| z.zone_type == "power").collect();
        power.sort_by_key(|z| z.zone_index);
        assert_eq!(power.len(), 7, "Z1..Z7 on the Coggan ladder");
        let secs: Vec<f64> = power.iter().map(|z| z.time_s).collect();
        assert_eq!(secs, vec![30.0, 0.0, 0.0, 30.0, 0.0, 0.0, 0.0], "the 60 s pause is in no zone");
        assert_eq!(secs.iter().sum::<f64>(), 60.0, "zones sum to timer time, not elapsed");
        let bounds: Vec<Option<f64>> = power.iter().map(|z| z.zone_high_boundary).collect();
        assert_eq!(bounds, vec![Some(138.0), Some(188.0), Some(225.0), Some(263.0), Some(300.0), Some(375.0), None]);
        drop(conn);

        // Garbage in, nothing written.
        assert!(set_activity_ftp_core(&state, "act-1", 0.0).is_err());
        assert!(set_activity_ftp_core(&state, "act-1", f64::NAN).is_err());
        assert_eq!(
            set_activity_ftp_core(&state, "act-1", 5000.0).unwrap_err(),
            CommandError::coded("activity.invalidFtp", "invalid FTP: 5000").param("ftp", 5000.0)
        );
        assert_eq!(
            set_activity_ftp_core(&state, "nope", 240.0).unwrap_err(),
            CommandError::coded("activity.notFound", "Activity not found: nope").param("id", "nope")
        );
        let conn = state.db.lock().unwrap();
        let ftp: f64 = conn.query_row("SELECT threshold_power_w FROM activity WHERE id='act-1'", [], |r| r.get(0)).unwrap();
        assert_eq!(ftp, 250.0);
        // No TSS to rescale and no duration, then no normalized power →
        // refused, and said why.
        conn.execute("UPDATE activity SET duration_s = NULL, training_stress_score = NULL WHERE id='act-1'", []).unwrap();
        drop(conn);
        let e = set_activity_ftp_core(&state, "act-1", 240.0).unwrap_err();
        assert_eq!(e.code, Some("activity.ftpNoDuration"));
        assert!(e.message.contains("no recorded duration"));
        let conn = state.db.lock().unwrap();
        conn.execute("UPDATE activity SET duration_s = 3600, normalized_power_w = NULL WHERE id='act-1'", []).unwrap();
        drop(conn);
        let e = set_activity_ftp_core(&state, "act-1", 240.0).unwrap_err();
        assert_eq!(e.code, Some("activity.ftpNoPower"));
        assert!(e.message.contains("no normalized power"));
    }

    /// A corrected FTP rescales the stored TSS, keeping the time it was
    /// figured over: a filled TSS counts 30 timer minutes, the stored
    /// duration of a file with no session timer is the hour the track
    /// spans, coffee stop included, and saving
    /// the same FTP must leave the TSS as it was.
    #[test]
    fn set_activity_ftp_core_keeps_the_time_basis_of_the_stored_tss() {
        let (_vault, state) = state_with_activity();
        state
            .db
            .lock()
            .unwrap()
            .execute(
                "UPDATE activity SET normalized_power_w = 200, duration_s = 3600, threshold_power_w = 250,
                 intensity_factor = 0.8, training_stress_score = 32 WHERE id = 'act-1'",
                [],
            )
            .unwrap();
        let same = set_activity_ftp_core(&state, "act-1", 250.0).unwrap();
        assert!((same.training_stress_score - 32.0).abs() < 1e-9, "not the elapsed hour's 64");
        let lower = set_activity_ftp_core(&state, "act-1", 200.0).unwrap();
        assert!((lower.training_stress_score - 50.0).abs() < 1e-9, "32 × (250/200)²");
        assert!((lower.intensity_factor - 1.0).abs() < 1e-9);

        // No stored TSS to rescale: figured over the stored duration.
        state.db.lock().unwrap().execute("UPDATE activity SET training_stress_score = NULL WHERE id = 'act-1'", []).unwrap();
        let fresh = set_activity_ftp_core(&state, "act-1", 200.0).unwrap();
        assert!((fresh.training_stress_score - 100.0).abs() < 1e-9, "3600 × 200² / (200² × 3600) × 100");
    }

    /// The thin commands, through `State`: each answers on a small vault,
    /// and a refused FTP is coded (#236).
    #[test]
    fn the_commands_answer_through_their_state() {
        let vault = ScratchDir::new("activity_state");
        let app = crate::test_support::mock_app_at(&vault);
        app.state::<AppState>()
            .db
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO activity (id, start_time, sport_type, duration_s) VALUES
                   ('swim', '2026-10-01T07:00:00+00:00', 'swim', 600),
                   ('bike', '2026-10-01T07:20:00+00:00', 'ride', 600),
                   ('gone', '2026-10-02T07:00:00+00:00', 'run', 600);",
            )
            .unwrap();
        assert_eq!(get_used_sport_types(app.state()).unwrap().len(), 3);
        assert_eq!(get_activity_year_range(app.state()).unwrap(), Some((2026, 2026)));
        assert_eq!(get_calendar_data(2026, 10, None, app.state()).unwrap().len(), 2);
        assert!(get_activity_record_badges("bike".into(), app.state()).is_ok());
        assert!(get_power_curve("bike".into(), app.state()).is_ok());
        assert!(get_activity_locations(None, app.state()).is_ok());
        assert!(search_activities("bike".into(), app.state()).is_ok());
        assert_eq!(
            set_activity_ftp("bike".into(), -1.0, app.state()).unwrap_err().code,
            Some("activity.invalidFtp")
        );
        assert_eq!(get_activities(ActivityFilters::default(), app.state()).unwrap().len(), 3);
        let title = ActivityUpdate { title: Some("Morning".into()), ..Default::default() };
        update_activity("bike".into(), title, app.state()).unwrap();
        let near = get_adjacent_activities("bike".into(), app.state()).unwrap();
        assert!(near.prev_id.is_some() || near.next_id.is_some());
        let named = set_activity_location_named("bike".into(), "Alanya".into(), 36.5, 32.0, app.state()).unwrap();
        assert_eq!(named.location_name, "Alanya");
        // Neither reaches the network: a blank text clears, a point off the
        // globe is refused first.
        let handle = app.handle().clone();
        let cleared =
            tauri::async_runtime::block_on(update_activity_location("bike".into(), " ".into(), handle.clone())).unwrap();
        assert_eq!(cleared.location_name, "");
        let off = tauri::async_runtime::block_on(set_activity_location_point("bike".into(), 91.0, 0.0, handle));
        let Err(err) = off else { panic!("a point off the globe was taken") };
        assert_eq!(err.code, None);
        delete_activity("gone".into(), app.state()).unwrap();
        let container = merge_into_triathlon(vec!["swim".into(), "bike".into()], app.state()).unwrap();
        unmerge_triathlon(container, app.state()).unwrap();
        assert_eq!(get_used_sport_types(app.state()).unwrap().len(), 2);
    }

    /// The detail's FTP hint compares a ride with earlier rides only: a
    /// run's running-power FTP is no ride's peer (#224).
    #[test]
    fn get_activity_detail_hints_with_the_sport_family_only() {
        use tauri::Manager;
        let vault = ScratchDir::new("detail_peers");
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        app.manage(test_state(&vault));
        app.state::<AppState>()
            .db
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO activity (id, start_time, sport_type, threshold_power_w) VALUES
                   ('road', '2026-10-01T08:00:00+00:00', 'ride', 250),
                   ('stryd', '2026-10-05T08:00:00+00:00', 'run', 400),
                   ('zwift', '2026-10-17T18:00:00+00:00', 'virtual_ride', 250);
                 INSERT INTO raw_file (id, activity_id, path_in_vault, format, hash_sha256) VALUES
                   ('rz', 'zwift', 'raw/rz.fit', 'fit', 'rz'),
                   ('rr', 'road', 'raw/rr.gpx', 'gpx', 'rr');",
            )
            .unwrap();
        let detail = get_activity_detail("zwift".into(), app.state()).unwrap();
        let ids: Vec<&str> = detail.recent_power.iter().map(|p| p.activity_id.as_str()).collect();
        assert_eq!(ids, ["road"]);
        // A ride imported from a FIT offers it for export (#447); one from a GPX does not.
        assert!(detail.has_fit);
        assert!(!get_activity_detail("road".into(), app.state()).unwrap().has_fit);
    }

    /// A ride with no HR zones of its own gets them from its heart rate
    /// with the device's last tops (#298); a device's zones stay as they are.
    #[test]
    fn get_activity_detail_works_out_hr_zones_a_device_did_not_count() {
        use tauri::Manager;
        let vault = ScratchDir::new("detail_hr_zones");
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        app.manage(test_state(&vault));
        {
            let state = app.state::<AppState>();
            let conn = state.db.lock().unwrap();
            conn.execute_batch(
                "INSERT INTO activity (id, start_time, sport_type) VALUES
                   ('road', '2026-10-01T08:00:00+00:00', 'ride'),
                   ('zwift', '2026-10-17T18:00:00+00:00', 'virtual_ride');",
            )
            .unwrap();
            let tops = [100.0, 120.0, 140.0, 160.0, 180.0, 190.0];
            let row = |activity: &str, kind: &str, i: i32| crate::models::time_in_zone::TimeInZone {
                id: None,
                activity_id: activity.into(),
                zone_type: kind.into(),
                zone_index: i,
                time_s: 60.0,
                zone_high_boundary: tops.get(i as usize).copied(),
            };
            // The road ride's HR zones; Zwift's power zones (as #224 stores
            // them), and no HR zones.
            let rows: Vec<_> = (0..7).map(|i| row("road", "hr", i)).chain((0..7).map(|i| row("zwift", "power", i))).collect();
            crate::db::time_in_zones::insert_time_in_zones(&conn, &rows).unwrap();
            for (id, day) in [("road", "01"), ("zwift", "17")] {
                for s in 0..=120 {
                    conn.execute(
                        "INSERT INTO trackpoint (activity_id, t, hr) VALUES (?1, ?2, 150)",
                        rusqlite::params![id, format!("2026-10-{day}T18:{:02}:{:02}+00:00", s / 60, s % 60)],
                    )
                    .unwrap();
                }
            }
        }
        let of = |id: &str, kind: &str| -> Vec<(i32, f64, Option<f64>)> {
            let detail = get_activity_detail(id.into(), app.state()).unwrap();
            let mut rows: Vec<_> = detail
                .time_in_zones
                .iter()
                .filter(|z| z.zone_type == kind)
                .map(|z| (z.zone_index, z.time_s, z.zone_high_boundary))
                .collect();
            rows.sort_by_key(|z| z.0);
            rows
        };
        let hr_of = |id: &str| of(id, "hr");
        let power = of("zwift", "power");
        assert!(power.len() == 7 && power.iter().all(|z| z.1 == 60.0), "power as stored: {power:?}");
        let zwift = hr_of("zwift");
        assert_eq!(zwift.len(), 7, "{zwift:?}");
        assert_eq!(zwift[3], (3, 120.0, Some(160.0)), "two minutes at 150: Z3 under the road ride's tops");
        assert_eq!(zwift[6].2, None, "the top bucket is open");
        assert!(hr_of("road").iter().all(|z| z.1 == 60.0), "the device's own rows, nothing added");
    }

    /// The three writes are one transaction: a failure while the zones are
    /// being rebuilt leaves the old FTP with the old zones, never a new FTP
    /// over stale zones or an activity with no power zones at all.
    #[test]
    fn set_activity_ftp_core_rolls_everything_back_when_the_zone_rebuild_fails() {
        let (_vault, state) = state_with_activity();
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "UPDATE activity SET normalized_power_w = 200, duration_s = 3600, threshold_power_w = 200,
                 intensity_factor = 1.0, training_stress_score = 100 WHERE id = 'act-1'",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO trackpoint (activity_id, t, power_w) VALUES ('act-1', '2026-01-01T10:00:00+00:00', 150)",
                [],
            )
            .unwrap();
            crate::db::time_in_zones::insert_time_in_zones(
                &conn,
                &[crate::models::time_in_zone::TimeInZone { id: None, activity_id: "act-1".into(), zone_type: "power".into(), zone_index: 0, time_s: 60.0, zone_high_boundary: None }],
            )
            .unwrap();
            // The rebuild's insert fails after the metrics and the delete
            // have already been written inside the transaction.
            conn.execute_batch(
                "CREATE TRIGGER fail_power_zones BEFORE INSERT ON time_in_zone
                 WHEN NEW.zone_type = 'power' AND NEW.zone_high_boundary IS NOT NULL
                 BEGIN SELECT RAISE(ABORT, 'zone insert refused'); END;",
            )
            .unwrap();
        }

        let err = set_activity_ftp_core(&state, "act-1", 250.0).unwrap_err();
        assert!(err.message.contains("zone insert refused"), "{err}");
        assert_eq!(err.code, None, "SQLite's words stay uncoded");

        let conn = state.db.lock().unwrap();
        let (ftp, iff, tss): (f64, f64, f64) = conn
            .query_row(
                "SELECT threshold_power_w, intensity_factor, training_stress_score FROM activity WHERE id='act-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!((ftp, iff, tss), (200.0, 1.0, 100.0), "metrics rolled back");
        let zones = crate::db::time_in_zones::get_time_in_zones(&conn, "act-1").unwrap();
        assert_eq!(zones.len(), 1, "the old power row survived the rolled-back delete");
        assert_eq!(zones[0].time_s, 60.0);
    }

    /// A picked suggestion writes the same triple manual entry writes, from
    /// the coordinates the search returned — no network, no toggle needed.
    #[test]
    fn set_activity_location_named_core_writes_the_triple_without_geocoding() {
        let (_vault, state) = state_with_activity();
        let result = set_activity_location_named_core(&state, "act-1", "  Mahmutlar ", 36.49, 32.09).unwrap();
        assert!(result.geocoded);
        assert_eq!(result.location_name, "Mahmutlar");
        let conn = state.db.lock().unwrap();
        let (name, lat, lon): (String, f64, f64) = conn
            .query_row(
                "SELECT location_name, start_lat, start_lon FROM activity WHERE id='act-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!((name.as_str(), lat, lon), ("Mahmutlar", 36.49, 32.09));
        drop(conn);

        assert!(set_activity_location_named_core(&state, "act-1", "   ", 1.0, 1.0).is_err());
        assert!(set_activity_location_named_core(&state, "act-1", "X", 91.0, 1.0).is_err());
        assert!(set_activity_location_named_core(&state, "act-1", "X", 1.0, f64::NAN).is_err());
        let conn = state.db.lock().unwrap();
        let name: String = conn
            .query_row("SELECT location_name FROM activity WHERE id='act-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(name, "Mahmutlar", "rejected writes leave the row alone");
    }

    /// Deleting an activity must free its raw file's dedup hash and remove the
    /// file from the vault. The FK is ON DELETE SET NULL, so before this fix
    /// the orphaned row kept the hash in the dedup index forever — the same
    /// workout could never be imported again (silently Skipped) — and the GPS
    /// track outlived the deletion on disk.
    #[test]
    fn delete_activity_frees_the_raw_hash_and_removes_the_files() {
        let vault = ScratchDir::new("del");
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        let state = test_state(&vault);

        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "INSERT INTO activity (id, start_time) VALUES ('act-1', '2026-01-01T10:00:00+00:00')",
                [],
            )
            .unwrap();
            db::raw_files::insert_raw_file(
                &conn,
                &RawFile {
                    id: "rf-1".into(),
                    activity_id: Some("act-1".into()),
                    path_in_vault: "raw/rf-1.gpx".into(),
                    original_path: None,
                    format: "gpx".into(),
                    hash_sha256: "h-1".into(),
                    imported_at: String::new(),
                    parse_status: "ok".into(),
                    failure_reason: None,
                },
            )
            .unwrap();
        }
        std::fs::write(vault.join("raw/rf-1.gpx"), b"<gpx/>").unwrap();
        // Crash-drift sibling: the DB path can lag the on-disk name after an
        // interrupted encryption toggle — deletion must catch both.
        std::fs::write(vault.join("raw/rf-1.gpx.enc"), b"ciphertext").unwrap();

        delete_activity_core(&state, "act-1").unwrap();

        let conn = state.db.lock().unwrap();
        assert!(
            !db::raw_files::hash_exists(&conn, "h-1").unwrap(),
            "hash must be freed so the file can be reimported"
        );
        assert!(!vault.join("raw/rf-1.gpx").exists(), "raw file must be removed");
        assert!(
            !vault.join("raw/rf-1.gpx.enc").exists(),
            "drift sibling must be removed"
        );
    }

    /// Manual location entry must respect the geocoding opt-in exactly like
    /// the background pass: with the toggle off (the default) the typed text
    /// is saved as-is and nominatim.openstreetmap.org is never contacted —
    /// this test runs without network and must stay deterministic.
    #[test]
    fn manual_location_respects_the_geocoding_opt_in() {
        let vault = ScratchDir::new("loc");
        let state = test_state(&vault);
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "INSERT INTO activity (id, start_time) VALUES ('act-1', '2026-01-01T10:00:00+00:00')",
                [],
            )
            .unwrap();
        }

        let never = |_: &str| -> Result<(f64, f64, String), String> { panic!("no network without the opt-in") };
        let result = update_activity_location_core(&state, "act-1", "  Berlin  ", never).unwrap();
        assert!(!result.geocoded, "toggle off must not geocode");
        assert!(result.geocoding_off, "and says so — it is a choice, not a network failure");
        assert_eq!(result.location_name, "Berlin");

        let conn = state.db.lock().unwrap();
        let (name, lat): (String, Option<f64>) = conn
            .query_row(
                "SELECT location_name, start_lat FROM activity WHERE id='act-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(name, "Berlin");
        assert!(lat.is_none(), "no coordinates without geocoding");
    }

    /// Deletion is scoped to the one activity: another activity's raw file,
    /// dedup hash and photos survive untouched — and the deleted activity's
    /// photo files (with thumbnails) leave the vault with it.
    #[test]
    fn delete_activity_is_scoped_and_takes_photos_along() {
        let vault = ScratchDir::new("del");
        std::fs::create_dir_all(vault.join("raw")).unwrap();
        std::fs::create_dir_all(vault.join("photos/thumbs")).unwrap();
        let state = test_state(&vault);

        {
            let conn = state.db.lock().unwrap();
            for (act, rf, hash) in [("act-1", "rf-1", "h-1"), ("act-2", "rf-2", "h-2")] {
                conn.execute(
                    "INSERT INTO activity (id, start_time) VALUES (?1, '2026-01-01T10:00:00+00:00')",
                    rusqlite::params![act],
                )
                .unwrap();
                db::raw_files::insert_raw_file(
                    &conn,
                    &RawFile {
                        id: rf.into(),
                        activity_id: Some(act.into()),
                        path_in_vault: format!("raw/{}.gpx", rf),
                        original_path: None,
                        format: "gpx".into(),
                        hash_sha256: hash.into(),
                        imported_at: String::new(),
                        parse_status: "ok".into(),
                        failure_reason: None,
                    },
                )
                .unwrap();
                std::fs::write(vault.join(format!("raw/{}.gpx", rf)), b"<gpx/>").unwrap();
            }
            db::photos::insert_photo(
                &conn,
                &crate::models::photo::Photo {
                    id: "ph-1".into(),
                    activity_id: "act-1".into(),
                    path_in_vault: "photos/ph-1.jpg".into(),
                    thumbnail_path: Some("photos/thumbs/ph-1.jpg".into()),
                    original_path: None,
                    mime_type: "image/jpeg".into(),
                    width: None,
                    height: None,
                    size_bytes: 4,
                    hash_sha256: "ph-hash".into(),
                    taken_at: None,
                    caption: None,
                    sort_order: 0,
                    created_at: String::new(),
                },
            )
            .unwrap();
        }
        std::fs::write(vault.join("photos/ph-1.jpg"), b"jpeg").unwrap();
        std::fs::write(vault.join("photos/thumbs/ph-1.jpg"), b"thmb").unwrap();

        delete_activity_core(&state, "act-1").unwrap();

        let conn = state.db.lock().unwrap();
        // The deleted activity's files are gone, photos included.
        assert!(!vault.join("raw/rf-1.gpx").exists());
        assert!(!vault.join("photos/ph-1.jpg").exists(), "photo file removed");
        assert!(
            !vault.join("photos/thumbs/ph-1.jpg").exists(),
            "thumbnail removed"
        );
        // The other activity is untouched.
        assert!(db::raw_files::hash_exists(&conn, "h-2").unwrap());
        assert!(vault.join("raw/rf-2.gpx").exists());
        let survivors: i64 = conn
            .query_row("SELECT COUNT(*) FROM activity", [], |r| r.get(0))
            .unwrap();
        assert_eq!(survivors, 1);
    }

    /// The scrub on a sport change (#190) must never reach a name the user
    /// typed: the modal sends sport_type on every save, and with the
    /// geocoder off a name without coordinates is the user's.
    #[test]
    fn a_typed_name_survives_saves_and_a_geocoded_one_goes_on_the_change() {
        let vault = ScratchDir::new("act");
        let state = test_state(&vault);
        let insert = |id: &str, sport: &str, name: Option<&str>| {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "INSERT INTO activity (id, start_time, sport_type, location_name) VALUES (?1, '2026-01-01T10:00:00+00:00', ?2, ?3)",
                rusqlite::params![id, sport, name],
            )
            .unwrap();
        };
        let name_of = |id: &str| -> Option<String> {
            let conn = state.db.lock().unwrap();
            conn.query_row("SELECT location_name FROM activity WHERE id = ?1", rusqlite::params![id], |r| r.get(0))
                .unwrap()
        };
        let save = |id: &str, sport: &str, title: &str| {
            update_activity_core(
                &state,
                id,
                &ActivityUpdate {
                    title: Some(title.to_string()),
                    notes: None,
                    sport_type: Some(sport.to_string()),
                    location_name: None,
                    start_lat: None,
                    start_lon: None,
                },
            )
            .unwrap();
        };

        // Geocoder off (the default): a typed name, then a title-only save
        // that still carries sport_type = virtual_ride.
        insert("zw", "virtual_ride", None);
        update_activity_location_core(&state, "zw", "Home trainer", |_| Err("offline".to_string())).unwrap();
        assert_eq!(name_of("zw").as_deref(), Some("Home trainer"));
        save("zw", "virtual_ride", "Evening Zwift");
        assert_eq!(name_of("zw").as_deref(), Some("Home trainer"), "a save that keeps the sport keeps the name");

        // A ride turned virtual with the geocoder off: the name is the
        // user's by the same rule, and stays.
        insert("typed-ride", "ride", Some("Garage"));
        save("typed-ride", "virtual_ride", "Garage ride");
        assert_eq!(name_of("typed-ride").as_deref(), Some("Garage"));

        // Geocoder on: a ride's auto name goes when it turns virtual, and
        // the next save does not look at it again.
        {
            let conn = state.db.lock().unwrap();
            db::settings::set_setting(&conn, crate::import::geocoding::GEOCODING_SETTING, "true").unwrap();
        }
        insert("auto-ride", "ride", Some("Solomon Islands"));
        save("auto-ride", "virtual_ride", "Watopia loop");
        assert_eq!(name_of("auto-ride"), None, "the geocoder's name goes on the change");
        update_activity_location_core(&state, "auto-ride", "Watopia", |_| Err("offline".to_string())).unwrap();
        save("auto-ride", "virtual_ride", "Watopia loop 2");
        assert_eq!(name_of("auto-ride").as_deref(), Some("Watopia"), "already virtual: no scrub on a later save");
    }

    /// A virtual ride's points are a simulator's (#190): the destination
    /// point is refused with the reason, and nothing is written.
    #[test]
    fn destination_point_is_refused_on_a_virtual_ride() {
        let vault = ScratchDir::new("act");
        let state = test_state(&vault);
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "INSERT INTO activity (id, start_time, sport_type) VALUES ('zw', '2026-01-01T10:00:00+00:00', 'virtual_ride')",
                [],
            )
            .unwrap();
        }
        // A SIM ride the app recorded along a real route (#413) takes one.
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "INSERT INTO activity (id, start_time, sport_type, source_device) VALUES ('sim', '2026-12-12T10:00:00+00:00', 'virtual_ride', 'Syzify')",
                [],
            )
            .unwrap();
        }
        assert!(set_activity_location_point_core(&state, "sim", 36.62, 31.98).is_ok());
        let err = match set_activity_location_point_core(&state, "zw", -11.64, 166.95) {
            Ok(_) => panic!("a virtual ride took a destination point"),
            Err(e) => e,
        };
        assert_eq!(err.message, "A virtual ride's course is simulated — its points name no place");
        assert!(set_activity_location_point_core(&state, "missing", 1.0, 1.0).is_err());
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "INSERT INTO activity (id, start_time, sport_type) VALUES ('zr', '2026-01-01T10:00:00+00:00', 'virtual_run')",
                [],
            )
            .unwrap();
        }
        let err = match set_activity_location_point_core(&state, "zr", -11.64, 166.95) {
            Ok(_) => panic!("a virtual run took a destination point"),
            Err(e) => e,
        };
        assert_eq!(err.message, "A virtual run's course is simulated — its points name no place");
        let conn = state.db.lock().unwrap();
        let (name, lat): (Option<String>, Option<f64>) = conn
            .query_row("SELECT location_name, start_lat FROM activity WHERE id = 'zw'", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((name, lat), (None, None));
    }

    /// "Set as destination point" with geocoding off must not touch the
    /// network: the coordinates become the visible location and the start
    /// point, and the background geocoding pass must NOT pick the activity
    /// up again (its location_name is no longer NULL).
    #[test]
    fn destination_point_offline_saves_coords_and_stays_geocode_free() {
        let vault = ScratchDir::new("act");
        let state = test_state(&vault);
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "INSERT INTO activity (id, start_time) VALUES ('act-1', '2026-01-01T10:00:00+00:00')",
                [],
            )
            .unwrap();
        }

        let res = set_activity_location_point_core(&state, "act-1", 55.751244, 37.618423).unwrap();
        assert!(!res.geocoded);
        assert_eq!(res.location_name, "55.75124, 37.61842");

        let conn = state.db.lock().unwrap();
        let (name, lat, lon): (String, f64, f64) = conn
            .query_row(
                "SELECT location_name, start_lat, start_lon FROM activity WHERE id = 'act-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(name, "55.75124, 37.61842");
        assert!((lat - 55.751244).abs() < 1e-9);
        assert!((lon - 37.618423).abs() < 1e-9);
        assert!(db::activities::get_activities_without_location(&conn)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn destination_point_rejects_invalid_coordinates() {
        let vault = ScratchDir::new("act");
        let state = test_state(&vault);
        assert!(set_activity_location_point_core(&state, "x", 90.5, 0.0).is_err());
        assert!(set_activity_location_point_core(&state, "x", 0.0, -180.5).is_err());
        assert!(set_activity_location_point_core(&state, "x", f64::NAN, 0.0).is_err());
    }
}
