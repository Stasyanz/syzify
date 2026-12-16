use rusqlite::{params, Connection, OptionalExtension, Result};

use crate::models::raw_file::{RawFile, RawFileKind, ActivityFitFile};

pub fn insert_raw_file(conn: &Connection, raw: &RawFile) -> Result<()> {
    insert_raw_file_of_kind(conn, raw, RawFileKind::Activity)
}

/// The activity a file came in as, by the name it had (the newest, should
/// the name have come twice).
pub fn activity_of_original(conn: &Connection, original_path: &str) -> Result<Option<String>> {
    conn.query_row(
        "SELECT activity_id FROM raw_file WHERE original_path = ?1 AND activity_id IS NOT NULL
         ORDER BY rowid DESC LIMIT 1",
        params![original_path],
        |r| r.get(0),
    )
    .optional()
}

/// Monitor files share the table (hash dedup, encryption, backups) with
/// `activity_id` NULL and `kind = 'monitoring'`.
pub fn insert_raw_file_of_kind(conn: &Connection, raw: &RawFile, kind: RawFileKind) -> Result<()> {
    conn.execute(
        "INSERT INTO raw_file (id, activity_id, path_in_vault, original_path, format,
         hash_sha256, parse_status, failure_reason, kind)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            raw.id,
            raw.activity_id,
            raw.path_in_vault,
            raw.original_path,
            raw.format,
            raw.hash_sha256,
            raw.parse_status,
            raw.failure_reason,
            kind.as_str(),
        ],
    )?;
    Ok(())
}

pub fn hash_exists(conn: &Connection, hash: &str) -> Result<bool> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM raw_file WHERE hash_sha256 = ?1",
        params![hash],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

/// Every stored raw-file path — input for encryption crash-drift repair.
pub fn all_paths(conn: &Connection) -> Result<Vec<String>> {
    let mut stmt = conn.prepare("SELECT path_in_vault FROM raw_file")?;
    let rows = stmt.query_map([], |row| row.get(0))?;
    rows.collect()
}

/// Update a raw file's stored path (used when encrypting/decrypting the vault
/// rewrites files under new names).
pub fn update_path(conn: &Connection, old_path: &str, new_path: &str) -> Result<()> {
    conn.execute(
        "UPDATE raw_file SET path_in_vault = ?1 WHERE path_in_vault = ?2",
        params![new_path, old_path],
    )?;
    Ok(())
}

/// Remove one raw_file row — the import path's compensation when a later
/// step fails after the row was written (a stranded row would keep its hash
/// blocking a re-import forever). The monitoring tables reference it with
/// ON DELETE SET NULL / CASCADE, so nothing else needs touching.
pub fn delete_by_id(conn: &Connection, id: &str) -> Result<()> {
    conn.execute("DELETE FROM raw_file WHERE id = ?1", params![id])?;
    Ok(())
}

