//! Elevation gain and loss from a track's altitudes, one rule for every
//! source: an import that brings no totals of its own (GPX, TCX, a FIT
//! without them) and the FIT a trainer ride writes.

/// Altitudes are averaged over this many points around each, to quiet noise.
const SMOOTHING: usize = 5;
/// A climb or a descent counts once it has gone this far from the last level
/// counted, metres.
const THRESHOLD_M: f64 = 3.0;

/// The altitudes averaged over [`SMOOTHING`] points centred on each (fewer
/// at the ends).
fn smoothed(alts: &[f64]) -> Vec<f64> {
    if alts.len() < SMOOTHING {
        return alts.to_vec();
    }
    let half = SMOOTHING / 2;
    (0..alts.len())
        .map(|i| {
            let start = i.saturating_sub(half);
            let end = (i + half + 1).min(alts.len());
            alts[start..end].iter().sum::<f64>() / (end - start) as f64
        })
        .collect()
}

/// Gain and loss, metres, of `alts` in track order; None under two points.
///
/// The change from the last counted level accumulates, and counts once it
/// passes [`THRESHOLD_M`]. Noise smaller than that does not add up, and a
/// steady climb counts whole, however finely it is sampled. A rule that
/// dropped each step under a threshold lost every slow climb recorded once a
/// second (#411: 7 m counted of 330).
pub fn climb(alts: &[f64]) -> Option<(f64, f64)> {
    if alts.len() < 2 {
        return None;
    }
    let s = smoothed(alts);
    let (mut gain, mut loss) = (0.0, 0.0);
    let mut level = s[0];
    for &a in &s[1..] {
        let d = a - level;
        if d >= THRESHOLD_M {
            gain += d;
            level = a;
        } else if d <= -THRESHOLD_M {
            loss -= d;
            level = a;
        }
    }
    // What is left past the last level counted, at the end: a ride that ends
    // on a summit has climbed it. At most one threshold of noise, once.
    let rest = s[s.len() - 1] - level;
    if rest > 0.0 {
        gain += rest;
    } else {
        loss -= rest;
    }
    Some((gain, loss))
}

/// The rules elevation was counted by before #411. Kept only to recognise,
/// once, the values they stored, and so recompute them (`lib.rs` backfill).
pub(crate) mod legacy {
    /// The import's: the same averaging, then each step over 0.5 m counted
    /// and the rest dropped.
    pub fn import_climb(alts: &[f64]) -> Option<(f64, f64)> {
        // Two points were counted as no climb at all: the sum ran from three.
        match alts.len() {
            0 | 1 => return None,
            2 => return Some((0.0, 0.0)),
            _ => {}
        }
        let s = super::smoothed(alts);
        let (mut gain, mut loss) = (0.0, 0.0);
        for w in s.windows(2) {
            let d = w[1] - w[0];
            if d > 0.5 {
                gain += d;
            } else if d < -0.5 {
                loss -= d;
            }
        }
        Some((gain, loss))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_slow_climb_sampled_every_second_counts_whole() {
        // 330 m at 0.17 m a second: every step far under the old 0.5 m.
        let alts: Vec<f64> = (0..1942).map(|i| 110.0 + i as f64 * 0.17).collect();
        let (gain, loss) = climb(&alts).unwrap();
        assert!((gain - 330.0).abs() < 3.0, "{gain}");
        assert_eq!(loss, 0.0);
        // The old rule counted none of it.
        assert!(legacy::import_climb(&alts).unwrap().0 < 1.0);
    }

    #[test]
    fn noise_under_the_threshold_adds_nothing() {
        // ±1 m jitter on the flat, every point.
        let alts: Vec<f64> = (0..600).map(|i| 50.0 + if i % 2 == 0 { 1.0 } else { -1.0 }).collect();
        let (gain, loss) = climb(&alts).unwrap();
        // Only the end's remainder, under a metre, ever counts.
        assert!(gain + loss < 1.0, "{gain} {loss}");
    }

    #[test]
    fn a_slow_wave_under_the_threshold_adds_nothing() {
        // ±2 m over a minute, for an hour: rolling ground the threshold leaves out.
        let alts: Vec<f64> = (0..3600).map(|i| 80.0 + 2.0 * (i as f64 * std::f64::consts::TAU / 60.0).sin()).collect();
        let (gain, loss) = climb(&alts).unwrap();
        assert!(gain + loss < 2.5, "{gain} {loss}");
        // At ±4 m it counts.
        let alts: Vec<f64> = (0..3600).map(|i| 80.0 + 4.0 * (i as f64 * std::f64::consts::TAU / 60.0).sin()).collect();
        assert!(climb(&alts).unwrap().0 > 200.0);
    }

    #[test]
    fn up_then_down_counts_both() {
        let mut alts: Vec<f64> = (0..=100).map(|i| i as f64).collect();
        alts.extend((0..=100).rev().map(|i| i as f64));
        let (gain, loss) = climb(&alts).unwrap();
        // The averaging rounds the top off (~1 m) and the last step under the
        // threshold is not counted: within that of the true 100 m.
        assert!((gain - 100.0).abs() <= THRESHOLD_M + 2.0, "{gain}");
        assert!((loss - 100.0).abs() <= THRESHOLD_M + 2.0, "{loss}");
    }

    #[test]
    fn too_few_points_have_no_climb() {
        assert_eq!(climb(&[]), None);
        assert_eq!(climb(&[10.0]), None);
        assert_eq!(climb(&[10.0, 20.0]), Some((10.0, 0.0)));
        assert_eq!(climb(&[20.0, 10.0]), Some((0.0, 10.0)));
        // Under the threshold, still the end's remainder.
        assert_eq!(climb(&[10.0, 11.0]), Some((1.0, 0.0)));
        assert_eq!(climb(&[11.0, 10.0]), Some((0.0, 1.0)));
    }

    #[test]
    fn the_old_rules_are_what_they_were() {
        assert_eq!(legacy::import_climb(&[1.0]), None);
        assert_eq!(legacy::import_climb(&[1.0, 20.0]), Some((0.0, 0.0)));
        // Three points: smoothed, then steps over 0.5 m.
        assert_eq!(legacy::import_climb(&[0.0, 10.0, 20.0]), Some((20.0, 0.0)));
    }
}
