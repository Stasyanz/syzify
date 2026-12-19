//! The course a SIM ride follows (#364, epic #341): a vault activity's track
//! or a planned GPX route, prepared so the trainer gets a grade it can feel
//! and the screen a position it can draw.
//!
//! - The track is resampled to a point every [`STEP_M`] along its distance,
//!   so a ride recorded every second and a route drawn with a point every few
//!   hundred metres come out alike.
//! - GPS altitude jitters by metres between fixes a few metres apart, which
//!   read as grade would be spikes of tens of percent. The grade is the slope
//!   of the straight line that fits the elevation best over [`GRADE_WINDOW_M`]
//!   around the point, held within ±[`MAX_GRADE_PCT`]. A line keeps a steady
//!   climb's grade to its first and last metre; near the ends the window is
//!   moved inside the course rather than cut, so it fits as many points there
//!   and the noise stays as low. The elevation shown is averaged over
//!   [`SMOOTH_M`].
//! - A route without elevation is a flat course.
//! - A ride through a virtual world (Watopia) is a course like any other, but
//!   its points are no places: [`Course::simulated`] says so to the screen
//!   and to the ride saved along it (#417).
//! - [`Course::reversed`] is the course ridden from its end to its beginning
//!   (#491).
//! - [`Course::window`] moves the start and the finish for one ride; the
//!   window is cut from the prepared course, so a climb reads the same
//!   whichever side of it the rider starts. The source is never changed.

use crate::error::CommandError;
use crate::models::activity::{on_real_ground, SportType};
use crate::models::trackpoint::TrackGeometry;

/// The distance between two points of a prepared course, in metres.
pub const STEP_M: f64 = 10.0;
/// The width of the window elevation is averaged over, in metres.
pub const SMOOTH_M: f64 = 100.0;
/// The width of the window a grade is fitted over, in metres.
pub const GRADE_WINDOW_M: f64 = 150.0;
/// The steepest grade a course keeps, up or down, in percent.
pub const MAX_GRADE_PCT: f64 = 25.0;
/// The shortest course, and the shortest window of one, in metres.
pub const MIN_COURSE_M: f64 = 100.0;
/// The longest course, in metres.
pub const MAX_COURSE_M: f64 = 1_000_000.0;

/// A fix of the source: a position and, if the source has it, an elevation.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Fix {
    pub lat: f64,
    pub lon: f64,
    pub elevation_m: Option<f64>,
}

/// Where the rider is on a course.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CoursePoint {
    /// From the course's start, clamped to the course.
    pub distance_m: f64,
    pub lat: f64,
    pub lon: f64,
    pub elevation_m: f64,
    /// The grade at the look-ahead point, in percent.
    pub grade_pct: f64,
    pub distance_left_m: f64,
}

/// A prepared course: one point every [`STEP_M`] (the last one closer), with
/// its smoothed elevation and grade.
#[derive(Debug, Clone, PartialEq)]
pub struct Course {
    distance_m: Vec<f64>,
    lat: Vec<f64>,
    lon: Vec<f64>,
    elevation_m: Vec<f64>,
    grade_pct: Vec<f64>,
    /// False when the source had no elevation at all: a flat course.
    has_elevation: bool,
    /// Where this course starts on the one it was cut from (0 for a whole one).
    start_on_source_m: f64,
    /// Its points are a virtual world's, not places on the ground.
    simulated: bool,
}

impl Course {
    /// Prepares the course along `fixes`, in order.
    pub fn from_fixes(fixes: &[Fix]) -> Result<Course, CommandError> {
        // Distance along the fixes; a fix that does not move the rider adds
        // nothing to interpolate between and is dropped.
        let mut along: Vec<(f64, Fix)> = Vec::with_capacity(fixes.len());
        for f in fixes {
            if !(f.lat.is_finite() && f.lon.is_finite()) {
                continue;
            }
            match along.last() {
                None => along.push((0.0, *f)),
                Some((d, last)) => {
                    let step = crate::db::trackpoints::haversine_m(last.lat, last.lon, f.lat, f.lon);
                    if step > 0.0 {
                        along.push((d + step, *f));
                    }
                }
            }
        }
        if along.len() < 2 {
            return Err(no_track());
        }
        let total = along[along.len() - 1].0;
        if total < MIN_COURSE_M {
            return Err(too_short());
        }
        // A broken file that jumps across the world would be a grid of
        // gigabytes.
        if total > MAX_COURSE_M {
            return Err(CommandError::coded("course.tooLong", format!("A course can be at most {} km long", MAX_COURSE_M / 1000.0))
                .param("max", MAX_COURSE_M / 1000.0));
        }

        let raw_elevation = filled_elevation(&along);
        let has_elevation = raw_elevation.is_some();

        // Resample every STEP_M, the end included.
        let mut distance_m = Vec::new();
        let mut d = 0.0;
        while d < total {
            distance_m.push(d);
            d += STEP_M;
        }
        distance_m.push(total);
        let (mut lat, mut lon, mut elevation_m) = (Vec::new(), Vec::new(), Vec::new());
        let mut i = 0;
        for &d in &distance_m {
            while i + 2 < along.len() && along[i + 1].0 < d {
                i += 1;
            }
            let (d0, a) = along[i];
            let (d1, b) = along[i + 1];
            let k = ((d - d0) / (d1 - d0)).clamp(0.0, 1.0);
            lat.push(a.lat + (b.lat - a.lat) * k);
            lon.push(a.lon + (b.lon - a.lon) * k);
            elevation_m.push(match &raw_elevation {
                Some(e) => e[i] + (e[i + 1] - e[i]) * k,
                None => 0.0,
            });
        }

        let grade_pct = if has_elevation { grades(&distance_m, &elevation_m) } else { vec![0.0; distance_m.len()] };
        let elevation_m = smoothed(&distance_m, &elevation_m, SMOOTH_M / 2.0);
        Ok(Course { distance_m, lat, lon, elevation_m, grade_pct, has_elevation, start_on_source_m: 0.0, simulated: false })
    }

