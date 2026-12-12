use rusqlite::{params, Connection, Result};

use crate::import::segment_matching::{find_efforts, EffortMatch};
use crate::models::segment::SegmentEffortRow;
use crate::models::trackpoint::TrackGeometry;

/// One effort ready for storage — an [`EffortMatch`] plus times derived from
/// the track's timestamps (both stay NULL for timeless GPX). Start time is
/// epoch seconds, NOT a local-time string — the app's TEXT timestamps carry
/// the recording's local offset, which this layer can't reconstruct from the
/// parsed track, and a UTC string here would silently disagree with them.
struct NewEffort {
    start_idx: usize,
    end_idx: usize,
    distance_m: f64,
    start_time_epoch_s: Option<f64>,
    elapsed_s: Option<f64>,
    avg_power_w: Option<f64>,
}

/// Mean power over the effort's trackpoint range, on the SAME 1 Hz elapsed
/// grid as the power curve (`resample_1s`: values held across smart-recording
/// gaps up to 10 s, longer silences count as 0 W) — one averaging basis for
/// the whole app, and it stays consistent with the effort's elapsed_s when a
/// pause falls inside the pass. None when the range carries no power at all
/// (meterless rides render "--", never a fake 0 W) and for out-of-range
/// indices — a clamp would turn a desynced index into a plausible number.
fn avg_power(
    t: &[Option<f64>],
    power_w: &[Option<i32>],
    start_idx: usize,
    end_idx: usize,
) -> Option<f64> {
    if start_idx > end_idx || end_idx >= power_w.len() || end_idx >= t.len() {
        return None;
    }
    let series = crate::import::power_curve::resample_1s(
        &t[start_idx..=end_idx],
        &power_w[start_idx..=end_idx],
    );
    if series.is_empty() {
        return None;
    }
    Some(series.iter().sum::<f64>() / series.len() as f64)
}

fn to_new_efforts(
    matches: &[EffortMatch],
    t: &[Option<f64>],
    power_w: &[Option<i32>],
) -> Vec<NewEffort> {
    matches
        .iter()
        .map(|m| {
            let t0 = t.get(m.start_idx).copied().flatten();
            let t1 = t.get(m.end_idx).copied().flatten();
            let elapsed_s = match (t0, t1) {
                (Some(a), Some(b)) if b > a => Some(b - a),
                _ => None,
            };
            NewEffort {
                start_idx: m.start_idx,
                end_idx: m.end_idx,
                distance_m: m.distance_m,
                start_time_epoch_s: t0,
                elapsed_s,
                avg_power_w: avg_power(t, power_w, m.start_idx, m.end_idx),
            }
        })
        .collect()
}

/// Replace the stored efforts for one (segment, activity) pair — rematching
/// is a full refresh, so stale passes from an older algorithm never linger.
/// Transactional: a failure mid-insert must not leave the pair half-refreshed.
fn set_efforts(
    conn: &Connection,
    segment_id: &str,
    activity_id: &str,
    efforts: &[NewEffort],
) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "DELETE FROM segment_effort WHERE segment_id = ?1 AND activity_id = ?2",
        params![segment_id, activity_id],
    )?;
    {
        let mut stmt = tx.prepare(
            "INSERT INTO segment_effort (segment_id, activity_id, start_idx, end_idx,
                 start_time_epoch_s, elapsed_s, distance_m, avg_power_w)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        )?;
        for e in efforts {
            stmt.execute(params![
                segment_id,
                activity_id,
                e.start_idx as i64,
                e.end_idx as i64,
                e.start_time_epoch_s,
                e.elapsed_s,
                e.distance_m,
                e.avg_power_w,
            ])?;
        }
    }
    tx.commit()
}

/// The segment's stored polyline as dense parallel columns for the matcher.
fn segment_polyline(conn: &Connection, segment_id: &str) -> Result<(Vec<f64>, Vec<f64>, Vec<f64>)> {
    let mut stmt = conn.prepare(
        "SELECT lat, lon, distance_m FROM segment_point WHERE segment_id = ?1 ORDER BY seq ASC",
    )?;
    let mut lat = Vec::new();
    let mut lon = Vec::new();
    let mut cum = Vec::new();
    let mut rows = stmt.query(params![segment_id])?;
    while let Some(row) = rows.next()? {
        lat.push(row.get(0)?);
        lon.push(row.get(1)?);
        cum.push(row.get(2)?);
    }
    Ok((lat, lon, cum))
}

fn match_geometry_against_segment(
    conn: &Connection,
    segment_id: &str,
    activity_id: &str,
    geo: &TrackGeometry,
    power_w: &[Option<i32>],
) -> Result<usize> {
    let (slat, slon, scum) = segment_polyline(conn, segment_id)?;
    let matches = find_efforts(&slat, &slon, &scum, &geo.lat, &geo.lon);
    let n = matches.len();
    set_efforts(
        conn,
        segment_id,
        activity_id,
        &to_new_efforts(&matches, &geo.t, power_w),
    )?;
    Ok(n)
}

/// Padding for the bbox pre-reject, in degrees (~220 m) — generously wider
/// than every matcher radius, so it can only skip true non-overlaps.
const BBOX_PAD_DEG: f64 = 0.002;