/// `(id, path_in_vault)` of the given Monitor files — the delete-range
/// path removes the files from disk before dropping their rows. Filtered
/// by kind so an activity's file can never be named by mistake.
pub fn monitoring_paths_by_ids(
    conn: &Connection,
    ids: &[String],
) -> Result<Vec<(String, String)>> {
    let mut stmt = conn.prepare(
        "SELECT id, path_in_vault FROM raw_file WHERE id = ?1 AND kind = 'monitoring'",
    )?;
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        let row = stmt
            .query_row(params![id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .optional()?;
        if let Some(row) = row {
            out.push(row);
        }
    }
    Ok(out)
}

/// Monitor files nothing points at any more: no reading of any kind, and
/// either no span row (a corrupt timestamp keeps `store` from writing one)
/// or a span no remaining day overlaps (the same test `delete_range`
/// applies, for a file whose days are gone but whose removal the OS
/// refused last time). Their readings were deleted — or never stored — so
/// the file is data the user asked to be rid of, and its hash blocks a
/// re-import for nothing. Also what an interrupted delete leaves behind
/// (rows committed, files not yet removed), so the next delete finishes
/// the job.
pub fn orphan_monitoring_files(conn: &Connection) -> Result<Vec<(String, String)>> {
    let mut stmt = conn.prepare(
        "SELECT r.id, r.path_in_vault FROM raw_file r
         WHERE r.kind = 'monitoring'
           AND NOT EXISTS
             (SELECT 1 FROM monitoring_raw_file s
              WHERE s.raw_file_id = r.id
                AND EXISTS (
                  SELECT 1 FROM monitoring_day d
                  WHERE ((julianday(d.date) - 2440587.5) * 86400 - d.tz_offset_s)
                        < s.last_ts - 181
                    AND ((julianday(d.date) - 2440587.5) * 86400 - d.tz_offset_s + 86400)
                        > s.first_ts))
           AND NOT EXISTS
             (SELECT 1 FROM monitoring_sample m WHERE m.raw_file_id = r.id)
           AND NOT EXISTS
             (SELECT 1 FROM monitoring_total t WHERE t.raw_file_id = r.id)
           AND NOT EXISTS
             (SELECT 1 FROM monitoring_active_minutes a WHERE a.raw_file_id = r.id)
         ORDER BY r.id",
    )?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    rows.collect()
}

/// Delete the raw_file rows tied to an activity. Called by delete_activity
/// BEFORE the activity row goes away: the FK is ON DELETE SET NULL, which
/// would orphan the rows — their hash stays in the dedup index forever, so
/// the same file could never be imported again (silently Skipped).
pub fn delete_for_activity(conn: &Connection, activity_id: &str) -> Result<()> {
    conn.execute(
        "DELETE FROM raw_file WHERE activity_id = ?1",
        params![activity_id],
    )?;
    Ok(())
}

/// Read helper for an activity's raw source files (delete_activity uses it to
/// remove the files from the vault alongside the rows).
/// Every activity's stored FIT files with the device the activity names —
/// one row per file, ordered so the earliest-imported file of an activity
/// comes first. Unlinked (content-duplicate) rows are not activities and
/// are left out.
pub fn activity_fit_files(conn: &Connection) -> Result<Vec<ActivityFitFile>> {
    let mut stmt = conn.prepare(
        "SELECT r.activity_id, r.path_in_vault, a.source_device
         FROM raw_file r JOIN activity a ON a.id = r.activity_id
         WHERE r.format = 'fit'
         ORDER BY r.activity_id, r.imported_at, r.id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(ActivityFitFile {
            activity_id: row.get(0)?,
            path_in_vault: row.get(1)?,
            source_device: row.get(2)?,
        })
    })?;
    rows.collect()
}

/// The stored file an activity was imported from, when it is a FIT (#447):
/// its first row, in the order the rows were written. A later file of the
/// same workout, kept linked as a duplicate — another device's FIT after a
/// GPX — is not it.
pub fn source_fit(conn: &Connection, activity_id: &str) -> Result<Option<String>> {
    conn.query_row(
        "SELECT path_in_vault FROM
           (SELECT path_in_vault, format FROM raw_file WHERE activity_id = ?1 ORDER BY imported_at, rowid LIMIT 1)
         WHERE format = 'fit'",
        params![activity_id],
        |r| r.get(0),
    )
    .optional()
}

