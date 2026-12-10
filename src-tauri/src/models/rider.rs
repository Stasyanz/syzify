//! The rider's own measures (#360), for simulating a ride on a smart trainer
//! (SIM, #341): the weight for climbs, rolling and the trainer's own model
//! (FE-C 0x37), the height for air drag (`CdA`). Either may be unset.

use std::ops::RangeInclusive;

use serde::{Deserialize, Serialize};

use crate::error::CommandError;

/// The weights a rider may give, in kg.
pub const WEIGHT_KG: RangeInclusive<f64> = 30.0..=250.0;
/// The heights a rider may give, in cm.
pub const HEIGHT_CM: RangeInclusive<f64> = 120.0..=230.0;

#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
pub struct RiderProfile {
    pub weight_kg: Option<f64>,
    pub height_cm: Option<f64>,
}

impl RiderProfile {
    /// A value out of range is refused, saying the range: the user typed
    /// it and can put it right.
    pub fn validate(&self) -> Result<(), CommandError> {
        if self.weight_kg.is_some_and(|w| !WEIGHT_KG.contains(&w)) {
            let (min, max) = (*WEIGHT_KG.start(), *WEIGHT_KG.end());
            return Err(CommandError::coded("rider.weightOutOfRange", format!("Weight must be between {min} and {max} kg"))
                .param("min", min)
                .param("max", max));
        }
        if self.height_cm.is_some_and(|h| !HEIGHT_CM.contains(&h)) {
            let (min, max) = (*HEIGHT_CM.start(), *HEIGHT_CM.end());
            return Err(CommandError::coded("rider.heightOutOfRange", format!("Height must be between {min} and {max} cm"))
                .param("min", min)
                .param("max", max));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_in_range_and_unset_ones_pass() {
        assert!(RiderProfile::default().validate().is_ok());
        assert!(RiderProfile { weight_kg: Some(30.0), height_cm: Some(230.0) }.validate().is_ok());
        assert!(RiderProfile { weight_kg: Some(250.0), height_cm: Some(120.0) }.validate().is_ok());
    }

    #[test]
    fn values_out_of_range_are_refused_coded() {
        let e = RiderProfile { weight_kg: Some(29.9), height_cm: None }.validate().unwrap_err();
        assert_eq!(e.code, Some("rider.weightOutOfRange"));
        assert_eq!(e.message, "Weight must be between 30 and 250 kg");
        assert_eq!(e.params.get("min"), Some(&serde_json::json!(30.0)));
        let e = RiderProfile { weight_kg: Some(80.0), height_cm: Some(231.0) }.validate().unwrap_err();
        assert_eq!(e.code, Some("rider.heightOutOfRange"));
        assert_eq!(e.message, "Height must be between 120 and 230 cm");
        assert_eq!(e.params.get("max"), Some(&serde_json::json!(230.0)));
    }
}