/// Match one activity against every saved segment of its sport. Runs on
/// import; a full pair refresh, so it's idempotent. Returns the effort count.
/// Segments whose (padded) bbox doesn't touch the track's bbox are skipped
/// without a polyline load — with many segments that's most of them.
pub fn match_activity(conn: &Connection, activity_id: &str) -> Result<usize> {
    let Some(sport) = crate::db::segments::activity_sport(conn, activity_id)? else {
        return Ok(0);
    };
    if crate::models::activity::has_simulated_course(&sport) {
        return Ok(0); // a simulator's coordinates lie on no real segment (#190)
    }
    let geo = crate::db::trackpoints::get_track_geometry(conn, activity_id)?;
    let mut t_bbox: Option<(f64, f64, f64, f64)> = None; // min/max lat, min/max lon
    for i in 0..geo.lat.len().min(geo.lon.len()) {
        let (Some(la), Some(lo)) = (geo.lat[i], geo.lon[i]) else {
            continue;
        };
        let b = t_bbox.get_or_insert((la, la, lo, lo));
        b.0 = b.0.min(la);
        b.1 = b.1.max(la);
        b.2 = b.2.min(lo);
        b.3 = b.3.max(lo);
    }
    let Some(tb) = t_bbox else {
        return Ok(0); // no GPS at all
    };

    let mut stmt = conn.prepare(&format!(
        "SELECT id, min_lat, max_lat, min_lon, max_lon FROM segment s WHERE sport = ?1 AND {}",
        crate::db::segments::segment_on_real_ground("s")
    ))?;
    let segs: Vec<(String, f64, f64, f64, f64)> = stmt
        .query_map(params![sport], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?
        .collect::<Result<_>>()?;
    if segs.is_empty() {
        return Ok(0);
    }
    // Loaded only once segments of this sport exist — most imports have none.
    let power_w = crate::db::trackpoints::get_power_column(conn, activity_id)?;
    let mut n = 0;
    for (sid, min_lat, max_lat, min_lon, max_lon) in &segs {
        let lat_apart = max_lat + BBOX_PAD_DEG < tb.0 || min_lat - BBOX_PAD_DEG > tb.1;
        // A longitude comparison is only meaningful away from the ±180 seam.
        let lon_safe = min_lon.abs() < 179.9 && max_lon.abs() < 179.9
            && tb.2.abs() < 179.9 && tb.3.abs() < 179.9;
        let lon_apart =
            lon_safe && (max_lon + BBOX_PAD_DEG < tb.2 || min_lon - BBOX_PAD_DEG > tb.3);
        if lat_apart || lon_apart {
            // Skipping the match must still honor the full-refresh contract:
            // a track that MOVED away from a segment sheds its old efforts.
            conn.execute(
                "DELETE FROM segment_effort WHERE segment_id = ?1 AND activity_id = ?2",
                params![sid, activity_id],
            )?;
            continue;
        }
        n += match_geometry_against_segment(conn, sid, activity_id, &geo, &power_w)?;
    }
    Ok(n)
}

/// The segment's sport, `None` when the segment no longer exists.
pub fn segment_sport(conn: &Connection, segment_id: &str) -> Result<Option<String>> {
    use rusqlite::OptionalExtension;
    conn.query_row(
        "SELECT sport FROM segment WHERE id = ?1",
        params![segment_id],
        |r| r.get(0),
    )
    .optional()
}

/// The activities a segment of `sport` is matched against: every activity
/// of that sport (merged-triathlon legs included — they are activities with
/// their own tracks and sports), none for a sport whose course is
/// simulated (#190).
pub fn activity_ids_for_sport(conn: &Connection, sport: &str) -> Result<Vec<String>> {
    if crate::models::activity::has_simulated_course(sport) {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare("SELECT id FROM activity WHERE sport_type = ?1")?;
    let ids = stmt.query_map(params![sport], |r| r.get(0))?.collect();
    ids
}

/// Match ONE (segment, activity) pair, loading the activity's geometry.
/// The save-time backfill worker calls this per activity so the DB mutex is
/// released between activities and the UI never stalls behind a long scan.
pub fn match_pair(conn: &Connection, segment_id: &str, activity_id: &str) -> Result<usize> {
    let geo = crate::db::trackpoints::get_track_geometry(conn, activity_id)?;
    if geo.lat.is_empty() {
        return Ok(0);
    }
    let power_w = crate::db::trackpoints::get_power_column(conn, activity_id)?;
    match_geometry_against_segment(conn, segment_id, activity_id, &geo, &power_w)
}

/// Match one segment against every activity of its sport, in one sitting.
/// A broken activity is logged and skipped, never fatal for the rest.
/// Returns the effort count (0 if the segment vanished meanwhile).
pub fn backfill_segment(conn: &Connection, segment_id: &str) -> Result<usize> {
    let Some(sport) = segment_sport(conn, segment_id)? else {
        return Ok(0);
    };
    let mut n = 0;
    for aid in &activity_ids_for_sport(conn, &sport)? {
        match match_pair(conn, segment_id, aid) {
            Ok(k) => n += k,
            Err(e) => eprintln!("Segment backfill: skipping activity {aid}: {e}"),
        }
    }
    Ok(n)
}

/// Backfill every saved segment — for segments created before the matching
/// engine existed. Iterates ACTIVITIES (one geometry load each, matching all
/// segments of that sport via `match_activity`) — the inverted loop would be
/// O(segments × activities) geometry loads. Broken activities are logged and
/// skipped. Idempotent; used by the one-time startup backfill.
pub fn backfill_all_segments(conn: &Connection) -> Result<usize> {
    let mut stmt = conn.prepare(&format!(
        // The filter only spares a pass over activities whose sport has
        // nothing but hidden segments; match_activity applies it as well.
        "SELECT DISTINCT a.id FROM activity a JOIN segment s ON s.sport = a.sport_type WHERE {}",
        crate::db::segments::segment_on_real_ground("s")
    ))?;
    let act_ids: Vec<String> = stmt
        .query_map([], |r| r.get(0))?
        .collect::<Result<_>>()?;
    let mut n = 0;
    for aid in &act_ids {
        match match_activity(conn, aid) {
            Ok(k) => n += k,
            Err(e) => eprintln!("Segment backfill: skipping activity {aid}: {e}"),
        }
    }
    Ok(n)
}

/// Drop every effort of the activity and rematch under its CURRENT sport.
/// The sport-change path: `match_activity` alone only refreshes pairs with
/// same-sport segments, so efforts earned under the old sport would linger
/// and poison that segment's ranks.
pub fn rematch_activity(conn: &Connection, activity_id: &str) -> Result<usize> {
    conn.execute(
        "DELETE FROM segment_effort WHERE activity_id = ?1",
        params![activity_id],
    )?;
    match_activity(conn, activity_id)
}

/// A segment's leaderboard: every effort with its activity context, best
/// first, untimed efforts trailing.
pub fn efforts_for_segment(
    conn: &Connection,
    segment_id: &str,
) -> Result<Vec<crate::models::segment::SegmentLeaderboardRow>> {
    let mut stmt = conn.prepare(
        "SELECT e.id, e.activity_id, a.title, a.start_time, e.distance_m, e.elapsed_s,
                e.avg_power_w,
                CASE WHEN e.elapsed_s IS NULL THEN NULL ELSE
                    (SELECT COUNT(*) + 1 FROM segment_effort b
                     WHERE b.segment_id = e.segment_id
                       AND b.elapsed_s IS NOT NULL AND b.elapsed_s < e.elapsed_s)
                END
         FROM segment_effort e
         JOIN activity a ON a.id = e.activity_id
         WHERE e.segment_id = ?1
         ORDER BY e.elapsed_s IS NULL, e.elapsed_s ASC",
    )?;
    let rows = stmt.query_map(params![segment_id], |r| {
        Ok(crate::models::segment::SegmentLeaderboardRow {
            id: r.get(0)?,
            activity_id: r.get(1)?,
            activity_title: r.get(2)?,
            start_time: r.get(3)?,
            distance_m: r.get(4)?,
            elapsed_s: r.get(5)?,
            avg_power_w: r.get(6)?,
            rank: r.get(7)?,
        })
    })?;
    rows.collect()
}

/// The activity page's efforts, in track order, each with its standing among
/// the segment's TIMED efforts (rank/count NULL-safe: timeless efforts get
/// no rank and don't dilute the count).
pub fn efforts_for_activity(conn: &Connection, activity_id: &str) -> Result<Vec<SegmentEffortRow>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT se.id, se.segment_id, s.name, se.start_idx, se.end_idx,
                se.distance_m, se.elapsed_s, se.avg_power_w, s.avg_grade_pct,
                CASE WHEN se.elapsed_s IS NULL THEN NULL ELSE
                    (SELECT COUNT(*) + 1 FROM segment_effort b
                     WHERE b.segment_id = se.segment_id
                       AND b.elapsed_s IS NOT NULL AND b.elapsed_s < se.elapsed_s)
                END,
                (SELECT COUNT(*) FROM segment_effort b
                 WHERE b.segment_id = se.segment_id AND b.elapsed_s IS NOT NULL)
         FROM segment_effort se
         JOIN segment s ON s.id = se.segment_id
         WHERE se.activity_id = ?1 AND {}
         ORDER BY se.start_idx ASC",
        crate::db::segments::segment_on_real_ground("s")
    ))?;
    let rows = stmt.query_map(params![activity_id], |r| {
        Ok(SegmentEffortRow {
            id: r.get(0)?,
            segment_id: r.get(1)?,
            segment_name: r.get(2)?,
            start_idx: r.get(3)?,
            end_idx: r.get(4)?,
            distance_m: r.get(5)?,
            elapsed_s: r.get(6)?,
            avg_power_w: r.get(7)?,
            avg_grade_pct: r.get(8)?,
            rank: r.get(9)?,
            effort_count: r.get(10)?,
        })
    })?;
    rows.collect()
}

