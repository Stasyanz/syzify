//! SIM (#365, epic #341): the rider rides a course, and the trainer makes
//! its grade felt.
//!
//! - **The rider moves by the physics.** Each recorded second, the
//!   second's watts move the rider along the course ([`super::physics`]) on
//!   the course's own grade at the rider's place, and [`SimShaper`] writes
//!   the place, the course's elevation, the speed and the distance into the
//!   second before it is recorded (#367): the ride is a ride along the
//!   course, a ride recovered after a crash too. Nothing moves while paused
//!   (no second is recorded).
//! - **The trainer gets the grade ahead.** The grade `LOOK_AHEAD_S` of
//!   riding ahead — the time a trainer takes to change its brake — scaled
//!   by the difficulty (50 % by default: half the grade, as felt; the speed
//!   still comes from the full grade). It goes when it changes by more than
//!   `GRADE_STEP`, every `sim_resend` of the profile if it has one, and at
//!   once after a drop.
//! - **The rest of the road once.** The rider's and the bike's weight
//!   (FE-C 0x37, when the profile says the trainer takes it) once a ride,
//!   over ANT+ only: FTMS has none. One that did not go out (a drop, the
//!   stick) goes again, as any control. The air drag after the first grade,
//!   and again after a drop or a release (a BLE release forgets the road).
//! - **One control in flight**, an unconfirmed one again at once, then
//!   less and less often (up to two seconds), as ERG's.
//! - **Letting go.** A pause and the finish let the brake go, asked until
//!   the trainer confirms it; after a pause the grade comes back. The
//!   finish is the course's end: the runner pauses the ride there, and
//!   saving it is the rider's.
//! - **A trainer that cannot simulate** (it said so) is sent no grade; the
//!   rider still moves along the course.
//! - **Virtual gears** (#384, [`super::gears`]), when the rider turns them
//!   on: while they pedal in a known gear, the trainer is sent the grade
//!   that makes it resist as the felt grade would in that gear, by the road
//!   it confirmed (weight, Cw); freewheeling or with the trainer's speed
//!   unheard, the grade last sent is held — one that was a climb's stays
//!   until the rider pedals again. The speed stays the physics model's.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::course::Course;
use super::ble::gatt::Road;
use super::gears::{self, Gears, TrainerRoad};
use super::link::{Control, ControlId, ControlOutcome, LinkEvent, Reading, Transport, TrainerLink};
use super::physics::{air_density, Body};
use super::journal::Second;
use super::session::{Controller, Moment, Shaper};
use crate::models::training::{SimGearsLive, SimLive, SimLiveState};

/// The time a trainer takes to change its brake (the Avanti: 5–9 s): the
/// grade it is sent is the one this far ahead at the rider's speed.
pub const LOOK_AHEAD_S: f64 = 5.0;
/// The trainer's speed is believed this long after it was heard.
const FLYWHEEL_HOLD: Duration = Duration::from_secs(3);
/// The look-ahead never reaches further than this, m.
pub const MAX_LOOK_AHEAD_M: f64 = 50.0;
/// A grade within this of the last one sent (0.01 %) is not sent again.
pub const GRADE_STEP: i16 = 10;
/// The difficulty a ride starts at, %.
pub const DEFAULT_DIFFICULTY: u8 = 50;
/// The first retry after an unconfirmed control is at once; each next one
/// waits twice as long from this, up to `RETRY`.
const BACKOFF: Duration = Duration::from_millis(250);
/// The same control goes again no sooner than this unless something says
/// it must (a drop ended, it went unconfirmed): one refused in a drop is
/// not sent four times a second.
const RETRY: Duration = Duration::from_secs(2);

/// A ride on a course: where, who, on what.
#[derive(Debug, Clone)]
pub struct SimPlan {
    pub course: Course,
    pub body: Body,
    /// The rider's and the bike's weight for the trainer, grams; None sends
    /// none (the trainer keeps the one it holds).
    pub weight_g: Option<(u32, u32)>,
}

/// Where the ride is, for the screen.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SimView {
    /// Which course: the number [`SimHandle::set_plan`] gave it.
    pub course_id: u64,
    pub state: SimState,
    pub distance_m: f64,
    pub distance_left_m: f64,
    pub speed_mps: f64,
    pub lat: f64,
    pub lon: f64,
    pub elevation_m: f64,
    /// The course's grade at the rider, %.
    pub grade_pct: f64,
    /// The grade the trainer confirmed, %; None while it has not.
    pub trainer_grade_pct: Option<f64>,
    pub difficulty: u8,
    /// The virtual gear, None while the gears are off; its inner None while
    /// the cog is being measured.
    pub gears: Option<Option<u8>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SimState {
    /// The grade went out and is not confirmed yet.
    Waiting,
    Riding,
    Paused,
    /// The course's end: the brake let go.
    Finished,
    /// The trainer said it cannot simulate: the rider rides free.
    Unsupported,
}

impl From<SimView> for SimLive {
    fn from(v: SimView) -> SimLive {
        SimLive {
            course_id: v.course_id,
            state: match v.state {
                SimState::Waiting => SimLiveState::Waiting,
                SimState::Riding => SimLiveState::Riding,
                SimState::Paused => SimLiveState::Paused,
                SimState::Finished => SimLiveState::Finished,
                SimState::Unsupported => SimLiveState::Unsupported,
            },
            distance_m: v.distance_m,
            distance_left_m: v.distance_left_m,
            speed_kmh: v.speed_mps * 3.6,
            lat: v.lat,
            lon: v.lon,
            elevation_m: v.elevation_m,
            grade_pct: v.grade_pct,
            trainer_grade_pct: v.trainer_grade_pct,
            difficulty: v.difficulty,
            gears: v.gears.map(|gear| SimGearsLive { gear, count: gears::GEARS, ratio: gear.map(gears::ratio) }),
        }
    }
}

/// Where the rider is on the course: moved by the shaper each recorded
/// second, read by the controller (the grade ahead) and the screen.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Progress {
    distance_m: f64,
    speed_mps: f64,
    /// The course's end reached.
    finished: bool,
}

/// The next course's number. One count for the app's whole run, never begun
/// again by a cleared course or a new ride: the screen keeps what it knows of
/// a course by its number (#408).
static NEXT_COURSE: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
struct Shared {
    plan: Option<(u64, Arc<SimPlan>)>,
    difficulty: Option<u8>,
    view: Option<SimView>,
    progress: Progress,
    /// Without a course, let the brake go (nothing else will).
    let_go: bool,
    /// The virtual gears, while on.
    gears: Option<Gears>,
}

/// What the runner and the screen hold of the controller.
#[derive(Clone, Default)]
pub struct SimHandle(Arc<Mutex<Shared>>);

impl SimHandle {
    /// Ride this course from its start.
    pub fn set_plan(&self, plan: SimPlan) {
        let mut s = self.lock();
        s.plan = Some((NEXT_COURSE.fetch_add(1, Ordering::Relaxed), Arc::new(plan)));
        s.progress = Progress::default();
    }

    /// No course: the trainer is ERG's or free.
    /// No course. `let_go`: the brake is let go too, as nothing else takes
    /// the trainer (a workout that starts free); an ERG target that does
    /// needs no release, which would only race it.
    pub fn clear(&self, let_go: bool) {
        let mut s = self.lock();
        s.plan = None;
        s.view = None;
        s.progress = Progress::default();
        s.let_go = let_go;
    }

    /// The share of the course's grade the trainer is sent, 0–100 %.
    pub fn set_difficulty(&self, pct: u8) {
        self.lock().difficulty = Some(pct.min(100));
    }

    /// The course being ridden and its number, for the screen (#408): the
    /// plan itself, shared.
    pub fn plan(&self) -> Option<(u64, Arc<SimPlan>)> {
        self.lock().plan.clone()
    }

    /// Virtual gears on or off; they stay as they are over a new course.
    pub fn set_gears(&self, on: bool) {
        let mut s = self.lock();
        s.gears = on.then(|| s.gears.take().unwrap_or_default());
    }

    /// `by` gears harder (negative: easier), while the gears are on.
    pub fn shift(&self, by: i8) {
        if let Some(g) = self.lock().gears.as_mut() {
            g.shift(by);
        }
    }

    pub fn view(&self) -> Option<SimView> {
        self.lock().view
    }

