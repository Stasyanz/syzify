use tauri::State;

use crate::db;
use crate::error::CommandError;
use crate::models::rider::RiderProfile;
use crate::state::AppState;

/// The rider's weight and height (#360), unset ones as null.
#[tauri::command]
pub fn get_rider_profile(state: State<AppState>) -> Result<RiderProfile, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(db::rider::get(&conn).map_err(|e| e.to_string())?)
}

/// Save the rider's weight and height; null clears one. A value out of
/// range is refused before anything is written.
#[tauri::command]
pub fn set_rider_profile(profile: RiderProfile, state: State<AppState>) -> Result<(), CommandError> {
    profile.validate()?;
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(db::rider::set(&conn, &profile).map_err(|e| e.to_string())?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::Manager;

    #[test]
    fn the_commands_save_and_read_the_profile_and_refuse_out_of_range() {
        let vault = crate::test_support::ScratchDir::new("rider_commands");
        let app = crate::test_support::mock_app_at(&vault);
        assert_eq!(get_rider_profile(app.state()).unwrap(), RiderProfile::default());
        let profile = RiderProfile { weight_kg: Some(68.0), height_cm: Some(172.0) };
        set_rider_profile(profile, app.state()).unwrap();
        assert_eq!(get_rider_profile(app.state()).unwrap(), profile);
        let err = set_rider_profile(RiderProfile { weight_kg: Some(400.0), height_cm: None }, app.state()).unwrap_err();
        assert_eq!(err.code, Some("rider.weightOutOfRange"));
        assert_eq!(get_rider_profile(app.state()).unwrap(), profile, "nothing written");
    }
}
