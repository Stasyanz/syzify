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

use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::course::Course;
use super::link::{Control, ControlId, ControlOutcome, LinkEvent, Transport, TrainerLink};
use super::physics::{air_density, Body};
use super::journal::Second;
use super::session::{Controller, Moment, Shaper};
use crate::models::training::{SimLive, SimLiveState};

/// The time a trainer takes to change its brake (the Avanti: 5–9 s): the
/// grade it is sent is the one this far ahead at the rider's speed.
pub const LOOK_AHEAD_S: f64 = 5.0;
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

#[derive(Default)]
struct Shared {
    plan: Option<(u64, Arc<SimPlan>)>,
    difficulty: Option<u8>,
    view: Option<SimView>,
    progress: Progress,
    /// Without a course, let the brake go (nothing else will).
    let_go: bool,
}

/// What the runner and the screen hold of the controller.
#[derive(Clone, Default)]
pub struct SimHandle(Arc<Mutex<Shared>>);

impl SimHandle {
    /// Ride this course from its start.
    pub fn set_plan(&self, plan: SimPlan) {
        let mut s = self.lock();
        let next = s.plan.as_ref().map_or(1, |(n, _)| n + 1);
        s.plan = Some((next, Arc::new(plan)));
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
                LinkEvent::Lost { .. } => self.acked_grade = None,
                _ => {}
            }
        }
    }

    /// The grade the trainer should have, 0.01 %.
    fn grade_for_trainer(plan: &SimPlan, at: Progress, difficulty: u8) -> i16 {
        let ahead = (at.speed_mps * LOOK_AHEAD_S).min(MAX_LOOK_AHEAD_M);
        let grade = plan.course.at(at.distance_m, ahead).grade_pct * f64::from(difficulty) / 100.0;
        (grade * 100.0).round().clamp(f64::from(i16::MIN), f64::from(i16::MAX)) as i16
    }

    /// The control the trainer needs next, if any.
    fn wish(&self, moment: &Moment, plan: &SimPlan, at: Progress, difficulty: u8, transport: Option<Transport>) -> Option<Control> {
        let unsupported = moment.simulation == Some(false);
        if moment.paused || at.finished || unsupported {
            return (self.held && !self.released).then_some(Control::Release);
        }
        if !self.weight_done && moment.profile.takes_weight && transport == Some(Transport::Ant) {
            if let Some((rider_g, bike_g)) = plan.weight_g {
                return Some(Control::Weight { rider_g, bike_g });
            }
        }
        let crr_e5 = (plan.body.crr * 1e5).round() as u16;
        let grade = Sim::grade_for_trainer(plan, at, difficulty);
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
            let start = plan.course.at(0.0, 0.0).elevation_m;
            let cw = (plan.body.cda_m2 * air_density(start) * 100.0).round().clamp(1.0, 254.0) as u8;
            return Some(Control::Wind { cw_hundredths: cw });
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
        let Some((_, plan)) = self.plan.clone() else {
            // Cleared: a grade it held is let go when the runner said so.
            let let_go = self.handle.lock().let_go;
            if let_go && self.held && !self.released && self.in_flight.is_none() && moment.now >= self.not_before && self.due(Control::Release, moment) {
                self.send(Control::Release, moment, trainer);
            }
            return;
        };
        // The shaper moved the rider with each second recorded; a pause
        // stops them.
        let (at, difficulty) = {
            let mut shared = self.handle.lock();
            if moment.paused {
                shared.progress.speed_mps = 0.0;
            }
            (shared.progress, shared.difficulty.unwrap_or(DEFAULT_DIFFICULTY))
        };

        let transport = trainer.identity().map(|i| i.transport);
        if self.in_flight.is_none() && moment.now >= self.not_before {
            if let Some(wish) = self.wish(moment, &plan, at, difficulty, transport).filter(|&w| self.due(w, moment)) {
                self.send(wish, moment, trainer);
            }
        }

        let here = plan.course.at(at.distance_m, 0.0);
        let view = SimView {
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

    /// The screen's view of each state, the speed in km/h.
    #[test]
    fn the_screen_is_shown_every_state() {
        let view = |state| SimView {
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
        }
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
