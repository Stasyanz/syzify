//! Watts to speed for a SIM ride (#363, epic #341): the rider's power moves
//! the rider and the bike along the course by
//!
//! `P·η = (m·g·(Crr·cos θ + sin θ) + ½·ρ·CdA·v²) · v`
//!
//! - `m` is the rider's weight plus the bike's; one not given (or not a
//!   weight a rider or a bike has) is an average one.
//! - `CdA` is the frontal area from height and weight (Bassett et al. 1999)
//!   times the `Cd` of riding on the hoods; without a height, an average
//!   rider's.
//! - `ρ` falls with the course's elevation, by the standard atmosphere.
//! - `Crr` is asphalt, `η` the drivetrain's loss.
//!
//! The speed is integrated tick by tick with the rider's inertia, so it
//! builds and fades instead of jumping, and a descent keeps the rider going
//! without pedalling. Each step balances energy, not force: the force of
//! pedalling, `P/v`, has no limit at a standstill, and one held down there
//! left a rider at low power standing on a steep climb (#419).
//!
//! Descents come from here, not from the trainer: the Avanti bottoms out at
//! its flywheel's drag (93 W at −3 % and 28 km/h).

/// Standard gravity, m/s².
pub const G: f64 = 9.806_65;
/// Rolling resistance on asphalt.
pub const CRR_ASPHALT: f64 = 0.004;
/// The share of the rider's power the drivetrain passes on (2.5 % lost).
pub const DRIVETRAIN_EFFICIENCY: f64 = 0.975;
/// The drag coefficient of riding on the hoods, over Bassett's frontal
/// area: an average rider (75 kg, 1.75 m) gets a CdA of 0.32 m².
pub const CD_HOODS: f64 = 0.95;
/// The CdA of a rider whose height is not known, m².
pub const DEFAULT_CDA_M2: f64 = 0.32;
/// Air density at sea level and 15 °C, kg/m³.
pub const RHO_SEA_LEVEL: f64 = 1.225;
/// A rider whose weight is not known, kg.
pub const DEFAULT_RIDER_KG: f64 = 75.0;
/// A bike whose weight is not known, kg.
pub const DEFAULT_BIKE_KG: f64 = 9.0;
/// The longest tick the model moves the rider for, s: a longer one (the
/// app was asleep) is a pause, not a ride.
pub const MAX_TICK_S: f64 = 2.0;
/// The fastest the model lets a rider go, m/s (99 km/h, the owner's call):
/// past it, a rider on a steep descent brakes.
pub const MAX_SPEED_MPS: f64 = 99.0 / 3.6;
/// The longest step the integration takes, s.
const SUBSTEP_S: f64 = 0.1;

/// What the model knows of the rider and the bike.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Body {
    /// Rider and bike, kg.
    pub mass_kg: f64,
    pub cda_m2: f64,
    pub crr: f64,
    pub efficiency: f64,
}

impl Body {
    /// A rider of `rider_kg`, `height_m` tall, on a bike of `bike_kg`, on
    /// the hoods, on asphalt. A weight not given, or outside what the
    /// profile (30–250 kg) and the Garage (3–50 kg) take, is an average one.
    pub fn new(rider_kg: Option<f64>, bike_kg: Option<f64>, height_m: Option<f64>) -> Body {
        let rider_kg = known_rider_kg(rider_kg).unwrap_or(DEFAULT_RIDER_KG);
        let bike_kg = bike_kg_or_default(bike_kg);
        Body {
            mass_kg: rider_kg + bike_kg,
            cda_m2: cda_m2(rider_kg, height_m),
            crr: CRR_ASPHALT,
            efficiency: DRIVETRAIN_EFFICIENCY,
        }
    }

    /// The force holding the rider back at `v` m/s on `grade_pct`, N
    /// (negative when the slope pushes harder than the air and the road hold).
    pub fn resistance_n(&self, v: f64, grade_pct: f64, rho: f64) -> f64 {
        let theta = (grade_pct / 100.0).atan();
        let slope = self.mass_kg * G * (self.crr * theta.cos() + theta.sin());
        slope + 0.5 * rho * self.cda_m2 * v * v
    }

    /// The rider's power that holds `v` m/s on `grade_pct`, W (negative
    /// where the slope alone is faster).
    pub fn power_w(&self, v: f64, grade_pct: f64, rho: f64) -> f64 {
        self.resistance_n(v, grade_pct, rho) * v / self.efficiency
    }