    /// Whether the rider reached the course's end.
    pub fn finished(&self) -> bool {
        self.lock().progress.finished
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Shared> {
        // A panic elsewhere must not stop the ride's controls.
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// How long the `fails`-th unconfirmed control in a row waits to go again.
fn backoff(fails: u32) -> Duration {
    match fails {
        0 | 1 => Duration::ZERO,
        n => BACKOFF.saturating_mul(1 << (n - 1).min(16)).min(RETRY),
    }
}

/// The controller; add it to the session and keep its handle.
pub struct Sim {
    handle: SimHandle,
    plan: Option<(u64, Arc<SimPlan>)>,
    in_flight: Option<ControlId>,
    /// The grade last sent and when, 0.01 %.
    sent_grade: Option<(i16, Duration)>,
    /// The control last sent and when.
    sent: Option<(Control, Duration)>,
    /// The grade the trainer confirmed.
    acked_grade: Option<i16>,
    wind_ok: bool,
    /// The trainer confirmed the weight.
    weight_done: bool,
    /// Something that holds the brake went out since the last confirmed release.
    held: bool,
    released: bool,
    fails: u32,
    not_before: Duration,
    force: bool,
    /// The trainer's speed, m/s, and when it was heard.
    flywheel: Option<(f64, Duration)>,
}

impl Sim {
    pub fn new(handle: SimHandle) -> Sim {
        Sim {
            handle,
            plan: None,
            in_flight: None,
            sent_grade: None,
            sent: None,
            acked_grade: None,
            wind_ok: false,
            weight_done: false,
            held: false,
            released: false,
            fails: 0,
            not_before: Duration::ZERO,
            force: false,
            flywheel: None,
        }
    }

    /// A new plan rides from its start.
    fn take_plan(&mut self) {
        let wanted = self.handle.lock().plan.clone();
        if wanted.as_ref().map(|(n, _)| *n) != self.plan.as_ref().map(|(n, _)| *n) {
            self.plan = wanted;
            self.weight_done = false;
            self.wind_ok = false;
            self.acked_grade = None;
            self.sent_grade = None;
        }
    }

    fn heard(&mut self, events: &[LinkEvent], moment: &Moment) {
        for event in events {
            match event {
                LinkEvent::Control { id, control, outcome, .. } if self.in_flight == Some(*id) => {
                    self.in_flight = None;
                    match (outcome, control) {
                        (ControlOutcome::Acknowledged, _) => {
                            self.fails = 0;
                            match *control {
                                Control::Grade { hundredths, .. } => self.acked_grade = Some(hundredths),
                                Control::Wind { .. } => self.wind_ok = true,
                                Control::Weight { .. } => self.weight_done = true,
                                // A release, the only other control SIM sends.
                                // Out of SIM: the grade and the air drag go
                                // again (a BLE release forgets the road).
                                _ => {
                                    self.released = true;
                                    self.held = false;
                                    self.acked_grade = None;
                                    self.wind_ok = false;
                                }
                            }
                        }
                        // It never went out (the link is down, the stick would
                        // not): again after `RETRY`, and at once on Back.
                        (ControlOutcome::Refused, _) => {}
                        (ControlOutcome::NotAcknowledged | ControlOutcome::TimedOut, _) => {
                            self.fails += 1;
                            self.not_before = moment.now + backoff(self.fails);
                            self.force = true;
                        }
                    }
                }
                // A drop may have cost the road and the release: both again.
                LinkEvent::Back { .. } | LinkEvent::Connected { .. } => {
                    self.acked_grade = None;
                    self.wind_ok = false;
                    self.released = false;
                    self.fails = 0;
                    self.not_before = Duration::ZERO;
                    self.force = true;
                }
                LinkEvent::Lost { .. } => {
                    self.acked_grade = None;
                    self.flywheel = None;
                }
                LinkEvent::Reading(Reading { at, speed_kmh: Some(kmh), .. }) => self.flywheel = Some((f64::from(*kmh) / 3.6, *at)),
                _ => {}
            }
        }
    }

    /// The grade felt: the course's ahead, the difficulty's share, %.
    fn felt_pct(plan: &SimPlan, at: Progress, difficulty: u8) -> f64 {
        let ahead = (at.speed_mps * LOOK_AHEAD_S).min(MAX_LOOK_AHEAD_M);
        plan.course.at(at.distance_m, ahead).grade_pct * f64::from(difficulty) / 100.0
    }

    fn hundredths(pct: f64) -> i16 {
        (pct * 100.0).round().clamp(f64::from(i16::MIN), f64::from(i16::MAX)) as i16
    }

    /// The grade the trainer should have without gears, 0.01 %.
    fn grade_for_trainer(plan: &SimPlan, at: Progress, difficulty: u8) -> i16 {
        Sim::hundredths(Sim::felt_pct(plan, at, difficulty))
    }

    /// The rolling resistance sent with each grade, 0.00001.
    fn crr_e5(plan: &SimPlan) -> u16 {
        (plan.body.crr * 1e5).round() as u16
    }

    /// The air drag sent, 0.01 kg/m: CdA × ρ at the course's start.
    fn cw_hundredths(plan: &SimPlan) -> u8 {
        let start = plan.course.at(0.0, 0.0).elevation_m;
        (plan.body.cda_m2 * air_density(start) * 100.0).round().clamp(1.0, 254.0) as u8
    }

    /// The grade the gears want sent, 0.01 %: the equivalent one while the
    /// rider pedals in a known gear and the trainer's speed is heard, the
    /// last one sent otherwise; None without gears, or before the gear is
    /// known (the course's grade then).
    fn gear_grade(&self, gears: Option<&Gears>, plan: &SimPlan, at: Progress, difficulty: u8, now: Duration) -> Option<i16> {
        let gears = gears.filter(|g| g.gear().is_some())?;
        let flywheel = self.flywheel.filter(|&(_, heard)| now.saturating_sub(heard) <= FLYWHEEL_HOLD).map(|(v, _)| v);
        // The road the trainer computes from: the weight it confirmed (else
        // the one it holds is not known — over BLE, or before it took ours —
        // and the rider's own is the best guess), the Crr sent with each
        // grade, and the Cw it confirmed (else FE-C's and FTMS's own 0.51).
        let mass_kg = match plan.weight_g {
            Some((r, b)) if self.weight_done => (f64::from(r) + f64::from(b)) / 1000.0,
            _ => plan.body.mass_kg,
        };
        let cw = if self.wind_ok { Sim::cw_hundredths(plan) } else { Road::DEFAULT.cw_hundredths };
        let road = TrainerRoad { mass_kg, crr: f64::from(Sim::crr_e5(plan)) / 1e5, cw: f64::from(cw) / 100.0 };
        let felt = Sim::felt_pct(plan, at, difficulty);
        let rho = air_density(plan.course.at(at.distance_m, 0.0).elevation_m);
        match gears.grade_pct(flywheel, road, |v| plan.body.resistance_n(v, felt, rho) * v) {
            Some(pct) => Some(Sim::hundredths(pct)),
            None => self.sent_grade.map(|(g, _)| g),
        }
    }

    /// The control the trainer needs next, if any.
    fn wish(&self, moment: &Moment, plan: &SimPlan, at: Progress, difficulty: u8, transport: Option<Transport>, gear_grade: Option<i16>) -> Option<Control> {
        let unsupported = moment.simulation == Some(false);
        if moment.paused || at.finished || unsupported {
            return (self.held && !self.released).then_some(Control::Release);
        }
        if !self.weight_done && moment.profile.takes_weight && transport == Some(Transport::Ant) {
            if let Some((rider_g, bike_g)) = plan.weight_g {
                return Some(Control::Weight { rider_g, bike_g });
            }
        }
        let crr_e5 = Sim::crr_e5(plan);
        let grade = gear_grade.unwrap_or_else(|| Sim::grade_for_trainer(plan, at, difficulty));
        // A grade goes when none is confirmed (the first, after a drop or a
        // release), when it moved, and every `sim_resend` if the trainer
        // needs it.
        let due = self.acked_grade.is_none()
            || self.sent_grade.is_none_or(|(g, at)| {
                (i32::from(g) - i32::from(grade)).abs() >= i32::from(GRADE_STEP)
                    || moment.profile.sim_resend.is_some_and(|r| moment.now.saturating_sub(at) >= r)
            });
        if due {
            return Some(Control::Grade { hundredths: grade, crr_e5 });
        }
        if !self.wind_ok {
            return Some(Control::Wind { cw_hundredths: Sim::cw_hundredths(plan) });
        }
        None
    }

    /// Whether `wish` goes now: the same control again only after `RETRY`,
    /// unless a drop ended or it went unconfirmed.
    fn due(&self, wish: Control, moment: &Moment) -> bool {
        self.force || self.sent.is_none_or(|(c, at)| c != wish || moment.now.saturating_sub(at) >= RETRY)
    }

    fn send(&mut self, wish: Control, moment: &Moment, trainer: &mut dyn TrainerLink) {
        let id = trainer.send(wish);
        self.in_flight = Some(id);
        self.sent = Some((wish, moment.now));
        self.force = false;
        match wish {
            Control::Grade { hundredths, .. } => {
                self.sent_grade = Some((hundredths, moment.now));
                self.held = true;
                self.released = false;
            }
            Control::Wind { .. } => self.held = true,
            _ => {}
        }
    }

    fn state(&self, moment: &Moment, at: Progress) -> SimState {
        if moment.simulation == Some(false) {
            SimState::Unsupported
        } else if at.finished {
            SimState::Finished
        } else if moment.paused {
            SimState::Paused
        } else if self.acked_grade.is_none() {
            SimState::Waiting
        } else {
            SimState::Riding
        }
    }
}

impl Controller for Sim {
    fn tick(&mut self, moment: &Moment, events: &[LinkEvent], trainer: &mut dyn TrainerLink) {
        self.heard(events, moment);
        self.take_plan();
        let Some((course_id, plan)) = self.plan.clone() else {
            // Cleared: a grade it held is let go when the runner said so.
            let let_go = self.handle.lock().let_go;
            if let_go && self.held && !self.released && self.in_flight.is_none() && moment.now >= self.not_before && self.due(Control::Release, moment) {
                self.send(Control::Release, moment, trainer);
            }
            return;
        };
        // The shaper moved the rider with each second recorded; a pause
        // stops them. The gears hear each second's cadence.
        let flywheel = self.flywheel.filter(|&(_, heard)| moment.now.saturating_sub(heard) <= FLYWHEEL_HOLD).map(|(v, _)| v);
        let (at, difficulty, gears) = {
            let mut shared = self.handle.lock();
            if moment.paused {
                shared.progress.speed_mps = 0.0;
            }
            if let Some(g) = shared.gears.as_mut() {
                for second in moment.closed {
                    g.second(second.sample.cadence_rpm, flywheel);
                }
            }
            (shared.progress, shared.difficulty.unwrap_or(DEFAULT_DIFFICULTY), shared.gears.clone())
        };
        let gear_grade = self.gear_grade(gears.as_ref(), &plan, at, difficulty, moment.now);

        let transport = trainer.identity().map(|i| i.transport);
        if self.in_flight.is_none() && moment.now >= self.not_before {
            if let Some(wish) = self.wish(moment, &plan, at, difficulty, transport, gear_grade).filter(|&w| self.due(w, moment)) {
                self.send(wish, moment, trainer);
            }
        }

        let here = plan.course.at(at.distance_m, 0.0);
        let view = SimView {
            course_id,
            state: self.state(moment, at),
            distance_m: here.distance_m,
            distance_left_m: here.distance_left_m,
            speed_mps: at.speed_mps,
            lat: here.lat,
            lon: here.lon,
            elevation_m: here.elevation_m,
            grade_pct: here.grade_pct,
            trainer_grade_pct: self.acked_grade.map(|g| f64::from(g) / 100.0),
            difficulty,
            gears: gears.as_ref().map(Gears::gear),
        };
        self.handle.lock().view = Some(view);
    }
}

/// Moves the rider along the course with each recorded second and writes
/// where they are into it (#367). The distance never jumps: a course picked
/// mid-ride goes on from the distance ridden, and riding on free after the
/// course's end, or without it, goes on from where it ended.
pub struct SimShaper {
    handle: SimHandle,
    /// The plan this course's distance counts from, and that distance.
    plan: Option<u64>,
    base: f64,
    /// What a second off the course adds to the session's own distance.
    offset: f64,
    last_in: f64,
    last_out: f64,
    on_course: bool,
}

impl SimShaper {
    pub fn new(handle: SimHandle) -> SimShaper {
        SimShaper { handle, plan: None, base: 0.0, offset: 0.0, last_in: 0.0, last_out: 0.0, on_course: false }
    }
}

impl Shaper for SimShaper {
    fn shape(&mut self, second: &mut Second) {
        let incoming = f64::from(second.sample.distance_m.unwrap_or_default());
        let mut shared = self.handle.lock();
        let riding = match &shared.plan {
            Some((gen, plan)) if !shared.progress.finished => Some((*gen, plan.clone())),
            _ => None,
        };
        let out = match riding {
            Some((gen, plan)) => {
                if !self.on_course || self.plan != Some(gen) {
                    (self.base, self.plan) = (self.last_out, Some(gen));
                }
                let at = &mut shared.progress;
                let here = plan.course.at(at.distance_m, 0.0);
                let watts = second.sample.watts.map_or(0.0, f64::from);
                let (v, moved) = plan.body.step(at.speed_mps, watts, here.grade_pct, air_density(here.elevation_m), 1.0);
                at.distance_m = (at.distance_m + moved).min(plan.course.total_m());
                at.speed_mps = v;
                if at.distance_m >= plan.course.total_m() {
                    at.finished = true;
                    at.speed_mps = 0.0;
                }
                let there = plan.course.at(at.distance_m, 0.0);
                second.sample.lat = Some(there.lat);
                second.sample.lon = Some(there.lon);
                second.sample.simulated = plan.course.simulated();
                second.sample.altitude_m = plan.course.has_elevation().then_some(there.elevation_m as f32);
                second.sample.speed_mps = Some(at.speed_mps as f32);
                self.on_course = true;
                self.base + at.distance_m
            }
            None => {
                if self.on_course {
                    self.offset = self.last_out - self.last_in;
                    self.on_course = false;
                }
                incoming + self.offset
            }
        };
        second.sample.distance_m = Some(out as f32);
        (self.last_in, self.last_out) = (incoming, out);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::trainer::course::Fix;
    use crate::trainer::fake::{FakeConfig, FakeTrainer};
    use crate::trainer::fit::{Sample, SubSport};
    use crate::trainer::link::{Identity, SensorLink};
    use crate::trainer::profile::TrainerProfile;
    use crate::trainer::session::Session;

    fn secs(s: u64) -> Duration {
        Duration::from_secs(s)
    }

    fn ms(m: u64) -> Duration {
        Duration::from_millis(m)
    }

    /// Metres of latitude per degree on the sphere `haversine_m` uses.
    const M_PER_DEG: f64 = 6_371_000.0 * std::f64::consts::PI / 180.0;

    /// North from (45, 7): flat for `flat` m, then `climb` m at `pct` %.
    fn course(flat: f64, climb: f64, pct: f64) -> Course {
        let n = ((flat + climb) / 5.0) as usize;
        let fixes: Vec<Fix> = (0..=n)
            .map(|i| {
                let d = i as f64 * 5.0;
                let up = (d - flat).max(0.0) * pct / 100.0;
                Fix { lat: 45.0 + d / M_PER_DEG, lon: 7.0, elevation_m: Some(100.0 + up) }
            })
            .collect();
        Course::from_fixes(&fixes).unwrap()
    }

    fn plan(course: Course, weight_g: Option<(u32, u32)>) -> SimPlan {
        SimPlan { course, body: Body::new(Some(75.0), Some(9.0), Some(1.75)), weight_g }
    }

    #[derive(Default)]
    struct Log {
        sent: Vec<(Duration, Control)>,
        answered: Vec<(Duration, Control, ControlOutcome)>,
        views: Vec<(Duration, SimView)>,
    }

    /// A trainer link, its controls and answers logged; it can refuse the
    /// first weight, as a stick that would not send it.
    struct Spy<T> {
        inner: T,
        now: Duration,
        log: Arc<Mutex<Log>>,
        refuse_weight: bool,
        owed: Vec<LinkEvent>,
        next_own: u64,
    }

    impl<T: TrainerLink> SensorLink for Spy<T> {
        fn identity(&self) -> Option<&Identity> {
            self.inner.identity()
        }
        fn poll(&mut self, now: Duration) -> Vec<LinkEvent> {
            self.now = now;
            let mut events = std::mem::take(&mut self.owed);
            events.extend(self.inner.poll(now));
            let mut log = self.log.lock().unwrap();
            for e in &events {
                if let LinkEvent::Control { control, outcome, .. } = e {
                    log.answered.push((now, *control, *outcome));
                }
            }
            events
        }
    }

    impl<T: TrainerLink> TrainerLink for Spy<T> {
        fn use_profile(&mut self, profile: &'static TrainerProfile) {
            self.inner.use_profile(profile);
        }
        fn send(&mut self, control: Control) -> ControlId {
            self.log.lock().unwrap().sent.push((self.now, control));
            if self.refuse_weight && matches!(control, Control::Weight { .. }) {
                self.refuse_weight = false;
                self.next_own += 1;
                let id = ControlId(1_000_000 + self.next_own);
                self.owed.push(LinkEvent::Control { id, at: self.now, control, outcome: ControlOutcome::Refused });
                return id;
            }
            self.inner.send(control)
        }
    }

    struct Ride {
        session: Session,
        sim: SimHandle,
        log: Arc<Mutex<Log>>,
        q: u64,
    }

    impl Ride {
        fn on(cfg: FakeConfig, plan: SimPlan) -> Ride {
            Ride::spied(cfg, plan, false)
        }

        fn spied(cfg: FakeConfig, plan: SimPlan, refuse_weight: bool) -> Ride {
            let log = Arc::new(Mutex::new(Log::default()));
            let spy = Spy { inner: FakeTrainer::new(cfg), now: Duration::ZERO, log: log.clone(), refuse_weight, owed: Vec::new(), next_own: 0 };
            let mut session = Session::new(Duration::ZERO, 0, SubSport::IndoorCycling, Box::new(spy), None, None, None);
            let sim = SimHandle::default();
            sim.set_plan(plan);
            session.add_controller(Box::new(Sim::new(sim.clone())));
            session.set_shaper(Box::new(SimShaper::new(sim.clone())));
            Ride { session, sim, log, q: 0 }
        }

        /// Rides on to `until` at 4 ticks a second.
        fn to(&mut self, until: Duration) -> &mut Ride {
            while ms(self.q * 250) < until {
                self.q += 1;
                let now = ms(self.q * 250);
                self.session.tick(now);
                if let Some(v) = self.sim.view() {
                    self.log.lock().unwrap().views.push((now, v));
                }
            }
            self
        }

        fn now(&self) -> Duration {
            ms(self.q * 250)
        }

        fn sent(&self) -> Vec<Control> {
            self.log.lock().unwrap().sent.iter().map(|(_, c)| *c).collect()
        }

        fn sent_between(&self, from: Duration, to: Duration) -> Vec<Control> {
            self.log.lock().unwrap().sent.iter().filter(|(at, _)| *at >= from && *at < to).map(|(_, c)| *c).collect()
        }

        fn grades(&self) -> Vec<i16> {
            self.sent().iter().filter_map(|c| if let Control::Grade { hundredths, .. } = c { Some(*hundredths) } else { None }).collect()
        }

        fn view(&self) -> SimView {
            self.sim.view().unwrap()
        }
    }

    fn is_grade(c: &Control) -> bool {
        matches!(c, Control::Grade { .. })
    }

    #[test]
    fn the_rider_moves_by_the_physics_and_the_trainer_gets_the_grade_ahead_at_half() {
        // 85 rpm on the fake: about 250 W.
        let mut r = Ride::on(FakeConfig::steady(85), plan(course(1_000.0, 1_000.0, 6.0), None));
        r.to(secs(3));
        // Flat first, then the air drag: Cw = CdA × ρ at the start (≈ 0.32 × 1.213).
        let first: Vec<Control> = r.sent().into_iter().take(2).collect();
        assert_eq!(first, [Control::Grade { hundredths: 0, crr_e5: 400 }, Control::Wind { cw_hundredths: 39 }]);
        assert_eq!(r.view().state, SimState::Riding);
        assert_eq!(r.view().difficulty, DEFAULT_DIFFICULTY);

        // The speed is the physics model's for the watts of each second.
        r.to(secs(60));
        let v = r.view();
        assert!(v.speed_mps > 9.0 && v.speed_mps < 11.5, "{}", v.speed_mps);
        assert!(v.distance_m > 400.0 && v.distance_m < 650.0, "{}", v.distance_m);
        assert!((v.distance_m + v.distance_left_m - r.sim_total()).abs() < 1e-6);

        // The climb is sent before it begins (the course's grade rises over
        // its fitting window, 75 m before the climb, and the look-ahead
        // reaches 50 m further), and ends at half its 6 %.
        r.to(secs(150));
        let sent = r.log.lock().unwrap().sent.clone();
        let (at, _) = *sent.iter().find(|(_, c)| matches!(c, Control::Grade { hundredths, .. } if *hundredths > 0)).expect("the climb went out");
        let views = r.log.lock().unwrap().views.clone();
        let there = views.iter().rev().find(|(t, _)| *t <= at).unwrap().1;
        assert!(there.distance_m < 1_000.0 - 50.0 && there.distance_m > 1_000.0 - 75.0 - MAX_LOOK_AHEAD_M - 15.0, "sent at {} m", there.distance_m);
        assert!(sent.iter().any(|(_, c)| matches!(c, Control::Grade { hundredths: 300, .. })));
        // On the climb the course's grade is the full 6 %, and slower.
        let v = r.view();
        assert!(v.distance_m > 1_100.0, "{}", v.distance_m);
        assert!((v.grade_pct - 6.0).abs() < 0.01, "{}", v.grade_pct);
        assert_eq!(v.trainer_grade_pct, Some(3.0));
        assert!(v.speed_mps < 7.0, "slower than ~10 m/s on the flat: {}", v.speed_mps);
        // No weight: the fake is no ANT+ trainer, and the plan has none.
        assert!(!r.sent().iter().any(|c| matches!(c, Control::Weight { .. })));
    }

    /// A route that begins on a steep climb, at low power (#419): the rider
    /// moves off, slowly, and goes on.
    #[test]
    fn a_ride_from_the_foot_of_a_steep_climb_moves_off_at_low_power() {
        // 35 rpm on the fake: about 107 W.
        let mut r = Ride::on(FakeConfig::steady(35), plan(course(0.0, 1_000.0, 20.0), None));
        r.to(secs(60));
        let early = r.view();
        assert!(early.grade_pct > 15.0, "{}", early.grade_pct);
        assert!(early.distance_m > 20.0 && early.speed_mps > 0.3 && early.speed_mps < 1.0, "{early:?}");
        r.to(secs(180));
        assert!(r.view().distance_m > 100.0, "{}", r.view().distance_m);
    }

    impl Ride {
        fn sim_total(&self) -> f64 {
            let v = self.view();
            v.distance_m + v.distance_left_m
        }
    }

    #[test]
    fn the_difficulty_scales_the_grade_sent_not_the_speed() {
        let ride = |difficulty: Option<u8>| {
            let mut r = Ride::on(FakeConfig::steady(85), plan(course(50.0, 2_000.0, 4.0), None));
            if let Some(d) = difficulty {
                r.sim.set_difficulty(d);
            }
            r.to(secs(120));
            (r.grades().last().copied(), r.view())
        };
        let (full, at_full) = ride(Some(100));
        let (half, _) = ride(None);
        let (none, _) = ride(Some(0));
        let (capped, at_capped) = ride(Some(250));
        assert_eq!((full, half, none, capped), (Some(400), Some(200), Some(0), Some(400)));
        assert_eq!(at_full.difficulty, 100);
        assert_eq!(at_capped.difficulty, 100);
        assert!((at_full.grade_pct - 4.0).abs() < 0.01, "the course's grade is shown whole");
    }

    #[test]
    fn the_grade_goes_only_when_it_moves_and_as_often_as_the_trainer_needs() {
        // The generic profile resends every 5 s; a grade that does not
        // move goes no more often.
        let mut r = Ride::on(FakeConfig::steady(85), plan(course(3_000.0, 0.0, 0.0), None));
        r.to(secs(61));
        let grades: Vec<Duration> = r.log.lock().unwrap().sent.iter().filter(|(_, c)| is_grade(c)).map(|(t, _)| *t).collect();
        assert!((11..=14).contains(&grades.len()), "{grades:?}");
        assert!(grades.windows(2).all(|w| w[1] - w[0] >= secs(5)), "{grades:?}");

        // The Avanti holds a grade: once, until it moves.
        let mut avanti = Ride::on(FakeConfig::elite_avanti(85), plan(course(3_000.0, 0.0, 0.0), None));
        avanti.to(secs(61));
        assert_eq!(avanti.grades(), [0], "{:?}", avanti.sent());
    }

    #[test]
    fn the_weight_goes_once_a_ride_over_ant_and_a_refusal_is_not_asked_again() {
        let weight = Some((80_000, 9_000));
        // The Avanti's fake is an ANT+ trainer that takes the weight.
        let mut r = Ride::on(FakeConfig::elite_avanti(85).with_drop(secs(20), secs(6)), plan(course(3_000.0, 0.0, 0.0), weight));
        r.to(secs(60));
        let weights: Vec<Control> = r.sent().into_iter().filter(|c| matches!(c, Control::Weight { .. })).collect();
        assert_eq!(weights, [Control::Weight { rider_g: 80_000, bike_g: 9_000 }], "once, a drop or not");
        assert!(matches!(r.sent()[0], Control::Weight { .. }), "before the grade: {:?}", r.sent());

        // One that did not go out over ANT+ (the stick would not) goes
        // again, not at once, until the trainer has it.
        let mut refused = Ride::spied(FakeConfig::elite_avanti(85), plan(course(3_000.0, 0.0, 0.0), weight), true);
        refused.to(secs(30));
        let log = refused.log.lock().unwrap();
        let weights: Vec<(Duration, ControlOutcome)> =
            log.answered.iter().filter(|(_, c, _)| matches!(c, Control::Weight { .. })).map(|(t, _, o)| (*t, *o)).collect();
        assert_eq!(weights.iter().map(|(_, o)| *o).collect::<Vec<_>>(), [ControlOutcome::Refused, ControlOutcome::Acknowledged]);
        assert!(weights[1].0 - weights[0].0 >= RETRY, "{weights:?}");
        drop(log);
        assert_eq!(refused.view().state, SimState::Riding);

        // No weight in the plan: none sent.
        let mut none = Ride::on(FakeConfig::elite_avanti(85), plan(course(3_000.0, 0.0, 0.0), None));
        none.to(secs(10));
        assert!(!none.sent().iter().any(|c| matches!(c, Control::Weight { .. })));

        // A trainer that is not ANT+ is sent none: FTMS has no weight.
        let mut ble = Ride::on(FakeConfig::steady(85), plan(course(3_000.0, 0.0, 0.0), weight));
        ble.to(secs(10));
        assert!(!ble.sent().iter().any(|c| matches!(c, Control::Weight { .. })));

        // A new course, on another bike: its weight goes.
        let mut again = Ride::on(FakeConfig::elite_avanti(85), plan(course(3_000.0, 0.0, 0.0), weight));
        again.to(secs(10));
        again.sim.set_plan(plan(course(3_000.0, 0.0, 0.0), Some((80_000, 7_000))));
        again.to(secs(20));
        let weights: Vec<Control> = again.sent().into_iter().filter(|c| matches!(c, Control::Weight { .. })).collect();
        assert_eq!(weights, [Control::Weight { rider_g: 80_000, bike_g: 9_000 }, Control::Weight { rider_g: 80_000, bike_g: 7_000 }]);
    }

    #[test]
    fn after_a_drop_the_grade_and_the_air_drag_go_again_at_once() {
        // The Avanti never needs a resend: only the drop sends them again.
        let mut r = Ride::on(FakeConfig::elite_avanti(85).with_drop(secs(20), secs(6)), plan(course(3_000.0, 0.0, 0.0), None));
        r.to(secs(19));
        assert_eq!(r.sent_between(secs(10), secs(19)), []);
        r.to(secs(40));
        let log = r.log.lock().unwrap();
        let back_at = log.answered.iter().find(|(t, c, o)| *t >= secs(20) && is_grade(c) && *o == ControlOutcome::Acknowledged).map(|(t, ..)| *t).unwrap();
        // In the drop, the grade is refused (it never went out), asked
        // every two seconds, not four times a second.
        let in_drop: Vec<Duration> = log.sent.iter().filter(|(t, _)| *t >= secs(20) && *t < secs(26)).map(|(t, _)| *t).collect();
        assert!(in_drop.windows(2).all(|w| w[1] - w[0] >= RETRY), "{in_drop:?}");
        // Back: the grade at once, then the air drag, then nothing.
        let after: Vec<(Duration, Control)> = log.sent.iter().filter(|(t, _)| *t >= secs(26)).copied().collect();
        let kinds: Vec<bool> = after.iter().map(|(_, c)| is_grade(c)).collect();
        assert_eq!(kinds, [true, false], "{after:?}");
        assert!(after[0].0 <= secs(27) && back_at <= secs(28), "at once when back: {after:?}");
        drop(log);
        assert_eq!(r.view().state, SimState::Riding);
    }

    #[test]
    fn unconfirmed_controls_go_again_one_at_a_time_and_refused_ones_are_not_flooded() {
        let mut cfg = FakeConfig::steady(85);
        cfg.lose_every_nth_control = Some(2);
        let mut r = Ride::on(cfg, plan(course(3_000.0, 0.0, 0.0), None));
        r.to(secs(30));
        let log = r.log.lock().unwrap();
        // Every second control is lost; each goes again.
        let lost = log.answered.iter().filter(|(_, _, o)| *o == ControlOutcome::NotAcknowledged).count();
        assert!(lost >= 2, "{:?}", log.answered);
        assert_eq!(log.answered.iter().filter(|(_, c, o)| matches!(c, Control::Wind { .. }) && *o == ControlOutcome::Acknowledged).count(), 1);
        // One in flight: every send is answered before the next.
        assert!(log.sent.len() <= log.answered.len() + 1);
        drop(log);

        // Out of reach for 10 s: a refusal is not asked four times a second.
        let mut far = Ride::on(FakeConfig::steady(85).with_drop(secs(10), secs(10)), plan(course(3_000.0, 0.0, 0.0), None));
        far.to(secs(19));
        let in_drop = far.sent_between(secs(10), secs(19)).len();
        assert!(in_drop <= 5, "{in_drop} sends in the drop");
    }

    /// A trainer slow to answer is not sent the next control meanwhile.
    #[test]
    fn one_control_in_flight_waits_for_its_answer() {
        let mut cfg = FakeConfig::steady(85);
        cfg.ack_delay = secs(1);
        let mut r = Ride::on(cfg, plan(course(3_000.0, 0.0, 0.0), None));
        r.to(secs(5));
        let log = r.log.lock().unwrap();
        let grade_at = log.sent.iter().find(|(_, c)| is_grade(c)).map(|(t, _)| *t).unwrap();
        let wind_at = log.sent.iter().find(|(_, c)| matches!(c, Control::Wind { .. })).map(|(t, _)| *t).unwrap();
        assert!(wind_at >= grade_at + secs(1), "the air drag after the grade's answer: {grade_at:?} {wind_at:?}");
    }

    #[test]
    fn a_pause_lets_go_and_the_road_comes_back_after_it() {
        let mut r = Ride::on(FakeConfig::steady(85), plan(course(3_000.0, 0.0, 0.0), None));
        r.to(secs(20));
        r.session.pause(r.now());
        r.to(secs(23));
        let held_at = r.view().distance_m;
        assert_eq!(r.view().state, SimState::Paused);
        assert_eq!(r.view().speed_mps, 0.0);
        assert_eq!(r.sent_between(secs(20), secs(23)), [Control::Release]);
        r.to(secs(40));
        assert_eq!(r.view().distance_m, held_at, "nothing moves while paused");
        assert_eq!(r.sent_between(secs(23), secs(40)), [], "a confirmed release is not asked again");
        r.session.resume(r.now());
        r.to(secs(45));
        let after: Vec<bool> = r.sent_between(secs(40), secs(45)).iter().map(is_grade).collect();
        assert_eq!(after, [true, false], "the grade, then the air drag");
        assert!(r.view().distance_m > held_at);
        assert_eq!(r.view().state, SimState::Riding);
    }

    #[test]
    fn the_finish_stops_the_rider_and_lets_go_until_the_trainer_confirms() {
        let mut cfg = FakeConfig::steady(85);
        // The first release is lost: asked again.
        cfg.lose_every_nth_control = Some(3);
        let mut r = Ride::on(cfg, plan(course(150.0, 0.0, 0.0), None));
        r.to(secs(60));
        let v = r.view();
        assert_eq!(v.state, SimState::Finished);
        assert!(r.sim.finished());
        assert_eq!((v.distance_left_m, v.speed_mps), (0.0, 0.0));
        let log = r.log.lock().unwrap();
        let releases: Vec<ControlOutcome> = log.answered.iter().filter(|(_, c, _)| *c == Control::Release).map(|(_, _, o)| *o).collect();
        assert_eq!(releases.last(), Some(&ControlOutcome::Acknowledged), "{releases:?}");
        let after = log.sent.iter().rposition(|(_, c)| *c == Control::Release).unwrap();
        assert!(log.sent[after + 1..].is_empty(), "nothing after the confirmed release");
    }

    #[test]
    fn a_trainer_that_cannot_simulate_gets_no_grade_and_the_rider_still_rides() {
        let mut cfg = FakeConfig::steady(85);
        cfg.identity.simulation = Some(false);
        let mut r = Ride::on(cfg, plan(course(3_000.0, 0.0, 0.0), None));
        r.to(secs(30));
        assert_eq!(r.sent(), []);
        assert_eq!(r.view().state, SimState::Unsupported);
        assert!(r.view().distance_m > 100.0);
    }

    #[test]
    fn a_new_plan_rides_from_its_start() {
        let mut r = Ride::on(FakeConfig::steady(85), plan(course(3_000.0, 0.0, 0.0), None));
        r.to(secs(30));
        assert!(r.view().distance_m > 100.0);
        r.sim.set_plan(plan(course(50.0, 2_000.0, 8.0), None));
        r.to(secs(31));
        assert!(r.view().distance_m < 15.0, "{}", r.view().distance_m);
        r.to(secs(90));
        assert!(r.grades().contains(&400), "the new course's 8 % at half: {:?}", r.grades());
    }

    #[test]
    fn a_cleared_course_stops_the_grades_and_lets_go_when_told() {
        // ERG takes over: no release, which would only race its target.
        let mut r = Ride::on(FakeConfig::steady(85), plan(course(50.0, 3_000.0, 6.0), None));
        r.to(secs(60));
        r.sim.clear(false);
        let sent = r.sent().len();
        r.to(secs(90));
        assert_eq!(r.sent().len(), sent, "nothing more");
        assert_eq!((r.sim.view(), r.sim.finished()), (None, false));

        // Nothing takes it (a workout that starts free): the grade is let
        // go, asked until the trainer confirms it, then nothing.
        let mut cfg = FakeConfig::steady(85);
        cfg.lose_every_nth_control = Some(3);
        let mut r = Ride::on(cfg, plan(course(50.0, 3_000.0, 6.0), None));
        r.to(secs(60));
        let at = r.now();
        r.sim.clear(true);
        r.to(secs(90));
        let log = r.log.lock().unwrap();
        let after: Vec<(Control, ControlOutcome)> = log.answered.iter().filter(|(t, ..)| *t > at).map(|(_, c, o)| (*c, *o)).collect();
        assert!(after.iter().all(|(c, _)| *c == Control::Release), "{after:?}");
        assert_eq!(after.last().map(|(_, o)| *o), Some(ControlOutcome::Acknowledged), "{after:?}");
        let last_sent = log.sent.last().unwrap().0;
        assert!(last_sent < secs(70), "nothing after the confirmed release: {last_sent:?}");
    }

    #[test]
    fn without_a_plan_it_does_nothing() {
        let log = Arc::new(Mutex::new(Log::default()));
        let spy = Spy { inner: FakeTrainer::new(FakeConfig::steady(85)), now: Duration::ZERO, log: log.clone(), refuse_weight: false, owed: Vec::new(), next_own: 0 };
        let mut session = Session::new(Duration::ZERO, 0, SubSport::IndoorCycling, Box::new(spy), None, None, None);
        let sim = SimHandle::default();
        session.add_controller(Box::new(Sim::new(sim.clone())));
        session.set_shaper(Box::new(SimShaper::new(sim.clone())));
        for q in 1..=40 {
            session.tick(ms(q * 250));
        }
        assert!(log.lock().unwrap().sent.is_empty());
        assert_eq!((sim.view(), sim.finished()), (None, false));
    }

    /// A course's number is its own (#408): the same course again, or one
    /// after a cleared one or in another ride, has another. The screen keeps
    /// a course's line by it.
    #[test]
    fn every_course_has_a_number_of_its_own() {
        let mut r = Ride::on(FakeConfig::steady(85), plan(course(1_000.0, 0.0, 0.0), None));
        r.to(secs(2));
        let first = r.view().course_id;
        assert_eq!(r.sim.plan().map(|(id, _)| id), Some(first));
        r.sim.clear(true);
        assert!(r.sim.plan().is_none());
        r.sim.set_plan(plan(course(1_000.0, 0.0, 0.0), None));
        r.to(secs(4));
        let second = r.view().course_id;
        assert_ne!(second, first);
        let other = SimHandle::default();
        other.set_plan(plan(course(1_000.0, 0.0, 0.0), None));
        let third = other.plan().unwrap().0;
        assert!(third != first && third != second);
    }

    /// The screen's view of each state, the speed in km/h.
    #[test]
    fn the_screen_is_shown_every_state() {
        let view = |state| SimView {
            course_id: 7,
            state,
            distance_m: 1.0,
            distance_left_m: 2.0,
            speed_mps: 10.0,
            lat: 45.0,
            lon: 7.0,
            elevation_m: 100.0,
            grade_pct: 3.0,
            trainer_grade_pct: Some(1.5),
            difficulty: 50,
            gears: None,
        };
        let states = [
            (SimState::Waiting, SimLiveState::Waiting),
            (SimState::Riding, SimLiveState::Riding),
            (SimState::Paused, SimLiveState::Paused),
            (SimState::Finished, SimLiveState::Finished),
            (SimState::Unsupported, SimLiveState::Unsupported),
        ];
        for (state, shown) in states {
            let live = SimLive::from(view(state));
            assert_eq!(live.state, shown);
            assert_eq!((live.speed_kmh, live.trainer_grade_pct, live.difficulty), (36.0, Some(1.5), 50));
            assert_eq!((live.gears, live.course_id), (None, 7));
        }
        // The gears: the gear and its ratio, none while measuring.
        let geared = SimLive::from(SimView { gears: Some(Some(16)), ..view(SimState::Riding) });
        assert_eq!(geared.gears, Some(SimGearsLive { gear: Some(16), count: gears::GEARS, ratio: Some(gears::ratio(16)) }));
        let measuring = SimLive::from(SimView { gears: Some(None), ..view(SimState::Riding) });
        assert_eq!(measuring.gears, Some(SimGearsLive { gear: None, count: gears::GEARS, ratio: None }));
    }

    /// #384: in the cog's own gear the trainer is sent what it would be
    /// anyway; a harder gear sends a harder grade, an easier one an easier;
    /// freewheeling holds the last one; off, the course's grade again.
    #[test]
    fn virtual_gears_send_the_grade_the_gear_would_be_felt_at() {
        // The fake's flywheel: 0.36 km/h a rpm, a cog of ratio ~2.85 (gear 14).
        let mut cfg = FakeConfig::steady(85);
        cfg.cadence = vec![(Duration::ZERO, 85), (secs(80), 0), (secs(90), 85)];
        let mut r = Ride::on(cfg, plan(course(5_000.0, 0.0, 0.0), None));
        r.sim.set_gears(true);
        r.to(secs(4));
        assert_eq!(r.view().gears, Some(None), "measuring the cog");
        assert_eq!(r.grades(), [0], "the course's grade meanwhile");
        r.to(secs(20));
        assert_eq!(r.view().gears, Some(Some(14)));
        let own = *r.grades().last().unwrap();
        assert!(own.abs() <= 60, "about the course's flat: {own}");

        r.sim.shift(4);
        r.to(secs(40));
        let hard = *r.grades().last().unwrap();
        assert_eq!(r.view().gears, Some(Some(18)));
        assert!(hard > own + 100, "{own} → {hard}");
        assert_eq!(r.view().trainer_grade_pct, Some(f64::from(hard) / 100.0));

        r.sim.shift(-12);
        r.to(secs(60));
        let easy = *r.grades().last().unwrap();
        assert!(easy < own - 100, "{own} → {easy}");

        // Freewheeling (80–90 s): the grade is held (resent as the generic
        // profile needs, never another), and the rider rolls on.
        r.to(secs(80));
        let rolled_from = r.view().distance_m;
        r.to(secs(89));
        let freewheeling = r.sent_between(secs(80), secs(89));
        assert!(!freewheeling.is_empty() && freewheeling.iter().all(|c| *c == Control::Grade { hundredths: easy, crr_e5: 400 }), "{freewheeling:?}");
        assert!(r.view().distance_m > rolled_from + 20.0, "rolls on by the physics");

        // Off: the course's own grade again.
        r.sim.set_gears(false);
        r.to(secs(100));
        assert_eq!(r.view().gears, None);
        assert_eq!(r.grades().last(), Some(&0));
        r.sim.shift(3);
        assert_eq!(r.sim.view().unwrap().gears, None, "no shifting while off");
    }

    /// The gears keep their gear over a new course, a heard speed is
    /// forgotten in a drop, and the weight sent is the trainer's mass.
    #[test]
    fn the_gears_outlive_a_course_and_follow_the_trainer_s_road() {
        let mut r = Ride::on(FakeConfig::elite_avanti(85), plan(course(5_000.0, 0.0, 0.0), Some((100_000, 9_000))));
        r.sim.set_gears(true);
        r.sim.shift(2);
        r.to(secs(10));
        assert_eq!(r.view().gears, Some(Some(gears::GEARS / 2 + 2)), "shifted before the measure: from the middle");
        r.sim.set_plan(plan(course(5_000.0, 0.0, 0.0), None));
        r.sim.set_gears(true);
        r.to(secs(15));
        assert_eq!(r.view().gears, Some(Some(gears::GEARS / 2 + 2)), "the same gear on the new course");

        // A heavier road the trainer confirmed (an ANT+ trainer that takes
        // the weight): a gentler grade for the same power.
        let ride = |weight_g| {
            let mut r = Ride::on(FakeConfig::elite_avanti(85), plan(course(5_000.0, 0.0, 0.0), weight_g));
            r.sim.set_gears(true);
            r.to(secs(10));
            r.sim.shift(6);
            r.to(secs(30));
            *r.grades().last().unwrap()
        };
        let light = ride(Some((50_000, 9_000)));
        let heavy = ride(Some((120_000, 9_000)));
        assert!(light > heavy && heavy > 0, "{light} {heavy}");
    }

    /// The gears' grade by the road the trainer confirmed: its weight only
    /// once it took ours, its own Cw until it took ours; a speed heard more
    /// than `FLYWHEEL_HOLD` ago is not believed.
    #[test]
    fn the_gears_grade_follows_what_the_trainer_confirmed() {
        let c = course(5_000.0, 0.0, 0.0);
        let p = plan(c, Some((150_000, 9_000)));
        let at = Progress { distance_m: 100.0, speed_mps: 8.0, finished: false };
        let mut g = Gears::default();
        g.shift(6);
        g.second(Some(85), None);
        let mut sim = Sim::new(SimHandle::default());
        sim.flywheel = Some((8.0, secs(10)));
        sim.sent_grade = Some((123, secs(9)));
        let grade = |sim: &Sim, now| sim.gear_grade(Some(&g), &p, at, 100, now).unwrap();
        let expect = |mass_kg: f64, cw: f64| {
            let road = TrainerRoad { mass_kg, crr: 0.004, cw };
            let rho = air_density(100.0);
            Sim::hundredths(g.grade_pct(Some(8.0), road, |v| p.body.resistance_n(v, 0.0, rho) * v).unwrap())
        };
        // Nothing confirmed: the rider's own mass, the trainer's own Cw.
        assert_eq!(grade(&sim, secs(11)), expect(p.body.mass_kg, 0.51));
        sim.weight_done = true;
        assert_eq!(grade(&sim, secs(11)), expect(159.0, 0.51));
        sim.wind_ok = true;
        assert_eq!(grade(&sim, secs(11)), expect(159.0, f64::from(Sim::cw_hundredths(&p)) / 100.0));
        assert_ne!(expect(159.0, 0.51), expect(p.body.mass_kg, 0.51));
        assert_ne!(Sim::cw_hundredths(&p), 51, "the plan's Cw differs from the trainer's own");
        // Heard 3 s ago still; 3.25 s ago no more: the grade sent is held.
        assert_ne!(grade(&sim, secs(13)), 123);
        assert_eq!(grade(&sim, ms(13_250)), 123);
        sim.flywheel = None;
        assert_eq!(grade(&sim, secs(11)), 123);
        // Off, or measuring: none (the course's grade).
        assert_eq!(sim.gear_grade(None, &p, at, 100, secs(11)), None);
        assert_eq!(sim.gear_grade(Some(&Gears::default()), &p, at, 100, secs(11)), None);
    }

    /// The trainer lost while the pedals still tell the cadence: its last
    /// speed is not believed, the grade is held though the cadence moves.
    #[test]
    fn a_lost_trainer_holds_the_grade_while_the_pedals_go_on() {
        let mut cfg = FakeConfig::steady(85).with_drop(secs(30), secs(10));
        cfg.cadence = vec![(Duration::ZERO, 85), (secs(30), 100)];
        let log = Arc::new(Mutex::new(Log::default()));
        let mut fake = FakeTrainer::new(cfg);
        let pedals = fake.pedals(Vec::new(), Vec::new());
        let spy = Spy { inner: fake, now: Duration::ZERO, log: log.clone(), refuse_weight: false, owed: Vec::new(), next_own: 0 };
        let mut session = Session::new(Duration::ZERO, 0, SubSport::IndoorCycling, Box::new(spy), Some(Box::new(pedals)), None, None);
        let sim = SimHandle::default();
        sim.set_plan(plan(course(5_000.0, 0.0, 0.0), None));
        session.add_controller(Box::new(Sim::new(sim.clone())));
        session.set_shaper(Box::new(SimShaper::new(sim.clone())));
        let mut r = Ride { session, sim, log, q: 0 };
        r.sim.set_gears(true);
        r.to(secs(10));
        r.sim.shift(3);
        r.to(secs(30));
        let held = *r.grades().last().unwrap();
        r.to(secs(39));
        let in_drop: Vec<i16> =
            r.sent_between(secs(30), secs(39)).iter().filter_map(|c| if let Control::Grade { hundredths, .. } = c { Some(*hundredths) } else { None }).collect();
        assert!(!in_drop.is_empty() && in_drop.iter().all(|g| *g == held), "{held}: {in_drop:?}");
        // Back: the faster cadence counts again.
        r.to(secs(60));
        assert_ne!(*r.grades().last().unwrap(), held);
    }

    /// A trainer's speed unheard for a while is not believed: the grade
    /// last sent is held until it is heard again.
    #[test]
    fn an_unheard_flywheel_holds_the_grade() {
        let mut r = Ride::on(FakeConfig::steady(85).with_drop(secs(30), secs(10)), plan(course(5_000.0, 0.0, 0.0), None));
        r.sim.set_gears(true);
        r.to(secs(10));
        r.sim.shift(5);
        r.to(secs(30));
        let held = *r.grades().last().unwrap();
        assert!(held > 100, "{held}");
        r.to(secs(39));
        let in_drop: Vec<i16> =
            r.sent_between(secs(30), secs(39)).iter().filter_map(|c| if let Control::Grade { hundredths, .. } = c { Some(*hundredths) } else { None }).collect();
        assert!(in_drop.iter().all(|g| *g == held), "{in_drop:?}");
        r.to(secs(60));
        assert_eq!(r.view().state, SimState::Riding);
    }

    /// #367: each recorded second carries the rider's place on the course,
    /// its elevation, the speed and the distance, and the ride is virtual.
    #[test]
    fn each_second_records_where_the_rider_is_on_the_course() {
        let c = course(200.0, 2_000.0, 5.0);
        let mut r = Ride::on(FakeConfig::steady(85), plan(c.clone(), None));
        r.to(secs(90));
        let seconds = r.session.seconds().to_vec();
        assert!(seconds.len() >= 88);
        for s in &seconds {
            let d = f64::from(s.sample.distance_m.unwrap());
            let at = c.at(d, 0.0);
            assert!((s.sample.lat.unwrap() - at.lat).abs() < 1e-6, "{d}");
            assert_eq!(s.sample.lon, Some(at.lon));
            assert!((f64::from(s.sample.altitude_m.unwrap()) - at.elevation_m).abs() < 0.01);
        }
        let last = seconds.last().unwrap().sample;
        assert!((f64::from(last.distance_m.unwrap()) - r.view().distance_m).abs() < 0.01);
        assert!((f64::from(last.speed_mps.unwrap()) - r.view().speed_mps).abs() < 1e-3);
        assert_eq!(r.session.ride().sub_sport, SubSport::VirtualActivity);
        // A route without elevation records none.
        let flat = Course::from_fixes(&(0..=400).map(|i| Fix { lat: 45.0 + f64::from(i) * 5.0 / M_PER_DEG, lon: 7.0, elevation_m: None }).collect::<Vec<_>>()).unwrap();
        let mut r = Ride::on(FakeConfig::steady(85), plan(flat, None));
        r.to(secs(10));
        let s = r.session.seconds()[5].sample;
        assert!(s.lat.is_some() && s.altitude_m.is_none());
    }

    /// Through a real session and its journal: what the journal holds of a
    /// SIM ride is what the ride holds — the places, the distance, a virtual
    /// ride — so a ride recovered after a crash keeps its route (#367).
    #[test]
    fn the_journal_holds_the_route_the_ride_holds() {
        use crate::trainer::journal::{self, fixed, Journal};
        let vault = crate::test_support::ScratchDir::new("sim_journal");
        let journal = Journal::create(&vault, 1_794_420_000, SubSport::IndoorCycling, fixed(None)).unwrap();
        let path = journal.path().to_path_buf();
        let trainer = FakeTrainer::new(FakeConfig::steady(85));
        let mut session = Session::new(Duration::ZERO, 1_794_420_000, SubSport::IndoorCycling, Box::new(trainer), None, None, Some(journal));
        let sim = SimHandle::default();
        sim.set_plan(plan(course(100.0, 2_000.0, 4.0), None));
        session.add_controller(Box::new(Sim::new(sim.clone())));
        session.set_shaper(Box::new(SimShaper::new(sim.clone())));
        for q in 1..=240 {
            session.tick(ms(q * 250));
        }
        let ride = session.ride();
        let recovered = journal::read(&path, None).unwrap().ride();
        assert_eq!(recovered.sub_sport, SubSport::VirtualActivity);
        assert_eq!(recovered.samples.len(), ride.samples.len());
        assert!(recovered.samples.iter().all(|s| s.lat.is_some() && s.altitude_m.is_some()));
        // The same seconds; a place may come back a last digit off (JSON's
        // float reading: far under a millimetre).
        for (back, kept) in recovered.samples.iter().zip(&ride.samples) {
            let near = |a: Option<f64>, b: Option<f64>| (a.unwrap() - b.unwrap()).abs() < 1e-9;
            assert!(near(back.lat, kept.lat) && near(back.lon, kept.lon), "{back:?} vs {kept:?}");
            assert_eq!(Sample { lat: None, lon: None, ..*back }, Sample { lat: None, lon: None, ..*kept });
        }
    }

    /// A ride along a virtual world's course (#417), recovered from its
    /// journal and saved: on no real ground, so it waits for no place's name;
    /// and ridden again, it is such a course once more.
    #[test]
    fn a_ride_through_a_virtual_world_is_saved_as_one() {
        use crate::models::trackpoint::TrackGeometry;
        use crate::trainer::journal::{fixed, Journal};
        let saved = |sport: &str| {
            let n = 400;
            let along = |i: i32| f64::from(i) * 5.0 / M_PER_DEG;
            let geo = TrackGeometry {
                t: (0..=n).map(|i| Some(f64::from(i))).collect(),
                lat: (0..=n).map(|i| Some(-11.64 + along(i))).collect(),
                lon: vec![Some(166.95); n as usize + 1],
                altitude_m: vec![Some(20.0); n as usize + 1],
            };
            let course = Course::from_activity(sport, Some("Zwift"), &geo).unwrap();
            let vault = crate::test_support::ScratchDir::new("sim_virtual_world");
            let journal = Journal::create(&vault, 1_794_420_000, SubSport::IndoorCycling, fixed(None)).unwrap();
            let path = journal.path().to_path_buf();
            let trainer = FakeTrainer::new(FakeConfig::steady(85));
            let mut session = Session::new(Duration::ZERO, 1_794_420_000, SubSport::IndoorCycling, Box::new(trainer), None, None, Some(journal));
            let sim = SimHandle::default();
            sim.set_plan(plan(course, None));
            session.add_controller(Box::new(Sim::new(sim.clone())));
            session.set_shaper(Box::new(SimShaper::new(sim)));
            for q in 1..=480 {
                session.tick(ms(q * 250));
            }
            drop(session);
            let conn = crate::db::test_db();
            crate::trainer::ride::finish_journal(&conn, &vault, &path, None).unwrap();
            let id: String = conn.query_row("SELECT id FROM activity", [], |r| r.get(0)).unwrap();
            let (sport, device) = crate::db::activities::sport_and_device(&conn, &id).unwrap().unwrap();
            assert_eq!(sport, "virtual_ride");
            let unnamed = crate::db::activities::get_activities_without_location(&conn).unwrap().len();
            let again = crate::db::trackpoints::get_track_geometry(&conn, &id).unwrap();
            (unnamed, Course::from_activity(&sport, device.as_deref(), &again).unwrap().simulated())
        };
        assert_eq!(saved("virtual_ride"), (0, true));
        assert_eq!(saved("ride"), (1, false), "along a real route: named, and real again");
    }

    /// A new course over one under way, with no second off a course between
    /// them, goes on from the distance ridden: never back.
    #[test]
    fn a_new_course_mid_course_goes_on_from_the_distance_ridden() {
        let mut r = Ride::on(FakeConfig::steady(85), plan(course(3_000.0, 0.0, 0.0), None));
        r.to(secs(30));
        let before = r.session.seconds().last().unwrap().sample.distance_m.unwrap();
        r.sim.set_plan(plan(course(3_000.0, 0.0, 0.0), None));
        r.to(secs(60));
        let d: Vec<f32> = r.session.seconds().iter().map(|s| s.sample.distance_m.unwrap()).collect();
        assert!(d.windows(2).all(|w| w[1] >= w[0] && w[1] - w[0] < 25.0), "{d:?}");
        assert!(*d.last().unwrap() > before + 100.0);
    }

    /// The distance never jumps: riding free, then a course, then a second
    /// course, then free past its end, it only grows, a second at a time.
    #[test]
    fn the_distance_goes_on_through_a_course_and_after_it() {
        let mut r = Ride::on(FakeConfig::steady(85), plan(course(300.0, 0.0, 0.0), None));
        r.sim.clear(false);
        r.to(secs(20));
        r.sim.set_plan(plan(course(300.0, 0.0, 0.0), None));
        r.to(secs(80));
        assert!(r.sim.finished(), "the first course ridden");
        r.sim.set_plan(plan(course(250.0, 0.0, 0.0), None));
        r.to(secs(100));
        r.sim.clear(false);
        r.to(secs(130));
        let seconds = r.session.seconds();
        let d: Vec<f32> = seconds.iter().map(|s| s.sample.distance_m.unwrap()).collect();
        assert!(d.windows(2).all(|w| w[1] >= w[0] && w[1] - w[0] < 25.0), "{d:?}");
        // On a course: places; before and after it: none.
        assert!(seconds[5].sample.lat.is_none());
        assert!(seconds[40].sample.lat.is_some());
        assert!(seconds.last().unwrap().sample.lat.is_none());
        // The first course's 300 m are in the ride's distance.
        assert!(d[d.len() - 1] > 300.0, "{}", d[d.len() - 1]);
    }

    #[test]
    fn retries_wait_longer_and_longer_up_to_the_retry_interval() {
        assert_eq!(backoff(0), Duration::ZERO);
        assert_eq!(backoff(1), Duration::ZERO);
        assert_eq!(backoff(2), ms(500));
        assert_eq!(backoff(3), ms(1000));
        assert_eq!(backoff(40), RETRY);
    }
}
