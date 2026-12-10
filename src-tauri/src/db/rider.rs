//! The rider profile (#360), kept in the vault's `setting` table: in the
//! vault database, so it is encrypted with it.

use rusqlite::{Connection, Result};

use crate::db::settings;
use crate::models::rider::RiderProfile;

const WEIGHT: &str = "rider.weight_kg";
const HEIGHT: &str = "rider.height_cm";

/// A stored value that does not read as a number is no value.
fn number(conn: &Connection, key: &str) -> Result<Option<f64>> {
    Ok(settings::get_setting(conn, key)?.and_then(|s| s.parse().ok()))
}

pub fn get(conn: &Connection) -> Result<RiderProfile> {
    Ok(RiderProfile { weight_kg: number(conn, WEIGHT)?, height_cm: number(conn, HEIGHT)? })
}

/// Write the profile; an unset value is removed. Both or neither.
pub fn set(conn: &Connection, profile: &RiderProfile) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    for (key, value) in [(WEIGHT, profile.weight_kg), (HEIGHT, profile.height_cm)] {
        match value {
            Some(v) => settings::set_setting(&tx, key, &v.to_string())?,
            None => settings::delete_setting(&tx, key)?,
        }
    }
    tx.commit()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;

    #[test]
    fn a_profile_round_trips_and_an_unset_value_goes() {
        let conn = db::test_db();
        assert_eq!(get(&conn).unwrap(), RiderProfile::default());
        let full = RiderProfile { weight_kg: Some(72.5), height_cm: Some(181.0) };
        set(&conn, &full).unwrap();
        assert_eq!(get(&conn).unwrap(), full);
        set(&conn, &RiderProfile { weight_kg: Some(72.5), height_cm: None }).unwrap();
        assert_eq!(get(&conn).unwrap(), RiderProfile { weight_kg: Some(72.5), height_cm: None });
        assert_eq!(settings::get_setting(&conn, HEIGHT).unwrap(), None, "removed, not left empty");
    }

    #[test]
    fn a_value_that_does_not_read_is_none() {
        let conn = db::test_db();
        settings::set_setting(&conn, WEIGHT, "heavy").unwrap();
        assert_eq!(get(&conn).unwrap().weight_kg, None);
    }

    #[test]
    fn both_values_are_written_or_neither() {
        let conn = db::test_db();
        set(&conn, &RiderProfile { weight_kg: Some(70.0), height_cm: Some(175.0) }).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER no_height BEFORE INSERT ON setting WHEN NEW.key = 'rider.height_cm'
             BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
        )
        .unwrap();
        assert!(set(&conn, &RiderProfile { weight_kg: Some(90.0), height_cm: Some(190.0) }).is_err());
        assert_eq!(get(&conn).unwrap(), RiderProfile { weight_kg: Some(70.0), height_cm: Some(175.0) });
    }
}