/// One-time backfill: RECOMPUTE avg_power_w for every effort of every
/// powered activity (not just NULL rows — a basis change must be able to
/// overwrite old numbers under a fresh flag). By the efforts' own stored
/// indices, no rematching. `power_w IS NOT NULL` mirrors the matcher: an
/// all-zero recording is a real meter reading 0 W, not "meterless". Only
/// activities that BOTH have efforts and carry power are touched, so the
/// scan is tiny; one transaction, and a broken activity is logged and
/// skipped, never fatal for the rest (the sibling backfills' contract).
pub fn backfill_effort_power(conn: &Connection) -> Result<usize> {
    let ids: Vec<String> = {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT e.activity_id FROM segment_effort e
             WHERE EXISTS (SELECT 1 FROM trackpoint t
                           WHERE t.activity_id = e.activity_id
                             AND t.power_w IS NOT NULL)",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect::<Result<_>>()?
    };
    let tx = conn.unchecked_transaction()?;
    let mut n = 0usize;
    for aid in &ids {
        let filled = backfill_one_activity(&tx, aid);
        match filled {
            Ok(k) => n += k,
            Err(e) => eprintln!("Effort-power backfill: skipping activity {aid}: {e}"),
        }
    }
    tx.commit()?;
    Ok(n)
}