    /// This course with its points on the ground or not.
    fn on_ground(self, on_ground: bool) -> Course {
        Course { simulated: !on_ground, ..self }
    }

    /// Whether its points are a virtual world's: no map under them.
    pub fn simulated(&self) -> bool {
        self.simulated
    }

    /// The course along an activity's track, `device` being what recorded it:
    /// with the sport it tells a virtual world from the ground. A simulated course that jumps
    /// (a route starting over, #261) is refused: riding across the jump
    /// would be a cliff.
    pub fn from_activity(sport: &str, device: Option<&str>, geo: &TrackGeometry) -> Result<Course, CommandError> {
        if crate::models::activity::has_simulated_course(sport)
            && !crate::import::gps_clean::teleported_fixes(&geo.t, &geo.lat, &geo.lon).is_empty()
        {
            return Err(CommandError::coded("course.jumps", "This ride jumps along its track, so it cannot be a course"));
        }
        let fixes: Vec<Fix> = (0..geo.lat.len())
            .filter_map(|i| match (geo.lat[i], geo.lon[i]) {
                (Some(lat), Some(lon)) => Some(Fix { lat, lon, elevation_m: geo.altitude_m.get(i).copied().flatten() }),
                _ => None,
            })
            .collect();
        Ok(Course::from_fixes(&fixes)?.on_ground(on_real_ground(sport, device)))
    }

    /// The course along a GPX file's tracks or, when it has none, its routes
    /// (a planned route is often a `<rte>`). A ride exported from a virtual
    /// world is told by its type, as the import tells it.
    pub fn from_gpx(bytes: &[u8]) -> Result<Course, CommandError> {
        let raw = std::str::from_utf8(bytes).map_err(|e| format!("GPX is not valid UTF-8: {e}"))?;
        let cleaned = crate::parser::gpx::strip_track_level_time(raw);
        let gpx = gpx::read(cleaned.as_bytes()).map_err(|e| format!("Failed to parse GPX: {e}"))?;
        let fix = |p: &gpx::Waypoint| Fix { lat: p.point().y(), lon: p.point().x(), elevation_m: p.elevation };
        let mut fixes: Vec<Fix> =
            gpx.tracks.iter().flat_map(|t| &t.segments).flat_map(|s| &s.points).map(fix).collect();
        if fixes.is_empty() {
            fixes = gpx.routes.iter().flat_map(|r| &r.points).map(fix).collect();
        }
        let sport = crate::parser::gpx::sport_of(&gpx, &cleaned).map_or("", |s| SportType::from_str(&s).as_str());
        Ok(Course::from_fixes(&fixes)?.on_ground(on_real_ground(sport, gpx.creator.as_deref())))
    }

    /// This course ridden the other way (#491): from its end to its beginning,
    /// what was a climb a descent. The same road: a point of the ground has
    /// the height it had, and the grade it had the other way up.
    pub fn reversed(mut self) -> Course {
        let total = self.total_m();
        self.distance_m = self.distance_m.iter().rev().map(|d| total - d).collect();
        self.lat.reverse();
        self.lon.reverse();
        self.elevation_m.reverse();
        self.grade_pct = self.grade_pct.iter().rev().map(|g| -g).collect();
        self
    }

    /// This course from `start_m` to `finish_m`, as a course of its own that
    /// starts at 0. The window keeps the prepared elevation and grade, so a
    /// point reads the same in both.
    pub fn window(&self, start_m: f64, finish_m: f64) -> Result<Course, CommandError> {
        let total = self.total_m();
        let fits = start_m.is_finite() && finish_m.is_finite() && start_m >= 0.0 && finish_m <= total;
        if !fits || finish_m - start_m < MIN_COURSE_M {
            return Err(CommandError::coded(
                "course.window",
                format!("The finish must be at least {MIN_COURSE_M} m after the start, both on the course"),
            )
            .param("min", MIN_COURSE_M));
        }
        let mut out = Course {
            distance_m: Vec::new(),
            lat: Vec::new(),
            lon: Vec::new(),
            elevation_m: Vec::new(),
            grade_pct: Vec::new(),
            has_elevation: self.has_elevation,
            start_on_source_m: self.start_on_source_m + start_m,
            simulated: self.simulated,
        };
        let mut push = |course: &Course, d: f64| {
            let (i, k) = course.locate(d);
            out.distance_m.push(d - start_m);
            out.lat.push(lerp(course.lat[i], course.lat[i + 1], k));
            out.lon.push(lerp(course.lon[i], course.lon[i + 1], k));
            out.elevation_m.push(lerp(course.elevation_m[i], course.elevation_m[i + 1], k));
            out.grade_pct.push(lerp(course.grade_pct[i], course.grade_pct[i + 1], k));
        };
        // The window's own distances are `d - start_m`; a grid point whose one
        // rounds to the previous or to the finish's would make a segment of
        // no length, so it is left out.
        let span = finish_m - start_m;
        let mut at = vec![start_m];
        for &d in &self.distance_m {
            let (rebased, last) = (d - start_m, at[at.len() - 1] - start_m);
            if d > start_m && rebased > last && rebased < span {
                at.push(d);
            }
        }
        at.push(finish_m);
        for d in at {
            push(self, d);
        }
        Ok(out)
    }