pub fn get_raw_files_for_activity(conn: &Connection, activity_id: &str) -> Result<Vec<RawFile>> {
    let mut stmt = conn.prepare(
        "SELECT id, activity_id, path_in_vault, original_path, format,
         hash_sha256, imported_at, parse_status, failure_reason
         FROM raw_file WHERE activity_id = ?1",
    )?;

    let rows = stmt.query_map(params![activity_id], |row| {
        Ok(RawFile {
            id: row.get(0)?,
            activity_id: row.get(1)?,
            path_in_vault: row.get(2)?,
            original_path: row.get(3)?,
            format: row.get(4)?,
            hash_sha256: row.get(5)?,
            imported_at: row.get(6)?,
            parse_status: row.get(7)?,
            failure_reason: row.get(8)?,
        })
    })?;

    let mut files = Vec::new();
    for row in rows {
        files.push(row?);
    }
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;

    fn sample_raw(id: &str, hash: &str) -> RawFile {
        RawFile {
            id: id.to_string(),
            activity_id: None,
            path_in_vault: format!("raw/{}.fit", id),
            original_path: Some("/tmp/test.fit".to_string()),
            format: "fit".to_string(),
            hash_sha256: hash.to_string(),
            imported_at: String::new(),
            parse_status: "ok".to_string(),
            failure_reason: None,
        }
    }

    #[test]
    fn insert_and_check_hash() {
        let conn = db::test_db();
        let raw = sample_raw("rf-1", "abc123");
        insert_raw_file(&conn, &raw).unwrap();

        assert!(hash_exists(&conn, "abc123").unwrap());
        assert!(!hash_exists(&conn, "different").unwrap());
    }

    #[test]
    fn get_raw_files_for_activity_links() {
        let conn = db::test_db();
        // Need an activity first
        let a = crate::models::activity::Activity {
            id: "act-rf".to_string(),
            start_time: "2025-06-01T08:00:00+00:00".to_string(),
            timezone_offset: None,
            sport_type: "run".to_string(),
            title: None, notes: None,
            distance_m: None, duration_s: None,
            elev_gain_m: None, elev_loss_m: None,
            avg_speed_mps: None, max_speed_mps: None,
            avg_hr: None, max_hr: None, avg_cadence: None,
            calories: None,
            avg_temperature_c: None, max_temperature_c: None,
            source_device: None, location_name: None,
            start_lat: None, start_lon: None,
            avg_power_w: None, max_power_w: None, normalized_power_w: None,
            total_work_kj: None, threshold_power_w: None,
            training_stress_score: None, intensity_factor: None,
            training_effect_aerobic: None, training_effect_anaerobic: None, training_load_peak: None,
            avg_vertical_oscillation_mm: None, avg_stance_time_ms: None, avg_stance_time_percent: None,
            avg_step_length_mm: None, total_strides: None,
            min_hr: None, moving_time_s: None, sub_sport: None,
            avg_respiration_rate: None, max_respiration_rate: None,
            hrv_rmssd: None, hrv_sdrr: None, end_lat: None, end_lon: None,
            avg_left_torque_effectiveness: None, avg_right_torque_effectiveness: None,
            avg_left_pedal_smoothness: None, avg_right_pedal_smoothness: None,
            avg_left_right_balance: None,
            ..Default::default()
        };
        db::activities::insert_activity(&conn, &a).unwrap();

        let mut raw = sample_raw("rf-2", "xyz789");
        raw.activity_id = Some("act-rf".to_string());
        insert_raw_file(&conn, &raw).unwrap();

        let files = get_raw_files_for_activity(&conn, "act-rf").unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].hash_sha256, "xyz789");
    }

    #[test]
    fn the_source_fit_is_the_first_file_when_it_is_a_fit() {
        let conn = db::test_db();
        for id in ["a1", "a2", "a3"] {
            let a = crate::models::activity::Activity { id: id.into(), start_time: "2025-06-01T08:00:00+00:00".into(), ..Default::default() };
            db::activities::insert_activity(&conn, &a).unwrap();
        }
        let raw = |id: &str, activity: &str, format: &str| {
            let mut r = sample_raw(id, id);
            r.activity_id = Some(activity.into());
            r.format = format.into();
            insert_raw_file(&conn, &r).unwrap();
        };
        // a1: its FIT, then a duplicate FIT linked to it, all in one
        // second: the order they were written in decides.
        raw("first", "a1", "fit");
        raw("dup", "a1", "fit");
        // a2: imported from a GPX; another device's FIT came later.
        raw("a2-gpx", "a2", "gpx");
        raw("a2-fit", "a2", "fit");
        raw("only-gpx", "a3", "gpx");
        assert_eq!(source_fit(&conn, "a1").unwrap().as_deref(), Some("raw/first.fit"));
        // Written in another second, an earlier one comes first.
        conn.execute("UPDATE raw_file SET imported_at = '2000-01-01 00:00:00' WHERE id = 'dup'", []).unwrap();
        assert_eq!(source_fit(&conn, "a1").unwrap().as_deref(), Some("raw/dup.fit"));
        assert_eq!(source_fit(&conn, "a2").unwrap(), None, "the FIT is not what a2 came from");
        assert_eq!(source_fit(&conn, "a3").unwrap(), None);
        assert_eq!(source_fit(&conn, "none").unwrap(), None);
    }

    /// The backfill listing: FIT files only, joined to their activity's
    /// current device, unlinked rows skipped, earliest import first.
    #[test]
    fn activity_fit_files_lists_linked_fit_files_with_the_current_device() {
        let conn = db::test_db();
        let act = |id: &str, dev: Option<&str>| crate::models::activity::Activity {
            id: id.to_string(),
            start_time: "2025-06-01T08:00:00+00:00".to_string(),
            sport_type: "ride".to_string(),
            source_device: dev.map(str::to_string),
            ..Default::default()
        };
        db::activities::insert_activity(&conn, &act("a1", Some("Garmin 1620"))).unwrap();
        db::activities::insert_activity(&conn, &act("a2", None)).unwrap();

        let mut fit_late = sample_raw("rf-late", "h1");
        fit_late.activity_id = Some("a1".into());
        fit_late.format = "fit".into();
        fit_late.imported_at = "2025-06-02T00:00:00+00:00".into();
        let mut fit_early = sample_raw("rf-early", "h2");
        fit_early.activity_id = Some("a1".into());
        fit_early.format = "fit".into();
        fit_early.imported_at = "2025-06-01T00:00:00+00:00".into();
        let mut gpx = sample_raw("rf-gpx", "h3");
        gpx.activity_id = Some("a2".into());
        gpx.format = "gpx".into();
        let mut unlinked = sample_raw("rf-none", "h4");
        unlinked.format = "fit".into();
        for r in [&fit_late, &fit_early, &gpx, &unlinked] {
            insert_raw_file(&conn, r).unwrap();
        }

        let files = activity_fit_files(&conn).unwrap();
        assert_eq!(
            files,
            vec![
                ActivityFitFile { activity_id: "a1".into(), path_in_vault: fit_early.path_in_vault.clone(), source_device: Some("Garmin 1620".into()) },
                ActivityFitFile { activity_id: "a1".into(), path_in_vault: fit_late.path_in_vault.clone(), source_device: Some("Garmin 1620".into()) },
            ]
        );
    }

    /// delete_for_activity is scoped: other activities' rows AND unlinked
    /// (activity_id = NULL) rows survive. NULL rows are legitimate — the
    /// import pipeline stores content-duplicate files without a link — so
    /// they must keep guarding the dedup index.
    #[test]
    fn delete_for_activity_leaves_other_rows_alone() {
        let conn = db::test_db();
        for (act, id, hash) in [
            (Some("act-a"), "rf-a", "hash-a"),
            (Some("act-b"), "rf-b", "hash-b"),
            (None, "rf-dup", "hash-dup"),
        ] {
            conn.execute(
                "INSERT INTO activity (id, start_time) VALUES (?1, '2026-01-01T10:00:00+00:00')
                 ON CONFLICT DO NOTHING",
                params![act.unwrap_or("unused")],
            )
            .unwrap();
            let mut raw = sample_raw(id, hash);
            raw.activity_id = act.map(str::to_string);
            insert_raw_file(&conn, &raw).unwrap();
        }

        delete_for_activity(&conn, "act-a").unwrap();

        assert!(!hash_exists(&conn, "hash-a").unwrap(), "deleted activity's hash freed");
        assert!(hash_exists(&conn, "hash-b").unwrap(), "other activity untouched");
        assert!(
            hash_exists(&conn, "hash-dup").unwrap(),
            "unlinked content-duplicate rows must keep guarding the dedup index"
        );
    }

    #[test]
    fn update_path_rewrites_stored_path() {
        let conn = db::test_db();
        let raw = sample_raw("rf-3", "hash-3");
        insert_raw_file(&conn, &raw).unwrap();

        update_path(&conn, &raw.path_in_vault, "raw/rf-3.fit.enc").unwrap();

        let stored: String = conn
            .query_row(
                "SELECT path_in_vault FROM raw_file WHERE id = ?1",
                params!["rf-3"],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored, "raw/rf-3.fit.enc");
    }
}