fn backfill_one_activity(conn: &Connection, activity_id: &str) -> Result<usize> {
    let mut t: Vec<Option<f64>> = Vec::new();
    let mut power_w: Vec<Option<i32>> = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT t, power_w FROM trackpoint WHERE activity_id = ?1 ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(params![activity_id], |r| {
            Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<i32>>(1)?))
        })?;
        for row in rows {
            let (ts, p) = row?;
            t.push(ts.as_deref().and_then(crate::db::trackpoints::parse_time_seconds));
            power_w.push(p);
        }
    }
    let efforts: Vec<(i64, i64, i64)> = {
        let mut stmt = conn.prepare(
            "SELECT id, start_idx, end_idx FROM segment_effort WHERE activity_id = ?1",
        )?;
        let rows = stmt.query_map(params![activity_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?;
        rows.collect::<Result<_>>()?
    };
    let mut n = 0usize;
    for (id, start_idx, end_idx) in efforts {
        if let Some(w) = avg_power(&t, &power_w, start_idx as usize, end_idx as usize) {
            conn.execute(
                "UPDATE segment_effort SET avg_power_w = ?1 WHERE id = ?2",
                params![w, id],
            )?;
            n += 1;
        }
    }
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use crate::models::activity::Activity;
    use crate::models::segment::NewSegmentMeta;
    use crate::models::trackpoint::TrackPoint;

    const STEP_DEG: f64 = 0.0001; // ≈11.1 m of latitude per point
    const T0: i64 = 1_750_000_000;

    pub(super) fn insert_activity(conn: &Connection, id: &str, sport: &str) {
        let a = Activity {
            id: id.to_string(),
            start_time: "2026-08-01T08:00:00+00:00".to_string(),
            sport_type: sport.to_string(),
            ..Default::default()
        };
        db::activities::insert_activity(conn, &a).unwrap();
    }

    /// Straight north track: `n` points, `secs_per_point` apart (0 = timeless).
    pub(super) fn insert_track(conn: &Connection, id: &str, n: usize, secs_per_point: i64) {
        let tps: Vec<TrackPoint> = (0..n)
            .map(|i| TrackPoint {
                activity_id: id.to_string(),
                t: (secs_per_point > 0).then(|| {
                    chrono::DateTime::from_timestamp(T0 + i as i64 * secs_per_point, 0)
                        .unwrap()
                        .to_rfc3339()
                }),
                lat: Some(55.0 + i as f64 * STEP_DEG),
                lon: Some(37.0),
                altitude_m: None, speed_mps: None,
                hr: None, cadence: None, power_w: None, temperature_c: None,
                vertical_oscillation_mm: None, stance_time_ms: None, stance_time_percent: None,
                step_length_mm: None, grade_percent: None,
                left_right_balance: None, left_torque_effectiveness: None,
                right_torque_effectiveness: None, left_pedal_smoothness: None,
                right_pedal_smoothness: None,
            })
            .collect();
        db::trackpoints::insert_trackpoints(conn, &tps).unwrap();
    }

    /// Save a segment cut from the canonical straight line, indices a..=b.
    pub(super) fn insert_line_segment(conn: &mut Connection, seg_id: &str, source: &str, a: usize, b: usize) {
        let geo = db::trackpoints::get_track_geometry(conn, source).unwrap();
        let (seg, points) = db::segments::build_segment(
            NewSegmentMeta {
                name: "Line",
                sport: "ride",
                activity_id: source,
                id: seg_id,
                created_at: "2026-08-24T10:00:00Z",
            },
            a,
            b,
            &geo,
        )
        .unwrap();
        db::segments::insert_segment(conn, &seg, &points).unwrap();
    }

    fn setup(conn: &mut Connection) {
        insert_activity(conn, "a1", "ride");
        insert_track(conn, "a1", 100, 10);
        insert_line_segment(conn, "seg1", "a1", 20, 50);
    }

    /// Same straight-north track, with a power meter: watts = point index
    /// (deterministic, so range means are exact).
    pub(super) fn insert_powered_track(conn: &Connection, id: &str, n: usize) {
        let tps: Vec<TrackPoint> = (0..n)
            .map(|i| TrackPoint {
                activity_id: id.to_string(),
                t: Some(
                    // 1 s cadence: the elapsed-basis grid then equals the
                    // sample sequence and range means stay exact integers.
                    chrono::DateTime::from_timestamp(T0 + i as i64, 0)
                        .unwrap()
                        .to_rfc3339(),
                ),
                lat: Some(55.0 + i as f64 * STEP_DEG),
                lon: Some(37.0),
                altitude_m: None, speed_mps: None,
                hr: None, cadence: None, power_w: Some(i as i32), temperature_c: None,
                vertical_oscillation_mm: None, stance_time_ms: None, stance_time_percent: None,
                step_length_mm: None, grade_percent: None,
                left_right_balance: None, left_torque_effectiveness: None,
                right_torque_effectiveness: None, left_pedal_smoothness: None,
                right_pedal_smoothness: None,
            })
            .collect();
        db::trackpoints::insert_trackpoints(conn, &tps).unwrap();
    }

    #[test]
    fn avg_power_elapsed_basis_zeros_and_holds() {
        // 1 Hz timestamps: plain mean, explicit 0 W counts, None is a gap.
        let t: Vec<Option<f64>> = (0..4).map(|i| Some(1000.0 + i as f64)).collect();
        let p = [Some(0), Some(100), None, Some(200)];
        // Grid over the range: [0, 100, 100(held), 200] ⇒ 100.
        assert_eq!(avg_power(&t, &p, 0, 3), Some(100.0));
        assert_eq!(avg_power(&t, &p, 1, 1), Some(100.0));
        // A range with no power at all reads as "no meter", not 0 W.
        assert_eq!(avg_power(&t, &[None, None], 0, 1), None);
        // Out-of-range indices are a desync, not something to clamp into a
        // plausible number.
        assert_eq!(avg_power(&t, &p, 2, 99), None);
        assert_eq!(avg_power(&t, &p, 3, 2), None);
        assert_eq!(avg_power(&[], &[], 0, 5), None);
    }

    #[test]
    fn avg_power_pauses_count_as_zero_matching_elapsed() {
        // Two samples 60 s apart at 300 W (auto-pause between): the hold
        // covers 10 s, the rest is pause zeros — elapsed basis means the
        // average reflects the same wall clock elapsed_s reports.
        let t = vec![Some(1000.0), Some(1060.0)];
        let p = vec![Some(300), Some(300)];
        // Grid: 61 slots, 12 carry 300 (sample+10 held+sample) ⇒ 12·300/61.
        let got = avg_power(&t, &p, 0, 1).unwrap();
        assert!((got - 300.0 * 12.0 / 61.0).abs() < 1e-9, "got {got}");
    }

    #[test]
    fn match_stores_avg_power_when_the_track_has_watts() {
        let mut conn = db::test_db();
        insert_activity(&conn, "a1", "ride");
        insert_powered_track(&conn, "a1", 100);
        insert_line_segment(&mut conn, "seg1", "a1", 20, 50);

        assert_eq!(match_activity(&conn, "a1").unwrap(), 1);
        let rows = efforts_for_activity(&conn, "a1").unwrap();
        // watts = index ⇒ mean over 20..=50 is exactly 35.
        assert_eq!(rows[0].avg_power_w, Some(35.0));
        let lb = efforts_for_segment(&conn, "seg1").unwrap();
        assert_eq!(lb[0].avg_power_w, Some(35.0));
    }

    #[test]
    fn backfill_fills_pre_column_efforts_and_skips_meterless() {
        let mut conn = db::test_db();
        insert_activity(&conn, "a1", "ride");
        insert_powered_track(&conn, "a1", 100);
        insert_line_segment(&mut conn, "seg1", "a1", 20, 50);
        insert_activity(&conn, "a2", "ride");
        insert_track(&conn, "a2", 100, 10); // no power meter
        assert_eq!(match_activity(&conn, "a1").unwrap(), 1);
        assert_eq!(match_activity(&conn, "a2").unwrap(), 1);

        // Simulate rows written before the column existed.
        conn.execute("UPDATE segment_effort SET avg_power_w = NULL", []).unwrap();

        let n = backfill_effort_power(&conn).unwrap();
        assert_eq!(n, 1, "only the powered activity's effort is filled");
        let rows = efforts_for_segment(&conn, "seg1").unwrap();
        let by_activity: Vec<(String, Option<f64>)> = rows
            .iter()
            .map(|r| (r.activity_id.clone(), r.avg_power_w))
            .collect();
        assert!(by_activity.contains(&("a1".to_string(), Some(35.0))));
        assert!(by_activity.contains(&("a2".to_string(), None)));
    }

    #[test]
    fn match_activity_finds_and_times_the_pass() {
        let mut conn = db::test_db();
        setup(&mut conn);

        assert_eq!(match_activity(&conn, "a1").unwrap(), 1);
        let rows = efforts_for_activity(&conn, "a1").unwrap();
        assert_eq!(rows.len(), 1);
        let e = &rows[0];
        assert_eq!(e.segment_name, "Line");
        assert_eq!((e.start_idx, e.end_idx), (20, 50));
        // 30 hops × 10 s.
        assert_eq!(e.elapsed_s, Some(300.0));
        assert_eq!(e.rank, Some(1));
        assert_eq!(e.effort_count, 1);
        assert!(e.distance_m > 0.0);

        // Rematching is a full pair refresh — no duplicate rows.
        assert_eq!(match_activity(&conn, "a1").unwrap(), 1);
        assert_eq!(efforts_for_activity(&conn, "a1").unwrap().len(), 1);
    }

    #[test]
    fn ranks_order_by_elapsed_across_activities() {
        let mut conn = db::test_db();
        setup(&mut conn);
        match_activity(&conn, "a1").unwrap();

        // A second, faster ride over the same line (5 s per point).
        insert_activity(&conn, "a2", "ride");
        insert_track(&conn, "a2", 100, 5);
        assert_eq!(match_activity(&conn, "a2").unwrap(), 1);

        let fast = &efforts_for_activity(&conn, "a2").unwrap()[0];
        let slow = &efforts_for_activity(&conn, "a1").unwrap()[0];
        assert_eq!(fast.rank, Some(1));
        assert_eq!(slow.rank, Some(2));
        assert_eq!(fast.effort_count, 2);
        assert_eq!(slow.effort_count, 2);
    }

    #[test]
    fn timeless_track_matches_without_rank() {
        let mut conn = db::test_db();
        setup(&mut conn);
        match_activity(&conn, "a1").unwrap();

        insert_activity(&conn, "a3", "ride");
        insert_track(&conn, "a3", 100, 0); // GPX without timestamps
        assert_eq!(match_activity(&conn, "a3").unwrap(), 1);

        let e = &efforts_for_activity(&conn, "a3").unwrap()[0];
        assert_eq!(e.elapsed_s, None);
        assert_eq!(e.rank, None);
        // The timed count excludes the timeless pass.
        assert_eq!(e.effort_count, 1);
    }

    #[test]
    fn other_sport_does_not_match() {
        let mut conn = db::test_db();
        setup(&mut conn);
        insert_activity(&conn, "r1", "run");
        insert_track(&conn, "r1", 100, 10);
        assert_eq!(match_activity(&conn, "r1").unwrap(), 0);
        assert!(efforts_for_activity(&conn, "r1").unwrap().is_empty());
    }

    /// A virtual ride's track is a simulator's (#190): it matches no
    /// segment on import, the backfill skips it, and a segment of its own
    /// sport reaches no activity.
    #[test]
    fn a_virtual_ride_matches_no_segment() {
        let mut conn = db::test_db();
        setup(&mut conn);
        insert_activity(&conn, "zw", "virtual_ride");
        insert_track(&conn, "zw", 100, 10);
        assert_eq!(match_activity(&conn, "zw").unwrap(), 0);
        assert_eq!(rematch_activity(&conn, "zw").unwrap(), 0);
        assert!(efforts_for_activity(&conn, "zw").unwrap().is_empty());

        // Even a segment of the virtual sport itself matches nothing.
        insert_line_segment(&mut conn, "vseg", "zw", 20, 50);
        conn.execute("UPDATE segment SET sport = 'virtual_ride' WHERE id = 'vseg'", []).unwrap();
        assert!(activity_ids_for_sport(&conn, "virtual_ride").unwrap().is_empty());
        assert_eq!(backfill_segment(&conn, "vseg").unwrap(), 0);
        assert_eq!(backfill_all_segments(&conn).unwrap(), 1, "only the road ride's pass");
        assert!(efforts_for_activity(&conn, "zw").unwrap().is_empty());
    }

    /// A segment saved from a virtual ride before #190 lies on the
    /// simulator's coordinates — and Zwift's Richmond or Rouvy's routes sit
    /// on real ground (#198). Such a segment matches no real ride, shows on
    /// no activity page, offers itself as no duplicate and is not listed;
    /// deleting its source takes it along, while a real source's segment
    /// outlives its activity as before.
    #[test]
    fn a_segment_drawn_on_a_simulated_course_is_inert() {
        let mut conn = db::test_db();
        setup(&mut conn); // a1 (ride) + seg1 cut from it
        insert_activity(&conn, "zw", "ride");
        insert_track(&conn, "zw", 100, 10);
        insert_line_segment(&mut conn, "zseg", "zw", 20, 50); // saved while it was a ride
        conn.execute("UPDATE activity SET sport_type = 'virtual_ride' WHERE id = 'zw'", []).unwrap();
        insert_activity(&conn, "road", "ride");
        insert_track(&conn, "road", 100, 10);

        assert_eq!(match_activity(&conn, "road").unwrap(), 1, "seg1 only");
        // An effort left from before, on the hidden segment, shows nowhere.
        conn.execute(
            "INSERT INTO segment_effort (segment_id, activity_id, start_idx, end_idx, elapsed_s, distance_m) VALUES ('zseg', 'road', 20, 50, 300, 333)",
            [],
        )
        .unwrap();
        let shown: Vec<String> = efforts_for_activity(&conn, "road").unwrap().into_iter().map(|e| e.segment_id).collect();
        assert_eq!(shown, vec!["seg1"]);
        assert_eq!(backfill_all_segments(&conn).unwrap(), 2, "a1 and road on seg1, nothing on zseg");
        let listed: Vec<String> = db::segments::list_segments(&conn).unwrap().into_iter().map(|s| s.id).collect();
        assert_eq!(listed, vec!["seg1"]);
        let (s, _) = db::segments::build_segment(
            NewSegmentMeta { name: "Again", sport: "ride", activity_id: "road", id: "x", created_at: "t" },
            20,
            50,
            &db::trackpoints::get_track_geometry(&conn, "road").unwrap(),
        )
        .unwrap();
        let similar: Vec<String> = db::segments::find_similar(&conn, "ride", s.start_lat, s.start_lon, s.end_lat, s.end_lon, s.distance_m)
            .unwrap()
            .into_iter()
            .map(|h| h.id)
            .collect();
        assert_eq!(similar, vec!["seg1"]);

        // Deleting the virtual source takes its segment along; deleting a
        // real source leaves the segment, listed, as before.
        db::activities::delete_activity(&conn, "zw").unwrap();
        db::activities::delete_activity(&conn, "a1").unwrap();
        let left: Vec<String> = {
            let mut st = conn.prepare("SELECT id FROM segment ORDER BY id").unwrap();
            st.query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect()
        };
        assert_eq!(left, vec!["seg1"]);
        let listed: Vec<String> = db::segments::list_segments(&conn).unwrap().into_iter().map(|s| s.id).collect();
        assert_eq!(listed, vec!["seg1"], "an orphan of a real ride stays listed");
    }

    #[test]
    fn backfill_covers_existing_activities() {
        let mut conn = db::test_db();
        insert_activity(&conn, "a1", "ride");
        insert_track(&conn, "a1", 100, 10);
        insert_activity(&conn, "a2", "ride");
        insert_track(&conn, "a2", 100, 5);
        insert_line_segment(&mut conn, "seg1", "a1", 20, 50);

        assert_eq!(backfill_segment(&conn, "seg1").unwrap(), 2);
        assert_eq!(efforts_for_activity(&conn, "a1").unwrap().len(), 1);
        assert_eq!(efforts_for_activity(&conn, "a2").unwrap().len(), 1);
    }

    #[test]
    fn backfill_all_segments_covers_every_segment() {
        let mut conn = db::test_db();
        insert_activity(&conn, "a1", "ride");
        insert_track(&conn, "a1", 100, 10);
        insert_line_segment(&mut conn, "seg1", "a1", 20, 50);
        insert_line_segment(&mut conn, "seg2", "a1", 55, 90);

        assert_eq!(backfill_all_segments(&conn).unwrap(), 2);
        assert_eq!(efforts_for_activity(&conn, "a1").unwrap().len(), 2);
        // Idempotent — a rerun refreshes, never duplicates.
        assert_eq!(backfill_all_segments(&conn).unwrap(), 2);
        assert_eq!(efforts_for_activity(&conn, "a1").unwrap().len(), 2);
    }

    #[test]
    fn sport_change_rematches_and_drops_stale_efforts() {
        let mut conn = db::test_db();
        setup(&mut conn);
        match_activity(&conn, "a1").unwrap();
        assert_eq!(efforts_for_activity(&conn, "a1").unwrap().len(), 1);

        // The ride becomes a run: its ride-segment efforts must vanish.
        conn.execute("UPDATE activity SET sport_type='run' WHERE id='a1'", [])
            .unwrap();
        assert_eq!(rematch_activity(&conn, "a1").unwrap(), 0);
        assert!(efforts_for_activity(&conn, "a1").unwrap().is_empty());

        // And back: rematching restores the effort.
        conn.execute("UPDATE activity SET sport_type='ride' WHERE id='a1'", [])
            .unwrap();
        assert_eq!(rematch_activity(&conn, "a1").unwrap(), 1);
    }

    #[test]
    fn rank_ties_share_the_place() {
        let mut conn = db::test_db();
        setup(&mut conn);
        match_activity(&conn, "a1").unwrap();
        // An identical-speed twin of a1.
        insert_activity(&conn, "a2", "ride");
        insert_track(&conn, "a2", 100, 10);
        match_activity(&conn, "a2").unwrap();

        let e1 = &efforts_for_activity(&conn, "a1").unwrap()[0];
        let e2 = &efforts_for_activity(&conn, "a2").unwrap()[0];
        assert_eq!(e1.rank, Some(1));
        assert_eq!(e2.rank, Some(1));
        assert_eq!(e1.effort_count, 2);
    }

    #[test]
    fn rematch_compacts_efforts_that_no_longer_match() {
        let mut conn = db::test_db();
        setup(&mut conn);
        match_activity(&conn, "a1").unwrap();
        assert_eq!(efforts_for_activity(&conn, "a1").unwrap().len(), 1);

        // Replace the activity's track with a different road (lon shifted
        // ~700 m) — the old effort must be REMOVED by the refresh, not kept.
        conn.execute("DELETE FROM trackpoint WHERE activity_id='a1'", [])
            .unwrap();
        let tps: Vec<TrackPoint> = (0..100)
            .map(|i| TrackPoint {
                activity_id: "a1".to_string(),
                t: None,
                lat: Some(55.0 + i as f64 * STEP_DEG),
                lon: Some(37.01),
                altitude_m: None, speed_mps: None,
                hr: None, cadence: None, power_w: None, temperature_c: None,
                vertical_oscillation_mm: None, stance_time_ms: None, stance_time_percent: None,
                step_length_mm: None, grade_percent: None,
                left_right_balance: None, left_torque_effectiveness: None,
                right_torque_effectiveness: None, left_pedal_smoothness: None,
                right_pedal_smoothness: None,
            })
            .collect();
        db::trackpoints::insert_trackpoints(&conn, &tps).unwrap();

        assert_eq!(match_activity(&conn, "a1").unwrap(), 0);
        assert!(efforts_for_activity(&conn, "a1").unwrap().is_empty());
    }

    #[test]
    fn backwards_clock_yields_untimed_effort() {
        let mut conn = db::test_db();
        insert_activity(&conn, "a1", "ride");
        // Clock runs BACKWARDS (device glitch): elapsed must be None, never
        // negative.
        insert_track(&conn, "a1", 100, -10);
        insert_line_segment(&mut conn, "seg1", "a1", 20, 50);
        assert_eq!(match_activity(&conn, "a1").unwrap(), 1);
        let e = &efforts_for_activity(&conn, "a1").unwrap()[0];
        assert_eq!(e.elapsed_s, None);
        assert_eq!(e.rank, None);
    }

    #[test]
    fn efforts_cascade_with_segment_and_activity() {
        let mut conn = db::test_db();
        setup(&mut conn);
        match_activity(&conn, "a1").unwrap();

        conn.execute("DELETE FROM segment WHERE id='seg1'", []).unwrap();
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM segment_effort", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);
    }
}



#[cfg(test)]
mod page_tests {
    use super::tests::{insert_activity, insert_line_segment, insert_powered_track, insert_track};
    use super::*;
    use crate::db;

    #[test]
    fn list_segments_aggregates_efforts() {
        let mut conn = db::test_db();
        insert_activity(&conn, "a1", "ride");
        insert_track(&conn, "a1", 100, 10);
        insert_activity(&conn, "a2", "ride");
        insert_track(&conn, "a2", 100, 5);
        insert_line_segment(&mut conn, "seg1", "a1", 20, 50);
        backfill_segment(&conn, "seg1").unwrap();
        // A second segment with no efforts at all.
        insert_line_segment(&mut conn, "seg2", "a1", 60, 90);

        let rows = db::segments::list_segments(&conn).unwrap();
        assert_eq!(rows.len(), 2);
        let s1 = rows.iter().find(|r| r.id == "seg1").unwrap();
        assert_eq!(s1.effort_count, 2);
        // Best of 10 s/point vs 5 s/point pacing: 30 hops × 5 s.
        assert_eq!(s1.best_elapsed_s, Some(150.0));
        assert_eq!(s1.best_effort_power_w, None, "meterless library stays null");
        let s2 = rows.iter().find(|r| r.id == "seg2").unwrap();
        assert_eq!(s2.effort_count, 0);
        assert_eq!(s2.best_elapsed_s, None);
        assert_eq!(s2.best_effort_power_w, None);
    }

    #[test]
    fn saving_a_segment_fills_power_via_match_pair() {
        // The save-time path (backfill_segment → match_pair) must store power
        // too — a regression here is unfixable later: the one-shot startup
        // backfill's flag is already set by then.
        let mut conn = db::test_db();
        insert_activity(&conn, "a1", "ride");
        insert_powered_track(&conn, "a1", 100);
        insert_line_segment(&mut conn, "seg1", "a1", 20, 50);

        backfill_segment(&conn, "seg1").unwrap();
        let rows = efforts_for_segment(&conn, "seg1").unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].avg_power_w, Some(35.0));
    }

    #[test]
    fn list_segments_power_belongs_to_the_fastest_pass() {
        // "Power" sits next to "Best" — it must describe the SAME pass, not
        // the wattiest one. Fast pass 200 W, slow pass 268 W ⇒ 200.
        let mut conn = db::test_db();
        insert_activity(&conn, "a1", "ride");
        insert_track(&conn, "a1", 100, 10);
        insert_line_segment(&mut conn, "seg1", "a1", 20, 50);
        conn.execute_batch(
            "INSERT INTO segment_effort (segment_id, activity_id, start_idx, end_idx,
                 start_time_epoch_s, elapsed_s, distance_m, avg_power_w) VALUES
             ('seg1', 'a1', 20, 50, 1.0, 100.0, 330.0, 200.0),
             ('seg1', 'a1', 60, 90, 2.0, 150.0, 330.0, 268.0),
             ('seg1', 'a1', 10, 15, NULL, NULL, 60.0, 999.0);",
        )
        .unwrap();

        let rows = db::segments::list_segments(&conn).unwrap();
        let s1 = rows.iter().find(|r| r.id == "seg1").unwrap();
        assert_eq!(s1.best_elapsed_s, Some(100.0));
        // Not 268 (slower pass), not 999 (untimed pass).
        assert_eq!(s1.best_effort_power_w, Some(200.0));
    }

    #[test]
    fn leaderboard_orders_best_first_untimed_last() {
        let mut conn = db::test_db();
        insert_activity(&conn, "a1", "ride");
        insert_track(&conn, "a1", 100, 10);
        insert_activity(&conn, "a2", "ride");
        insert_track(&conn, "a2", 100, 5);
        insert_activity(&conn, "a3", "ride");
        insert_track(&conn, "a3", 100, 0); // timeless
        insert_line_segment(&mut conn, "seg1", "a1", 20, 50);
        backfill_segment(&conn, "seg1").unwrap();

        let rows = efforts_for_segment(&conn, "seg1").unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].activity_id, "a2");
        assert_eq!(rows[0].rank, Some(1));
        assert_eq!(rows[1].activity_id, "a1");
        assert_eq!(rows[1].rank, Some(2));
        // Untimed pass trails without a rank.
        assert_eq!(rows[2].activity_id, "a3");
        assert_eq!(rows[2].rank, None);
        assert_eq!(rows[2].elapsed_s, None);
    }

    #[test]
    fn rename_validates_existence_delete_cascades() {
        let mut conn = db::test_db();
        insert_activity(&conn, "a1", "ride");
        insert_track(&conn, "a1", 100, 10);
        insert_line_segment(&mut conn, "seg1", "a1", 20, 50);
        backfill_segment(&conn, "seg1").unwrap();

        db::segments::rename_segment(&conn, "seg1", "Renamed").unwrap();
        let rows = db::segments::list_segments(&conn).unwrap();
        assert_eq!(rows[0].name, "Renamed");
        assert!(db::segments::rename_segment(&conn, "ghost", "x").is_err());

        db::segments::delete_segment(&conn, "seg1").unwrap();
        let (segs, pts, effs): (i64, i64, i64) = conn
            .query_row(
                "SELECT (SELECT COUNT(*) FROM segment),
                        (SELECT COUNT(*) FROM segment_point),
                        (SELECT COUNT(*) FROM segment_effort)",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!((segs, pts, effs), (0, 0, 0));
    }
}
