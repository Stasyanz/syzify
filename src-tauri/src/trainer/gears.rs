//! Virtual gears (#384): a trainer with one cog (the Avanti's COG edition,
//! Zwift Cog) rides a course in any of [`GEARS`] gears.
//!
//! - **A gear is a ratio**: wheel turns a crank turn. At the rider's cadence
//!   it gives the road speed, and the course's grade at that speed the
//!   power the road asks.
//! - **The trainer is sent the equivalent grade**: the grade that makes it,
//!   at its own flywheel's speed, resist with that power, by the road model
//!   it was sent (the weight, Crr and Cw). A trainer whose flywheel turns
//!   faster than the gear's road speed is sent an easier grade, and slower
//!   a harder one.
//! - **Only while pedalling.** The rider's speed stays the physics model's
//!   (#363), so a rider who stops pedalling rolls on. A second of no
//!   cadence is held (the pedals' pages drop, some as 0 rpm);
//!   [`FREEWHEEL_AFTER_S`] of it in a row is freewheeling.
//! - **The first gear is the cog's own.** The ride measures the cog's ratio
//!   from the trainer's speed over the cadence in the first seconds of
//!   pedalling, and starts in the gear nearest it: turning the gears on
//!   changes nothing until the rider shifts. The Avanti's cog is about 2.7.
//!
//! Measured on the Avanti (2026-12-11, `docs/trainers/elite-avanti.md`): the
//! power held within 2–4 % of the gear's, a shift felt in 2–6 s. Below its
//! flywheel's drag (85–95 W at 25–27 km/h) no grade makes it lighter, so
//! the easy gears ease climbs, not flats.

use super::physics::G;

/// As many gears as Zwift's, over its range.
pub const GEARS: u8 = 24;
/// The lowest gear's ratio, wheel turns a crank turn.
pub const LOWEST_RATIO: f64 = 0.75;
/// The highest gear's ratio.
pub const HIGHEST_RATIO: f64 = 5.49;
/// A 700×25c wheel's roll, m: what the trainer's own speed takes too.
pub const WHEEL_M: f64 = 2.105;
/// Seconds of no cadence in a row that are freewheeling, not a dropped page.
pub const FREEWHEEL_AFTER_S: u32 = 2;
/// The steepest grade a gear sends either way, %, as a course's.
pub const MAX_GRADE_PCT: f64 = 25.0;
/// A cadence below this is not pedalling, rpm.
const MIN_RPM: u8 = 20;
/// The seconds of steady pedalling the cog's ratio is measured over.
const MEASURE_S: usize = 5;
/// A second counts for the measure from this cadence…
const MEASURE_MIN_RPM: u8 = 50;
/// …and this flywheel speed, m/s.
const MEASURE_MIN_MPS: f64 = 3.0;
/// Below this the trainer's speed says nothing of its resistance, m/s.
const MIN_FLYWHEEL_MPS: f64 = 1.0;

/// The ratio of `gear` (1-based; outside the table, its nearest end),
/// spread evenly on a log scale.
pub fn ratio(gear: u8) -> f64 {
    let g = gear.clamp(1, GEARS) - 1;
    LOWEST_RATIO * (HIGHEST_RATIO / LOWEST_RATIO).powf(f64::from(g) / f64::from(GEARS - 1))
}

/// The gear whose ratio is nearest `r` (on the log scale).
pub fn nearest_gear(r: f64) -> u8 {
    if !(r.is_finite() && r > 0.0) {
        return GEARS / 2;
    }
    (1..=GEARS).min_by(|&a, &b| (ratio(a) / r).ln().abs().total_cmp(&(ratio(b) / r).ln().abs())).unwrap_or(GEARS / 2)
}

/// The road speed of `rpm` in a gear of `ratio`, m/s.
pub fn road_speed_mps(rpm: f64, ratio: f64) -> f64 {
    rpm / 60.0 * ratio * WHEEL_M
}

/// The road a trainer was sent: what its resistance is computed from.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TrainerRoad {
    /// Rider and bike, kg.
    pub mass_kg: f64,
    pub crr: f64,
    /// Wind resistance, kg/m (ρ·CdA; the air holds back with ½·Cw·v²).
    pub cw: f64,
}