    /// The speed `watts` hold on `grade_pct` once the rider has settled,
    /// m/s, within [`MAX_SPEED_MPS`]. With no power on a descent it is the
    /// speed the rider rolls at.
    pub fn steady_speed(&self, watts: f64, grade_pct: f64, rho: f64) -> f64 {
        let watts = finite_or_zero(watts).max(0.0);
        let grade_pct = finite_or_zero(grade_pct);
        // The power needed rises with speed wherever it is positive, so the
        // speed that needs `watts` is one; halve the bracket down to it.
        let (mut lo, mut hi) = (0.0, MAX_SPEED_MPS);
        if self.power_w(hi, grade_pct, rho) <= watts {
            return hi;
        }
        for _ in 0..60 {
            let mid = (lo + hi) / 2.0;
            if self.power_w(mid, grade_pct, rho) < watts {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        (lo + hi) / 2.0
    }

    /// One tick: from `v` m/s, `watts` for `dt` seconds (at most
    /// [`MAX_TICK_S`]) on `grade_pct`. Returns the new speed and the
    /// distance covered, m. The speed never goes below 0 (no rolling back)
    /// nor above [`MAX_SPEED_MPS`].
    pub fn step(&self, v: f64, watts: f64, grade_pct: f64, rho: f64, dt: f64) -> (f64, f64) {
        let watts = finite_or_zero(watts).max(0.0);
        let grade_pct = finite_or_zero(grade_pct);
        // The fields are open: a mass that is none would divide by zero, or
        // carry NaN through the slope's force.
        let mass_kg = if self.mass_kg.is_finite() && self.mass_kg > 0.0 { self.mass_kg } else { DEFAULT_RIDER_KG + DEFAULT_BIKE_KG };
        let body = Body { mass_kg, ..*self };
        let mut v = finite_or_zero(v).clamp(0.0, MAX_SPEED_MPS);
        let mut left = finite_or_zero(dt).clamp(0.0, MAX_TICK_S);
        let mut distance = 0.0;
        while left > 0.0 {
            let h = left.min(SUBSTEP_S);
            // The energy gained, ½m(v'² − v²), is the pedals' work less the
            // road's over the step, (P − F·(v + v')/2)·h: solved for v'.
            // From a standstill any power gives v' above 0, on any climb (a
            // rider slowing down at a few watts may touch 0 for one step,
            // and moves off at the next); with none it is v − F·h/m, as by
            // the force.
            let slowed = body.resistance_n(v, grade_pct, rho) * h / mass_kg;
            let pedalled = 2.0 * watts * self.efficiency * h / mass_kg;
            let root = ((slowed - 2.0 * v).powi(2) + 4.0 * pedalled).sqrt();
            let next = ((root - slowed) / 2.0).clamp(0.0, MAX_SPEED_MPS);
            distance += (v + next) / 2.0 * h;
            v = next;
            left -= h;
        }
        (v, distance)
    }
}

/// The rider's weight if it is one the profile takes (30–250 kg).
pub fn known_rider_kg(kg: Option<f64>) -> Option<f64> {
    kg.filter(|w| (30.0..=250.0).contains(w))
}

/// The bike's weight if it is one the Garage takes (3–50 kg), else an
/// average bike's.
pub fn bike_kg_or_default(kg: Option<f64>) -> f64 {
    kg.filter(|w| (3.0..=50.0).contains(w)).unwrap_or(DEFAULT_BIKE_KG)
}

/// Bassett et al. (1999): the frontal area of a rider and bike, m², from
/// height in m and weight in kg, times [`CD_HOODS`]; [`DEFAULT_CDA_M2`]
/// without a height, or one outside what the profile takes (1.2–2.3 m —
/// centimetres passed by mistake among them).
pub fn cda_m2(rider_kg: f64, height_m: Option<f64>) -> f64 {
    match height_m {
        Some(h) if (1.2..=2.3).contains(&h) && rider_kg > 0.0 => (0.0293 * h.powf(0.725) * rider_kg.powf(0.425) + 0.0604) * CD_HOODS,
        _ => DEFAULT_CDA_M2,
    }
}

/// Air density at `elevation_m`, kg/m³, by the International Standard
/// Atmosphere's troposphere (15 °C at sea level, cooling 6.5 °C a km).
pub fn air_density(elevation_m: f64) -> f64 {
    let h = finite_or_zero(elevation_m).clamp(-500.0, 9_000.0);
    RHO_SEA_LEVEL * (1.0 - 2.255_77e-5 * h).powf(4.255_9)
}

fn finite_or_zero(x: f64) -> f64 {
    if x.is_finite() {
        x
    } else {
        0.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KMH: f64 = 3.6;

    /// An average rider: 75 kg, 1.75 m, on a 10 kg bike.
    fn average() -> Body {
        Body::new(Some(75.0), Some(10.0), Some(1.75))
    }

    #[test]
    fn an_average_rider_has_the_textbook_drag_area() {
        assert!((cda_m2(75.0, Some(1.75)) - 0.32).abs() < 0.005, "{}", cda_m2(75.0, Some(1.75)));
        // A tall, heavy rider pushes more air.
        assert!(cda_m2(100.0, Some(1.92)) - cda_m2(75.0, Some(1.75)) > 0.04);
        assert_eq!(cda_m2(75.0, None), DEFAULT_CDA_M2);
        assert_eq!(cda_m2(75.0, Some(0.0)), DEFAULT_CDA_M2);
        // Centimetres by mistake, or no number, are not a height.
        for h in [175.0, 1.19, 2.31, f64::NAN] {
            assert_eq!(cda_m2(75.0, Some(h)), DEFAULT_CDA_M2, "{h}");
        }
        assert!(cda_m2(75.0, Some(1.2)) < cda_m2(75.0, Some(2.3)));
        assert_ne!(cda_m2(75.0, Some(2.3)), DEFAULT_CDA_M2);
        let b = average();
        assert_eq!((b.mass_kg, b.crr, b.efficiency), (85.0, CRR_ASPHALT, DRIVETRAIN_EFFICIENCY));
    }

    #[test]
    fn a_weight_not_given_or_out_of_reason_is_an_average_one() {
        assert_eq!(Body::new(None, None, None).mass_kg, DEFAULT_RIDER_KG + DEFAULT_BIKE_KG);
        for w in [0.0, -5.0, f64::NAN, 900.0] {
            assert_eq!(Body::new(Some(w), Some(w), None).mass_kg, 84.0, "{w}");
        }
        assert_eq!(Body::new(Some(30.0), Some(3.0), None).mass_kg, 33.0);
        assert_eq!(Body::new(Some(250.0), Some(50.0), None).mass_kg, 300.0);
        // An average rider's drag too, not one of 0 kg.
        assert_eq!(Body::new(None, None, Some(1.75)).cda_m2, cda_m2(75.0, Some(1.75)));

        // A body built by hand with no mass still moves sanely.
        let rho = air_density(0.0);
        let hand = Body { mass_kg: 0.0, ..average() };
        let (v, d) = hand.step(0.0, 0.0, 0.0, rho, 1.0);
        assert_eq!((v, d), (0.0, 0.0));
        let (v, d) = hand.step(5.0, 200.0, 0.0, rho, 1.0);
        assert!(v.is_finite() && d.is_finite() && v < 7.0, "{v}");
        let nan = Body { mass_kg: f64::NAN, ..average() };
        assert!(nan.step(5.0, 200.0, 0.0, rho, 1.0).0.is_finite());
    }

    #[test]
    fn the_air_thins_with_elevation() {
        assert_eq!(air_density(0.0), RHO_SEA_LEVEL);
        // The standard atmosphere's table: 1.0066 at 2000 m, 0.7364 at 5000 m.
        assert!((air_density(2_000.0) - 1.0066).abs() < 0.0005, "{}", air_density(2_000.0));
        assert!((air_density(5_000.0) - 0.7364).abs() < 0.0005, "{}", air_density(5_000.0));
        assert_eq!(air_density(f64::NAN), RHO_SEA_LEVEL);
        assert_eq!(air_density(1e9), air_density(9_000.0));
    }

    /// Hand-solved values of the same equation, rounded to 0.1 km/h.
    #[test]
    fn steady_speeds_match_known_values() {
        let b = average();
        let rho = air_density(0.0);
        // 200 W on the flat: about 33.9 km/h.
        assert!((b.steady_speed(200.0, 0.0, rho) * KMH - 33.9).abs() < 0.15, "{}", b.steady_speed(200.0, 0.0, rho) * KMH);
        // 250 W up 8 %: about 12.2 km/h.
        assert!((b.steady_speed(250.0, 8.0, rho) * KMH - 12.2).abs() < 0.15, "{}", b.steady_speed(250.0, 8.0, rho) * KMH);
        // Rolling down 3 % without pedalling: about 37.9 km/h.
        assert!((b.steady_speed(0.0, -3.0, rho) * KMH - 37.9).abs() < 0.3, "{}", b.steady_speed(0.0, -3.0, rho) * KMH);
        // At 2000 m the thinner air gives the same 200 W about 36.1 km/h.
        let high = b.steady_speed(200.0, 0.0, air_density(2_000.0)) * KMH;
        assert!((high - 36.1).abs() < 0.1, "{high}");
        // 300 W up 20 %: about 6.29 km/h — steep enough that taking the
        // grade for the angle's sine would be 2 % off.
        let wall = b.steady_speed(300.0, 20.0, rho) * KMH;
        assert!((wall - 6.29).abs() < 0.03, "{wall}");
        // The answer balances the power it was asked for.
        let v = b.steady_speed(300.0, 4.0, rho);
        assert!((b.power_w(v, 4.0, rho) - 300.0).abs() < 1e-6);
        // Nothing on the flat holds nothing; a steep descent is held to the cap.
        assert!(b.steady_speed(0.0, 0.0, rho) < 1e-9);
        assert_eq!(b.steady_speed(0.0, -25.0, rho), MAX_SPEED_MPS);
        assert!(b.steady_speed(f64::NAN, f64::NAN, rho) < 1e-9);
        assert!(b.steady_speed(-100.0, 0.0, rho) < 1e-9);
    }

    /// The slope's force on 20 %, by the triangle's own sides rather than
    /// the angle: cos = 1/√1.04, sin = 0.2/√1.04.
    #[test]
    fn the_slope_pushes_by_the_angles_sine_and_cosine() {
        let b = average();
        let (cos, sin) = (1.0 / 1.04f64.sqrt(), 0.2 / 1.04f64.sqrt());
        let expected = 85.0 * G * (CRR_ASPHALT * cos + sin);
        assert!((b.resistance_n(0.0, 20.0, 1.225) - expected).abs() < 1e-9);
        // Rolling resistance alone on the flat.
        assert!((b.resistance_n(0.0, 0.0, 1.225) - 85.0 * G * CRR_ASPHALT).abs() < 1e-12);
    }

    #[test]
    fn the_rider_builds_speed_instead_of_jumping_to_it() {
        let b = average();
        let rho = air_density(0.0);
        // From 15 km/h, 400 W on the flat: a second later well short of the
        // 43 km/h they hold, and there within a minute and a half.
        let (v1, d1) = b.step(15.0 / KMH, 400.0, 0.0, rho, 1.0);
        assert!(v1 * KMH > 16.0 && v1 * KMH < 20.0, "{}", v1 * KMH);
        assert!(d1 > 15.0 / KMH && d1 < v1, "{d1}");
        let steady = b.steady_speed(400.0, 0.0, rho);
        let mut v = 15.0 / KMH;
        for _ in 0..90 {
            v = b.step(v, 400.0, 0.0, rho, 1.0).0;
        }
        assert!((v - steady).abs() < 0.05, "{} vs {}", v * KMH, steady * KMH);
        // A standstill starts: the first 0.1 s of 200 W go into the speed,
        // but for what the road takes over the metres covered.
        let (v0, d0) = b.step(0.0, 200.0, 0.0, rho, 0.1);
        let energy = 200.0 * DRIVETRAIN_EFFICIENCY * 0.1 - 85.0 * G * CRR_ASPHALT * d0;
        assert!((85.0 * v0 * v0 / 2.0 - energy).abs() < 1e-9, "{v0}");
        // Not a jump: walking pace after 0.1 s, under 8 km/h after a second.
        assert!(v0 * KMH < 2.5, "{}", v0 * KMH);
        assert!(b.step(0.0, 200.0, 0.0, rho, 1.0).0 * KMH < 8.0);
        // One substep covers the mean of its two speeds.
        assert!((d0 - v0 / 2.0 * 0.1).abs() < 1e-12);
        let (v2, d2) = b.step(6.0, 300.0, 2.0, rho, 0.1);
        assert!((d2 - (6.0 + v2) / 2.0 * 0.1).abs() < 1e-12);
    }

    /// A climb ridden slower than 1 m/s is still ridden (#419): the rider
    /// moves off at any power and settles at the speed it holds, and one who
    /// slows down onto such a climb does not stop on it.
    #[test]
    fn low_power_moves_the_rider_up_a_steep_climb() {
        let b = average();
        let rho = air_density(600.0);
        for grade in [10.0, 15.0, 20.0, 25.0] {
            for watts in [20.0, 70.0, 100.0] {
                let steady = b.steady_speed(watts, grade, rho);
                assert!(steady < 1.2, "{steady}");
                for start in [0.0, 5.0] {
                    let (first, moved) = b.step(start, watts, grade, rho, 1.0);
                    assert!(first > 0.0 && moved > 0.0, "{watts} W up {grade} % from {start}");
                    let mut v = first;
                    for _ in 0..60 {
                        v = b.step(v, watts, grade, rho, 1.0).0;
                        assert!(v > 0.0);
                    }
                    assert!((v - steady).abs() < 0.01, "{watts} W up {grade} % from {start}: {v} vs {steady}");
                }
            }
        }
    }

    #[test]
    fn a_descent_keeps_the_rider_going_and_a_climb_stops_one_without_rolling_back() {
        let b = average();
        let rho = air_density(0.0);
        // Coasting down 5 % from a standstill reaches the rolling speed.
        let mut v = 0.0;
        for _ in 0..200 {
            v = b.step(v, 0.0, -5.0, rho, 1.0).0;
        }
        assert!((v - b.steady_speed(0.0, -5.0, rho)).abs() < 0.05, "{}", v * KMH);
        // Stopping pedalling up 10 % slows to a stop, not backwards.
        let mut v = 3.0;
        let mut covered = 0.0;
        for _ in 0..30 {
            let (next, d) = b.step(v, 0.0, 10.0, rho, 1.0);
            assert!(next <= v && d >= 0.0);
            covered += d;
            v = next;
        }
        assert_eq!(v, 0.0);
        assert!(covered < 10.0, "{covered}");
        // A steep descent stops at the cap, 99 km/h.
        let mut v = 20.0;
        for _ in 0..60 {
            v = b.step(v, 0.0, -25.0, rho, 1.0).0;
        }
        assert_eq!(v, MAX_SPEED_MPS);
        assert!((MAX_SPEED_MPS * KMH - 99.0).abs() < 1e-9);
    }

    #[test]
    fn a_tick_takes_nonsense_as_nothing() {
        let b = average();
        let rho = air_density(0.0);
        assert_eq!(b.step(5.0, 200.0, 0.0, rho, 0.0), (5.0, 0.0));
        assert_eq!(b.step(5.0, 200.0, 0.0, rho, -1.0), (5.0, 0.0));
        assert_eq!(b.step(5.0, 200.0, 0.0, rho, f64::NAN), (5.0, 0.0));
        // An hour asleep moves the rider as two seconds do.
        assert_eq!(b.step(5.0, 200.0, 0.0, rho, 3_600.0), b.step(5.0, 200.0, 0.0, rho, MAX_TICK_S));
        assert!(b.step(5.0, 200.0, 0.0, rho, 3_600.0).1 < 15.0);
        assert_eq!(b.step(f64::NAN, 0.0, 0.0, rho, 1.0).0, 0.0);
        assert_eq!(b.step(-3.0, 0.0, 0.0, rho, 1.0).0, 0.0);
        // Negative or missing power coasts, like none.
        assert_eq!(b.step(5.0, -200.0, 0.0, rho, 1.0), b.step(5.0, 0.0, 0.0, rho, 1.0));
        assert_eq!(b.step(5.0, f64::NAN, f64::NAN, rho, 1.0), b.step(5.0, 0.0, 0.0, rho, 1.0));
        // A tick longer than a substep is the same as its substeps.
        let (v, d) = b.step(5.0, 250.0, 3.0, rho, 0.25);
        let (a, da) = b.step(5.0, 250.0, 3.0, rho, 0.1);
        let (c, dc) = b.step(a, 250.0, 3.0, rho, 0.1);
        let (e, de) = b.step(c, 250.0, 3.0, rho, 0.05);
        assert!((v - e).abs() < 1e-12 && (d - (da + dc + de)).abs() < 1e-12);
    }
}