    /// The rider `distance_m` into the course, with the grade `ahead_m`
    /// further on (where the trainer will be by the time it has changed).
    pub fn at(&self, distance_m: f64, ahead_m: f64) -> CoursePoint {
        let total = self.total_m();
        let d = if distance_m.is_finite() { distance_m.clamp(0.0, total) } else { 0.0 };
        let (i, k) = self.locate(d);
        let ahead = if ahead_m.is_finite() { (d + ahead_m.max(0.0)).min(total) } else { d };
        let (j, m) = self.locate(ahead);
        CoursePoint {
            distance_m: d,
            lat: lerp(self.lat[i], self.lat[i + 1], k),
            lon: lerp(self.lon[i], self.lon[i + 1], k),
            elevation_m: lerp(self.elevation_m[i], self.elevation_m[i + 1], k),
            grade_pct: lerp(self.grade_pct[j], self.grade_pct[j + 1], m),
            distance_left_m: total - d,
        }
    }

    /// The course's own points, simplified for drawing (#408): a point is
    /// kept where leaving it out would move the line more than `tolerance_m`,
    /// in three dimensions (a hump on a straight road stays). Bends keep every
    /// point they need, straights shrink to their ends; the ends always stay.
    /// Ramer–Douglas–Peucker, by a stack, not recursion: a long course has
    /// tens of thousands of points.
    pub fn track(&self, tolerance_m: f64) -> Vec<crate::models::training::CourseSample> {
        const M_PER_DEG: f64 = 111_320.0;
        let n = self.lat.len();
        let kx = self.lat[0].to_radians().cos() * M_PER_DEG;
        let at = |i: usize| -> [f64; 3] {
            [(self.lon[i] - self.lon[0]) * kx, (self.lat[i] - self.lat[0]) * M_PER_DEG, self.elevation_m[i]]
        };
        let mut keep = vec![false; n];
        keep[0] = true;
        keep[n - 1] = true;
        let mut stack = vec![(0, n - 1)];
        while let Some((a, b)) = stack.pop() {
            if b <= a + 1 {
                continue;
            }
            let (pa, pb) = (at(a), at(b));
            let ab = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
            let len2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
            let (mut far, mut far_i) = (0.0, a);
            for i in a + 1..b {
                let p = at(i);
                let ap = [p[0] - pa[0], p[1] - pa[1], p[2] - pa[2]];
                let t = if len2 > 0.0 { ((ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / len2).clamp(0.0, 1.0) } else { 0.0 };
                let d = [ap[0] - ab[0] * t, ap[1] - ab[1] * t, ap[2] - ab[2] * t];
                let off = (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt();
                if off > far {
                    (far, far_i) = (off, i);
                }
            }
            if far > tolerance_m {
                keep[far_i] = true;
                stack.push((a, far_i));
                stack.push((far_i, b));
            }
        }
        (0..n)
            .filter(|&i| keep[i])
            .map(|i| crate::models::training::CourseSample {
                distance_m: self.distance_m[i],
                lat: self.lat[i],
                lon: self.lon[i],
                elevation_m: self.elevation_m[i],
                grade_pct: self.grade_pct[i],
            })
            .collect()
    }

    /// The heights and grades of every point of the course, for drawing.
    pub fn profile(&self) -> crate::models::training::RoadProfile {
        let column = |values: &[f64]| values.iter().map(|&v| v as f32).collect();
        crate::models::training::RoadProfile {
            distance_m: column(&self.distance_m),
            elevation_m: column(&self.elevation_m),
            grade_pct: column(&self.grade_pct),
        }
    }

    /// At most `max` points (2 at least) evenly along the course, its ends
    /// included: enough for a map line and an elevation profile without
    /// handing the screen every 10 m.
    pub fn sample(&self, max: usize) -> Vec<CoursePoint> {
        let n = max.max(2).min(self.distance_m.len());
        let total = self.total_m();
        (0..n).map(|i| self.at(total * i as f64 / (n - 1) as f64, 0.0)).collect()
    }

    pub fn total_m(&self) -> f64 {
        self.distance_m[self.distance_m.len() - 1]
    }

    pub fn has_elevation(&self) -> bool {
        self.has_elevation
    }

    /// Where this course starts on the one it was cut from.
    pub fn start_on_source_m(&self) -> f64 {
        self.start_on_source_m
    }

    /// The segment `d` falls in and how far along it, for `d` on the course.
    fn locate(&self, d: f64) -> (usize, f64) {
        let last = self.distance_m.len() - 2;
        let i = self.distance_m.partition_point(|&x| x <= d).saturating_sub(1).min(last);
        let (d0, d1) = (self.distance_m[i], self.distance_m[i + 1]);
        if d1 <= d0 {
            return (i, 0.0);
        }
        (i, ((d - d0) / (d1 - d0)).clamp(0.0, 1.0))
    }
}

fn no_track() -> CommandError {
    CommandError::coded("course.noTrack", "This has no track to ride")
}

fn too_short() -> CommandError {
    CommandError::coded("course.tooShort", format!("A course must be at least {MIN_COURSE_M} m long"))
        .param("min", MIN_COURSE_M)
}

fn lerp(a: f64, b: f64, k: f64) -> f64 {
    a + (b - a) * k
}

/// Every fix's elevation, a missing one interpolated along the distance from
/// its neighbours (the ends take the nearest); `None` when no fix has one.
fn filled_elevation(along: &[(f64, Fix)]) -> Option<Vec<f64>> {
    let known: Vec<(f64, f64)> =
        along.iter().filter_map(|(d, f)| f.elevation_m.filter(|e| e.is_finite()).map(|e| (*d, e))).collect();
    let (first, last) = (known.first()?, known.last()?);
    let mut j = 0;
    Some(
        along
            .iter()
            .map(|(d, _)| {
                if *d <= first.0 {
                    return first.1;
                }
                if *d >= last.0 {
                    return last.1;
                }
                while known[j + 1].0 < *d {
                    j += 1;
                }
                let ((d0, e0), (d1, e1)) = (known[j], known[j + 1]);
                lerp(e0, e1, (d - d0) / (d1 - d0))
            })
            .collect(),
    )
}

/// `values` averaged over the points within `half_m` on either side.
fn smoothed(distance_m: &[f64], values: &[f64], half_m: f64) -> Vec<f64> {
    let (mut lo, mut hi, mut sum) = (0, 0, 0.0);
    distance_m
        .iter()
        .map(|&d| {
            while hi < distance_m.len() && distance_m[hi] <= d + half_m {
                sum += values[hi];
                hi += 1;
            }
            while distance_m[lo] < d - half_m {
                sum -= values[lo];
                lo += 1;
            }
            sum / (hi - lo) as f64
        })
        .collect()
}

/// The grade at every point: the slope of the least-squares line through
/// the elevations within [`GRADE_WINDOW_M`] centred on it, held within
/// ±[`MAX_GRADE_PCT`]. Near the ends the window is moved inside the course,
/// not cut, so as many points damp the noise there (the whole course when it
/// is shorter).
fn grades(distance_m: &[f64], elevation_m: &[f64]) -> Vec<f64> {
    let total = distance_m[distance_m.len() - 1];
    let width = GRADE_WINDOW_M.min(total);
    distance_m
        .iter()
        .map(|&d| {
            let lo = (d - width / 2.0).clamp(0.0, total - width);
            let a = distance_m.partition_point(|&x| x < lo);
            let b = distance_m.partition_point(|&x| x <= lo + width);
            let (xs, ys) = (&distance_m[a..b], &elevation_m[a..b]);
            let n = xs.len() as f64;
            let (mx, my) = (xs.iter().sum::<f64>() / n, ys.iter().sum::<f64>() / n);
            let sxx: f64 = xs.iter().map(|x| (x - mx).powi(2)).sum();
            let sxy: f64 = xs.iter().zip(ys).map(|(x, y)| (x - mx) * (y - my)).sum();
            (sxy / sxx * 100.0).clamp(-MAX_GRADE_PCT, MAX_GRADE_PCT)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Metres of latitude per degree on the sphere `haversine_m` uses.
    const M_PER_DEG: f64 = 6_371_000.0 * std::f64::consts::PI / 180.0;

    /// The drawn track (#408): a straight shrinks to its ends, a bend keeps
    /// its corner, a hump on a straight keeps its top, and every point it
    /// keeps is one of the course's, in order.
    #[test]
    fn the_track_keeps_the_bends_and_drops_the_straights() {
        // 2 km straight and flat, a point every 5 m: two points.
        let flat = Course::from_fixes(&road(2_000.0, 5.0, |_| Some(100.0))).unwrap();
        let t = flat.track(1.5);
        assert_eq!(t.len(), 2);
        assert_eq!((t[0].distance_m, t[1].distance_m), (0.0, flat.total_m()));
        // North 500 m, then east 500 m: the corner stays.
        let mut fixes = road(500.0, 5.0, |_| Some(100.0));
        let corner = *fixes.last().unwrap();
        fixes.extend((1..=100).map(|i| Fix {
            lat: corner.lat,
            lon: corner.lon + f64::from(i) * 5.0 / (M_PER_DEG * corner.lat.to_radians().cos()),
            elevation_m: Some(100.0),
        }));
        let bend = Course::from_fixes(&fixes).unwrap();
        let t = bend.track(1.5);
        assert_eq!(t.len(), 3, "{t:?}");
        assert!((t[1].lat - corner.lat).abs() < 1e-9 && (t[1].lon - corner.lon).abs() < 1e-9);
        // 600 m out and 400 m back on the same road: the turn stays, though
        // it lies on the line through the two ends.
        let mut fixes = road(600.0, 5.0, |_| Some(100.0));
        fixes.extend(road(600.0, 5.0, |_| Some(100.0)).into_iter().rev().skip(1).take(80));
        let t = Course::from_fixes(&fixes).unwrap().track(1.5);
        assert_eq!(t.len(), 3, "{t:?}");
        assert!((t[1].distance_m - 600.0).abs() < 10.0, "{t:?}");
        // Straight in plan, a 6 m hump in the middle: its top stays.
        let hump = Course::from_fixes(&road(1_000.0, 5.0, |d| Some(100.0 + 6.0 * (1.0 - ((d - 500.0) / 50.0).abs()).max(0.0)))).unwrap();
        let t = hump.track(1.5);
        assert!(t.len() >= 3, "{t:?}");
        // The course smooths its heights (a 6 m hump over 100 m tops at
        // ~2.7 m); the top stays in the track.
        assert!(t.iter().any(|p| p.elevation_m > 102.0 && (p.distance_m - 500.0).abs() < 10.0), "{t:?}");
        assert!(t.windows(2).all(|w| w[0].distance_m < w[1].distance_m));
        // A tighter tolerance keeps more, never fewer.
        assert!(hump.track(0.2).len() >= t.len());
        // With next to none, neighbours on the course's own grid stay.
        let close = hump.track(0.001);
        assert!(close.windows(2).any(|w| w[1].distance_m - w[0].distance_m <= STEP_M + 1e-9), "{}", close.len());
    }

    /// A straight road north from (45, 7), a fix every `step` metres, with
    /// the elevation `ele(distance)`.
    fn road(length: f64, step: f64, ele: impl Fn(f64) -> Option<f64>) -> Vec<Fix> {
        let n = (length / step).round() as usize;
        (0..=n)
            .map(|i| {
                let d = i as f64 * step;
                Fix { lat: 45.0 + d / M_PER_DEG, lon: 7.0, elevation_m: ele(d) }
            })
            .collect()
    }

    /// A deterministic jitter in [-1, 1).
    fn jitter(i: u64) -> f64 {
        let x = i.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        ((x >> 11) as f64 / (1u64 << 53) as f64) * 2.0 - 1.0
    }

    #[test]
    fn a_steady_climb_reads_its_grade_and_is_resampled_every_step() {
        // 2 km at 5 %, a fix every 7 m.
        let c = Course::from_fixes(&road(2_000.0, 7.0, |d| Some(100.0 + d * 0.05))).unwrap();
        assert!((c.total_m() - 2_002.0).abs() < 1.0, "{}", c.total_m());
        assert!(c.distance_m.windows(2).all(|w| w[1] - w[0] <= STEP_M + 1e-9 && w[1] > w[0]));
        assert!(c.has_elevation());
        let mid = c.at(1_000.0, 0.0);
        assert!((mid.grade_pct - 5.0).abs() < 0.01, "{}", mid.grade_pct);
        assert!((mid.elevation_m - 150.0).abs() < 0.5, "{}", mid.elevation_m);
        assert!((mid.lat - (45.0 + 1_000.0 / M_PER_DEG)).abs() < 1e-7);
        assert!((mid.distance_left_m - (c.total_m() - 1_000.0)).abs() < 1e-9);
    }

    #[test]
    fn noisy_altitude_gives_no_grade_spikes() {
        // A flat road; the altitude jumps by up to ±3 m from fix to fix,
        // which between fixes 8 m apart is up to 75 %.
        let fixes = road(3_000.0, 8.0, |d| Some(200.0 + 3.0 * jitter((d / 8.0) as u64)));
        let raw_max = fixes
            .windows(2)
            .map(|w| (w[1].elevation_m.unwrap() - w[0].elevation_m.unwrap()).abs() / 8.0 * 100.0)
            .fold(0.0, f64::max);
        assert!(raw_max > 40.0, "the noise is there: {raw_max}");
        let c = Course::from_fixes(&fixes).unwrap();
        let worst = c.grade_pct.iter().fold(0.0f64, |m, g| m.max(g.abs()));
        assert!(worst < 3.0, "worst grade {worst} %");
        // And the elevation shown is smoothed, not the jitter.
        let spread = c.elevation_m.iter().fold(0.0f64, |m, e| m.max((e - 200.0).abs()));
        assert!(spread < 1.5, "elevation off by {spread} m");
    }

    #[test]
    fn a_noisy_climb_reads_as_steady_at_its_ends_as_in_its_middle() {
        // 5 % with ±3 m of jitter: a window cut at the ends would fit half
        // the points there, and twice the noise.
        let fixes = road(2_000.0, 8.0, |d| Some(100.0 + d * 0.05 + 3.0 * jitter((d / 8.0) as u64 + 7)));
        let c = Course::from_fixes(&fixes).unwrap();
        let n = c.grade_pct.len();
        for &i in &[0, 1, 2, n - 3, n - 2, n - 1] {
            assert!((c.grade_pct[i] - 5.0).abs() < 1.5, "point {i}: {} %", c.grade_pct[i]);
        }
    }

    #[test]
    fn a_wall_is_held_to_the_steepest_grade() {
        // 60 m straight up over 100 m, then flat.
        let c = Course::from_fixes(&road(1_000.0, 5.0, |d| Some(if d < 400.0 { 0.0 } else if d < 500.0 { (d - 400.0) * 0.6 } else { 60.0 })))
            .unwrap();
        let steepest = c.grade_pct.iter().cloned().fold(f64::MIN, f64::max);
        assert_eq!(steepest, MAX_GRADE_PCT);
        assert!(c.grade_pct.iter().all(|g| g.abs() <= MAX_GRADE_PCT));
    }

    #[test]
    fn a_route_without_elevation_is_flat_and_gaps_are_filled() {
        let c = Course::from_fixes(&road(500.0, 50.0, |_| None)).unwrap();
        assert!(!c.has_elevation());
        assert!(c.grade_pct.iter().all(|&g| g == 0.0));
        assert!(c.elevation_m.iter().all(|&e| e == 0.0));

        // Only some fixes carry an elevation: the rest lie on the line
        // between them, and the ends take the nearest.
        let some = road(1_000.0, 100.0, |d| if d == 300.0 || d == 700.0 { Some(d * 0.04) } else { None });
        let c = Course::from_fixes(&some).unwrap();
        assert!(c.has_elevation());
        assert!((c.at(500.0, 0.0).grade_pct - 4.0).abs() < 0.01);
        assert!(c.at(0.0, 0.0).grade_pct.abs() < 1e-9 && (c.at(0.0, 0.0).elevation_m - 12.0).abs() < 1e-9);
        assert!((c.at(1_000.0, 0.0).elevation_m - 28.0).abs() < 1e-9);
    }

    #[test]
    fn the_grade_looks_ahead_and_the_position_is_held_to_the_course() {
        // Flat for 1 km, then 6 % for 1 km.
        let c = Course::from_fixes(&road(2_000.0, 10.0, |d| Some(if d < 1_000.0 { 0.0 } else { (d - 1_000.0) * 0.06 }))).unwrap();
        assert!(c.at(800.0, 0.0).grade_pct.abs() < 1e-9);
        assert!((c.at(800.0, 400.0).grade_pct - 6.0).abs() < 1e-9, "the climb ahead");
        let end = c.at(5_000.0, 100.0);
        assert_eq!((end.distance_m, end.distance_left_m), (c.total_m(), 0.0));
        // A climb reads in full to the last metre, and from the first.
        assert!((end.grade_pct - 6.0).abs() < 1e-9, "{}", end.grade_pct);
        let up = Course::from_fixes(&road(600.0, 10.0, |d| Some(d * 0.08))).unwrap();
        assert!(up.grade_pct.iter().all(|g| (g - 8.0).abs() < 1e-9), "{:?}", up.grade_pct);
        assert_eq!(c.at(-5.0, f64::NAN).distance_m, 0.0);
        // A look-ahead behind the rider reads where the rider is.
        assert!((c.at(1_100.0, -500.0).grade_pct - 6.0).abs() < 1e-9);
        assert!((c.at(1_100.0, f64::NAN).grade_pct - 6.0).abs() < 1e-9);
        assert_eq!(c.at(f64::NAN, -50.0).distance_m, 0.0);
    }

    /// The other way (#491): the same road from its end, a climb a descent.
    #[test]
    fn a_course_ridden_the_other_way_is_the_same_road_from_its_end() {
        // Some 3 km, not a whole number of the grid's steps, so that its last step is a short one; it rises all
        // the way, in waves, and winds east and west as it goes north.
        let fixes: Vec<Fix> = road(3_007.0, 9.0, |d| Some(100.0 + d / 20.0 + 30.0 * (d / 300.0).sin()))
            .into_iter()
            .enumerate()
            .map(|(i, f)| Fix { lon: 7.0 + (i as f64 * 0.05).sin() * 1e-3, ..f })
            .collect();
        let full = Course::from_fixes(&fixes).unwrap();
        let back = full.clone().reversed();
        let total = full.total_m();
        assert_eq!(back.total_m(), total);
        assert_eq!(back.distance_m[0], 0.0);
        assert!(back.distance_m.windows(2).all(|w| w[1] > w[0]), "it goes on all the way");
        assert_eq!((back.has_elevation(), back.simulated(), back.start_on_source_m()), (true, false, 0.0));
        for d in [0.0, 3.0, 400.0, 1_234.5, total - 2.0, total] {
            let (a, b) = (back.at(d, 0.0), full.at(total - d, 0.0));
            assert!((a.lat - b.lat).abs() < 1e-12 && (a.lon - b.lon).abs() < 1e-12, "{d}");
            assert!((a.elevation_m - b.elevation_m).abs() < 1e-9, "{d}");
            assert!((a.grade_pct + b.grade_pct).abs() < 1e-9, "{d}: what was up is down");
            assert!((a.distance_left_m - (total - d)).abs() < 1e-9);
        }
        // It began low and ended high: the other way it begins high.
        assert!(back.at(0.0, 0.0).elevation_m > back.at(total, 0.0).elevation_m + 100.0);
        // The grade ahead is the one further on the way ridden now.
        assert!((back.at(1_000.0, 50.0).grade_pct + full.at(total - 1_050.0, 0.0).grade_pct).abs() < 1e-9);
        // A start and a finish are counted from the new beginning.
        let w = back.window(500.0, 2_000.0).unwrap();
        assert_eq!(w.start_on_source_m(), 500.0);
        assert!((w.at(0.0, 0.0).lat - full.at(total - 500.0, 0.0).lat).abs() < 1e-12);
        assert!((w.at(1_500.0, 0.0).lat - full.at(total - 2_000.0, 0.0).lat).abs() < 1e-12);
        // Turned twice it is the course it was.
        let again = back.reversed();
        for d in [0.0, 7.0, 1_500.0, total] {
            let (a, b) = (again.at(d, 0.0), full.at(d, 0.0));
            assert!((a.lat - b.lat).abs() < 1e-12 && (a.elevation_m - b.elevation_m).abs() < 1e-9 && (a.grade_pct - b.grade_pct).abs() < 1e-9, "{d}");
        }
        // A virtual world's course stays one, and a flat one flat.
        assert!(full.clone().on_ground(false).reversed().simulated());
        let flat = Course::from_fixes(&road(1_000.0, 9.0, |_| None)).unwrap().reversed();
        assert!(!flat.has_elevation() && flat.at(300.0, 0.0).grade_pct == 0.0);
    }

    #[test]
    fn a_moved_start_and_finish_cut_a_course_that_reads_the_same() {
        let fixes = road(3_000.0, 9.0, |d| Some(100.0 + 30.0 * (d / 300.0).sin()));
        let full = Course::from_fixes(&fixes).unwrap();
        let w = full.window(1_234.5, 2_500.0).unwrap();
        assert_eq!(w.distance_m[0], 0.0);
        assert!((w.total_m() - 1_265.5).abs() < 1e-9);
        assert_eq!(w.start_on_source_m(), 1_234.5);
        for d in [0.0, 3.0, 400.0, 1_265.5] {
            let (a, b) = (w.at(d, 0.0), full.at(1_234.5 + d, 0.0));
            assert!((a.lat - b.lat).abs() < 1e-12 && (a.elevation_m - b.elevation_m).abs() < 1e-9, "{d}");
            assert!((a.grade_pct - b.grade_pct).abs() < 1e-9, "{d}");
        }
        // The look-ahead stops at the window's finish, not the source's.
        assert_eq!(w.at(1_200.0, 500.0).grade_pct, w.at(w.total_m(), 0.0).grade_pct);

        // A window of a window is placed on the first source.
        assert_eq!(w.window(100.0, 300.0).unwrap().start_on_source_m(), 1_334.5);

        // The source is not changed.
        assert_eq!(full, Course::from_fixes(&fixes).unwrap());

        for (s, f) in [(500.0, 550.0), (-1.0, 800.0), (0.0, 3_500.0), (f64::NAN, 900.0), (900.0, 500.0)] {
            let e = full.window(s, f).unwrap_err();
            assert_eq!(e.code, Some("course.window"), "{s}..{f}");
            assert_eq!(e.message, "The finish must be at least 100 m after the start, both on the course");
        }
        assert!(full.window(0.0, full.total_m()).is_ok());
    }

    /// A finish one ulp past a grid point, minus the start, rounds to the
    /// grid point's own distance: the window must not keep both, or the
    /// segment between them (of no length) reads as NaN.
    #[test]
    fn a_window_never_reads_nan_however_its_ends_round() {
        let full = Course::from_fixes(&road(3_000.0, 9.0, |d| Some(100.0 + 30.0 * (d / 300.0).sin()))).unwrap();
        let mut seen = 0;
        for s in 0..40 {
            let start = 333.3 + s as f64 * 0.7;
            for g in full.distance_m.iter().filter(|&&g| g > start + MIN_COURSE_M && g < 2_900.0).step_by(7) {
                let finish = f64::from_bits(g.to_bits() + 1);
                let w = full.window(start, finish).unwrap();
                seen += usize::from((finish - start) == (g - start));
                assert!(w.distance_m.windows(2).all(|p| p[1] > p[0]), "{start}..{finish}");
                for d in [0.0, w.total_m() / 2.0, w.total_m()] {
                    let p = w.at(d, 30.0);
                    assert!(p.grade_pct.is_finite() && p.elevation_m.is_finite() && p.lat.is_finite(), "{start}..{finish} at {d}");
                }
            }
        }
        assert!(seen > 0, "some finish rounds onto its grid point");
        // The example the review found.
        let w = full.window(333.3, 850.000_000_000_000_1).unwrap();
        assert!(w.at(w.total_m(), 0.0).grade_pct.is_finite());

        // And should a segment of no length ever reach `locate`, it reads
        // its first end, not NaN.
        let flat = Course {
            distance_m: vec![0.0, 100.0, 100.0],
            lat: vec![45.0, 45.001, 45.002],
            lon: vec![7.0; 3],
            elevation_m: vec![0.0, 5.0, 9.0],
            grade_pct: vec![0.0, 5.0, 9.0],
            has_elevation: true,
            start_on_source_m: 0.0,
            simulated: false,
        };
        let end = flat.at(100.0, 0.0);
        assert_eq!((end.grade_pct, end.elevation_m, end.lat), (5.0, 5.0, 45.001));
    }

    #[test]
    fn a_sample_spans_the_course_evenly_with_its_ends() {
        let c = Course::from_fixes(&road(2_000.0, 10.0, |d| Some(d * 0.05))).unwrap();
        let s = c.sample(5);
        assert_eq!(s.len(), 5);
        assert_eq!((s[0].distance_m, s[4].distance_m), (0.0, c.total_m()));
        assert!((s[2].distance_m - c.total_m() / 2.0).abs() < 1e-9);
        assert!(s.windows(2).all(|w| w[1].elevation_m > w[0].elevation_m));
        // Never more points than the course has, never fewer than its ends.
        let short = Course::from_fixes(&road(100.0, 10.0, |_| None)).unwrap();
        assert_eq!(short.sample(1_000).len(), short.distance_m.len());
        assert_eq!(c.sample(0).len(), 2);
    }

    #[test]
    fn too_little_track_is_refused_in_coded_words() {
        let one = road(0.0, 10.0, |_| None);
        assert_eq!(Course::from_fixes(&one).unwrap_err().code, Some("course.noTrack"));
        // The same fix twice does not move the rider.
        let still = vec![one[0], one[0]];
        assert_eq!(Course::from_fixes(&still).unwrap_err().code, Some("course.noTrack"));
        let nan = vec![Fix { lat: f64::NAN, lon: 7.0, elevation_m: None }, one[0]];
        assert_eq!(Course::from_fixes(&nan).unwrap_err().code, Some("course.noTrack"));
        let e = Course::from_fixes(&road(90.0, 10.0, |_| None)).unwrap_err();
        assert_eq!(e.code, Some("course.tooShort"));
        assert_eq!(e.message, "A course must be at least 100 m long");
        // A fix on the other side of the world.
        let far = vec![one[0], Fix { lat: -45.0, lon: -173.0, elevation_m: None }];
        let e = Course::from_fixes(&far).unwrap_err();
        assert_eq!(e.code, Some("course.tooLong"));
        assert_eq!(e.message, "A course can be at most 1000 km long");
        assert!(Course::from_fixes(&[one[0], Fix { lat: 45.0 + 999_000.0 / M_PER_DEG, lon: 7.0, elevation_m: None }]).is_ok());
    }

    fn geometry(fixes: &[Fix], t: impl Fn(usize) -> Option<f64>) -> TrackGeometry {
        TrackGeometry {
            t: (0..fixes.len()).map(t).collect(),
            lat: fixes.iter().map(|f| Some(f.lat)).collect(),
            lon: fixes.iter().map(|f| Some(f.lon)).collect(),
            altitude_m: fixes.iter().map(|f| f.elevation_m).collect(),
        }
    }

    #[test]
    fn an_activity_gives_its_fixes_and_a_jumping_simulated_course_is_refused() {
        let fixes = road(1_000.0, 8.0, |d| Some(d * 0.03));
        let mut geo = geometry(&fixes, |i| Some(i as f64));
        // A row without a fix (a tunnel) is skipped.
        geo.lat.insert(10, None);
        geo.lon.insert(10, None);
        geo.altitude_m.insert(10, Some(999.0));
        geo.t.insert(10, Some(9.5));
        let c = Course::from_activity("ride", None, &geo).unwrap();
        assert!((c.at(500.0, 0.0).grade_pct - 3.0).abs() < 0.01);
        assert_eq!(c, Course::from_fixes(&fixes).unwrap());

        // A virtual ride that starts its route over (a jump of 1 km in 1 s).
        let mut jumping = fixes.clone();
        jumping.extend(road(500.0, 8.0, |_| Some(0.0)));
        let geo = geometry(&jumping, |i| Some(i as f64));
        let e = Course::from_activity("virtual_ride", None, &geo).unwrap_err();
        assert_eq!(e.code, Some("course.jumps"));
        assert_eq!(e.message, "This ride jumps along its track, so it cannot be a course");
        // On real ground the same track is for the GPS cleaning to judge.
        assert!(Course::from_activity("ride", None, &geo).is_ok());
        // An indoor ride without a track.
        let none = TrackGeometry { t: vec![Some(0.0)], lat: vec![None], lon: vec![None], altitude_m: vec![None] };
        assert_eq!(Course::from_activity("indoor_ride", None, &none).unwrap_err().code, Some("course.noTrack"));
    }

    /// Watopia is a course to ride, and no place on the ground (#417).
    #[test]
    fn a_course_knows_a_virtual_world_from_the_ground() {
        use crate::trainer::fit::{PRODUCT_NAME, VIRTUAL_PRODUCT_NAME};
        let fixes = road(1_000.0, 8.0, |d| Some(d * 0.03));
        let geo = geometry(&fixes, |i| Some(i as f64));
        let simulated = |sport: &str, device: Option<&str>| {
            let course = Course::from_activity(sport, device, &geo).unwrap();
            assert_eq!(course.window(100.0, 900.0).unwrap().simulated(), course.simulated(), "a stretch of it as well");
            course.simulated()
        };
        assert!(simulated("virtual_ride", Some("Zwift")));
        assert!(simulated("virtual_ride", None));
        assert!(!simulated("ride", Some("Garmin edge_830")));
        // A ride the app recorded: along a real route, and along Watopia.
        assert!(!simulated("virtual_ride", Some(PRODUCT_NAME)));
        assert!(simulated("virtual_ride", Some(VIRTUAL_PRODUCT_NAME)));

        let gpx = |creator: &str, about: &str| {
            let head = format!(r#"<?xml version="1.0"?><gpx version="1.1" creator="{creator}" xmlns="http://www.topografix.com/GPX/1/1">"#);
            let file = format!("{head}<trk>{about}<trkseg>{}</trkseg></trk></gpx>", gpx_points("trkpt", &fixes));
            Course::from_gpx(file.as_bytes()).unwrap().simulated()
        };
        assert!(!gpx("planner", ""), "a planned route");
        assert!(!gpx("StravaGPX", "<type>cycling</type>"));
        assert!(gpx("StravaGPX", "<type>VirtualRide</type>"));
        assert!(!gpx(PRODUCT_NAME, "<type>virtual_ride</type>"));
    }

    fn gpx_points(tag: &str, fixes: &[Fix]) -> String {
        fixes
            .iter()
            .map(|f| match f.elevation_m {
                Some(e) => format!(r#"<{tag} lat="{}" lon="{}"><ele>{e}</ele></{tag}>"#, f.lat, f.lon),
                None => format!(r#"<{tag} lat="{}" lon="{}"/>"#, f.lat, f.lon),
            })
            .collect()
    }

    #[test]
    fn a_gpx_track_or_route_is_a_course() {
        let fixes = road(1_000.0, 50.0, |d| Some(10.0 + d * 0.02));
        let head = r#"<?xml version="1.0"?><gpx version="1.1" creator="t" xmlns="http://www.topografix.com/GPX/1/1">"#;
        // A planned track, no times, with a Runkeeper-style track time.
        let track = format!("{head}<trk><time>2026-01-01T00:00:00Z</time><trkseg>{}</trkseg></trk></gpx>", gpx_points("trkpt", &fixes));
        let c = Course::from_gpx(track.as_bytes()).unwrap();
        assert!((c.at(500.0, 0.0).grade_pct - 2.0).abs() < 0.01);
        // A route, as planners often write one.
        let route = format!("{head}<rte>{}</rte></gpx>", gpx_points("rtept", &fixes));
        assert_eq!(Course::from_gpx(route.as_bytes()).unwrap(), c);
        // A track wins over a route in the same file.
        let flat = road(1_000.0, 50.0, |_| None);
        let both = format!("{head}<trk><trkseg>{}</trkseg></trk><rte>{}</rte></gpx>", gpx_points("trkpt", &flat), gpx_points("rtept", &fixes));
        assert!(!Course::from_gpx(both.as_bytes()).unwrap().has_elevation());

        let empty = format!("{head}<wpt lat=\"45\" lon=\"7\"/></gpx>");
        assert_eq!(Course::from_gpx(empty.as_bytes()).unwrap_err().code, Some("course.noTrack"));
        let bad = Course::from_gpx(b"<gpx").unwrap_err();
        assert_eq!(bad.code, None);
        assert!(bad.message.starts_with("Failed to parse GPX"), "{}", bad.message);
        let not_utf8 = Course::from_gpx(&[0xff, 0xfe]).unwrap_err();
        assert!(not_utf8.message.starts_with("GPX is not valid UTF-8"), "{}", not_utf8.message);
    }
}