/// The grade that makes a trainer turning at `flywheel_mps` resist with
/// `watts`, %: it solves `m·g·(Crr·cos θ + sin θ) + ½·Cw·v² = P/v` for θ.
/// None below 1 m/s, where the flywheel says nothing. Held within
/// ±[`MAX_GRADE_PCT`]: the angle is held, not its tangent, which past −90°
/// turns positive.
pub fn equivalent_grade_pct(watts: f64, flywheel_mps: f64, road: TrainerRoad) -> Option<f64> {
    let v = flywheel_mps;
    if !(v.is_finite() && v >= MIN_FLYWHEEL_MPS && watts.is_finite() && road.mass_kg > 0.0) {
        return None;
    }
    let k = (watts / v - 0.5 * road.cw * v * v) / (road.mass_kg * G);
    // Crr·cos θ + sin θ = √(1 + Crr²)·sin(θ + atan Crr).
    let r = (1.0 + road.crr * road.crr).sqrt();
    let steepest = (MAX_GRADE_PCT / 100.0).atan();
    let theta = ((k / r).clamp(-1.0, 1.0).asin() - road.crr.atan()).clamp(-steepest, steepest);
    Some(theta.tan() * 100.0)
}

/// A ride's gears: the one it is in, and the cadence it is ridden at.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Gears {
    /// None while the cog's ratio is being measured.
    gear: Option<u8>,
    /// The cog's ratio in the seconds measured so far.
    measured: Vec<f64>,
    /// The last pedalling cadence, and the seconds of none since.
    cadence: Option<u8>,
    still_s: u32,
}

impl Gears {
    /// The gear, once known.
    pub fn gear(&self) -> Option<u8> {
        self.gear
    }

    /// The cadence the rider pedals at: the last second's, held through a
    /// second without; None when freewheeling.
    pub fn pedalling_rpm(&self) -> Option<u8> {
        self.cadence.filter(|_| self.still_s < FREEWHEEL_AFTER_S)
    }

    /// One recorded second: its cadence, and the trainer's speed then.
    pub fn second(&mut self, cadence: Option<u8>, flywheel_mps: Option<f64>) {
        match cadence.filter(|&c| c >= MIN_RPM) {
            Some(c) => (self.cadence, self.still_s) = (Some(c), 0),
            None => self.still_s = self.still_s.saturating_add(1),
        }
        if self.gear.is_some() {
            return;
        }
        if let (Some(c), Some(v)) = (cadence.filter(|&c| c >= MEASURE_MIN_RPM), flywheel_mps.filter(|&v| v >= MEASURE_MIN_MPS)) {
            self.measured.push(v / road_speed_mps(f64::from(c), 1.0));
            if self.measured.len() >= MEASURE_S {
                self.gear = Some(nearest_gear(self.cog_ratio()));
            }
        }
    }

    /// `by` gears harder (negative: easier), within the table. Before the
    /// cog is measured, from the gear nearest what was measured so far, or
    /// the table's middle.
    pub fn shift(&mut self, by: i8) {
        let from = self.gear.unwrap_or_else(|| nearest_gear(self.cog_ratio()));
        self.gear = Some((i16::from(from) + i16::from(by)).clamp(1, i16::from(GEARS)) as u8);
    }

    /// The median of the ratios measured; NaN with none.
    fn cog_ratio(&self) -> f64 {
        let mut r = self.measured.clone();
        r.sort_by(f64::total_cmp);
        r.get(r.len() / 2).copied().unwrap_or(f64::NAN)
    }

    /// The grade the trainer is sent in this gear, %, where the road
    /// asks `power_at(road speed)`; None while the gear is not known, the
    /// rider freewheels or the flywheel says nothing.
    pub fn grade_pct(&self, flywheel_mps: Option<f64>, road: TrainerRoad, power_at: impl Fn(f64) -> f64) -> Option<f64> {
        let (gear, rpm, v) = (self.gear?, self.pedalling_rpm()?, flywheel_mps?);
        equivalent_grade_pct(power_at(road_speed_mps(f64::from(rpm), ratio(gear))), v, road)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const AVANTI: TrainerRoad = TrainerRoad { mass_kg: 85.0, crr: 0.004, cw: 0.4 };

    /// The trainer's resistance at `v` on `grade`, as the model it was sent.
    fn trainer_watts(v: f64, grade: f64, road: TrainerRoad) -> f64 {
        let th = (grade / 100.0).atan();
        (road.mass_kg * G * (road.crr * th.cos() + th.sin()) + 0.5 * road.cw * v * v) * v
    }

    #[test]
    fn the_table_spans_zwift_s_range_evenly() {
        assert!((ratio(1) - LOWEST_RATIO).abs() < 1e-9 && (ratio(GEARS) - HIGHEST_RATIO).abs() < 1e-9);
        assert!((1..GEARS).all(|g| ratio(g + 1) > ratio(g)));
        let steps: Vec<f64> = (1..GEARS).map(|g| ratio(g + 1) / ratio(g)).collect();
        assert!(steps.iter().all(|s| (s - steps[0]).abs() < 1e-9), "{steps:?}");
        // Outside the table, its ends.
        assert_eq!((ratio(0), ratio(GEARS + 5)), (ratio(1), ratio(GEARS)));
    }

    #[test]
    fn the_nearest_gear_is_on_the_log_scale() {
        assert_eq!(nearest_gear(ratio(7)), 7);
        assert_eq!(nearest_gear(ratio(7) * 1.02), 7);
        assert_eq!(nearest_gear(0.1), 1);
        assert_eq!(nearest_gear(50.0), GEARS);
        // The Avanti's cog, 0.340 km/h a rpm: about 2.7, gear 16.
        let cog = 0.340 / 3.6 / road_speed_mps(1.0, 1.0);
        assert!((cog - 2.69).abs() < 0.01, "{cog}");
        assert_eq!(nearest_gear(cog), 16);
        for r in [0.0, -1.0, f64::NAN] {
            assert_eq!(nearest_gear(r), GEARS / 2, "{r}");
        }
    }

    #[test]
    fn the_equivalent_grade_makes_the_trainer_resist_with_the_road_s_power() {
        // 90 rpm in 2.0: 2.105 m × 2 × 1.5 /s.
        assert!((road_speed_mps(90.0, 2.0) - 6.315).abs() < 1e-9);
        for (watts, v) in [(250.0, 7.0), (150.0, 8.0), (400.0, 4.0), (60.0, 9.0)] {
            let g = equivalent_grade_pct(watts, v, AVANTI).unwrap();
            assert!((trainer_watts(v, g, AVANTI) - watts).abs() < 1e-6, "{watts} W at {v} m/s: {g} %");
        }
        // The road's own speed gives the road's own grade back.
        let w = trainer_watts(7.0, 5.0, AVANTI);
        assert!((equivalent_grade_pct(w, 7.0, AVANTI).unwrap() - 5.0).abs() < 1e-9);
    }

    #[test]
    fn the_equivalent_grade_is_held_and_needs_a_turning_flywheel() {
        let steepest = MAX_GRADE_PCT;
        assert!((equivalent_grade_pct(5_000.0, 5.0, AVANTI).unwrap() - steepest).abs() < 1e-9);
        // Past −90° the tangent of an unheld angle would come out positive.
        assert!((equivalent_grade_pct(-50_000.0, 5.0, AVANTI).unwrap() + steepest).abs() < 1e-9);
        // Coasting at 40 km/h: the air alone, a grade a little down cancels it.
        let g = equivalent_grade_pct(0.0, 40.0 / 3.6, AVANTI).unwrap();
        assert!(g < -1.0 && trainer_watts(40.0 / 3.6, g, AVANTI).abs() < 1e-6, "{g}");
        for v in [0.0, 0.99, f64::NAN] {
            assert_eq!(equivalent_grade_pct(200.0, v, AVANTI), None, "{v}");
        }
        assert_eq!(equivalent_grade_pct(f64::NAN, 5.0, AVANTI), None);
        assert_eq!(equivalent_grade_pct(200.0, 5.0, TrainerRoad { mass_kg: 0.0, ..AVANTI }), None);
    }

    /// Five seconds at 85 rpm with the Avanti's flywheel speed.
    fn measured() -> Gears {
        let mut g = Gears::default();
        for _ in 0..5 {
            g.second(Some(85), Some(85.0 * 0.340 / 3.6));
        }
        g
    }

    #[test]
    fn the_first_gear_is_the_cog_s_own() {
        let mut g = Gears::default();
        for _ in 0..4 {
            g.second(Some(85), Some(85.0 * 0.340 / 3.6));
        }
        assert_eq!(g.gear(), None, "four seconds are not the measure");
        g.second(Some(85), Some(85.0 * 0.340 / 3.6));
        assert_eq!(g.gear(), Some(16));
        assert_eq!(measured(), g);
        // Slow pedalling, a still flywheel or no speed do not count.
        let mut slow = Gears::default();
        for (rpm, v) in [(Some(40), Some(8.0)), (Some(85), Some(2.0)), (Some(85), None), (None, Some(8.0))] {
            for _ in 0..5 {
                slow.second(rpm, v);
            }
        }
        assert_eq!(slow.gear(), None);
        // The measure's median: a stray second does not move it.
        let mut stray = Gears::default();
        for v in [8.0, 8.0, 30.0, 8.0, 8.0] {
            stray.second(Some(85), Some(v));
        }
        assert_eq!(stray.gear(), Some(nearest_gear(8.0 / road_speed_mps(85.0, 1.0))));
    }

    #[test]
    fn shifting_moves_within_the_table() {
        let mut g = measured();
        g.shift(1);
        assert_eq!(g.gear(), Some(17));
        g.shift(-3);
        assert_eq!(g.gear(), Some(14));
        g.shift(i8::MAX);
        assert_eq!(g.gear(), Some(GEARS));
        g.shift(i8::MIN);
        assert_eq!(g.gear(), Some(1));
        // A measured gear is not measured again.
        g.second(Some(85), Some(8.0));
        assert_eq!(g.gear(), Some(1));
        // Before the measure: from the table's middle, or what was measured.
        let mut early = Gears::default();
        early.shift(-1);
        assert_eq!(early.gear(), Some(GEARS / 2 - 1));
        let mut part = Gears::default();
        part.second(Some(85), Some(85.0 * 0.340 / 3.6));
        part.shift(1);
        assert_eq!(part.gear(), Some(17));
    }

    #[test]
    fn a_dropped_second_is_held_two_are_freewheeling() {
        let mut g = measured();
        assert_eq!(g.pedalling_rpm(), Some(85));
        g.second(Some(0), None);
        assert_eq!(g.pedalling_rpm(), Some(85), "one 0 rpm second is a dropped page");
        g.second(None, None);
        assert_eq!(g.pedalling_rpm(), None, "two are freewheeling");
        g.second(Some(10), None);
        assert_eq!(g.pedalling_rpm(), None, "10 rpm is not pedalling");
        g.second(Some(70), None);
        assert_eq!(g.pedalling_rpm(), Some(70));
        assert_eq!(Gears::default().pedalling_rpm(), None);
    }

    #[test]
    fn the_gear_s_grade_is_the_road_s_power_at_the_flywheel() {
        let mut g = measured();
        let flat = |v: f64| trainer_watts(v, 0.0, AVANTI);
        // In the cog's own gear the road and the flywheel nearly agree.
        let own = g.grade_pct(Some(85.0 * 0.340 / 3.6), AVANTI, flat).unwrap();
        assert!(own.abs() < 0.3, "{own}");
        // Harder gears, harder grades; easier, easier.
        g.shift(4);
        let hard = g.grade_pct(Some(85.0 * 0.340 / 3.6), AVANTI, flat).unwrap();
        g.shift(-8);
        let easy = g.grade_pct(Some(85.0 * 0.340 / 3.6), AVANTI, flat).unwrap();
        assert!(hard > own + 1.0 && easy < own - 1.0, "{easy} {own} {hard}");
        // Exactly: the trainer resists with the road's power at the gear's speed.
        let road_v = road_speed_mps(85.0, ratio(12));
        assert!((trainer_watts(85.0 * 0.340 / 3.6, easy, AVANTI) - flat(road_v)).abs() < 1e-6);
        // None freewheeling, measuring, or with a still flywheel.
        assert_eq!(g.grade_pct(None, AVANTI, flat), None);
        assert_eq!(g.grade_pct(Some(0.5), AVANTI, flat), None);
        assert_eq!(Gears::default().grade_pct(Some(8.0), AVANTI, flat), None);
        g.second(None, None);
        g.second(None, None);
        assert_eq!(g.grade_pct(Some(8.0), AVANTI, flat), None);
    }
}
