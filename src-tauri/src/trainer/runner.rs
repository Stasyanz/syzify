//! The ride on a thread of its own: ticks the session four times a second
//! (it syncs the journal, so never on the async runtime), takes the
//! screen's orders between ticks and tells the screen what it sees.
//!
//! Everything the app around it provides — the vault, the import, the
//! window — comes through [`Host`], and time through [`Clock`], so a whole
//! ride, from pairing to the import, runs in a test against the fake
//! trainer in milliseconds.
//!
//! The end of a ride, finished or discarded, first lets the trainer go
//! (`Control::Release`, retried while the trainer answers but does not
//! confirm, within the profile's release budget), then drops the links,
//! then imports or throws the ride away.

use std::path::Path;
use std::sync::mpsc::{Receiver, Sender, TryRecvError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::erg::{Erg, ErgHandle, Workout};
use super::plugin_device::PluginDevice;
use crate::plugins::devices::Allowed;
use crate::plugins::device::Input;
use super::sim::{Sim, SimHandle, SimPlan, SimShaper};
use super::fit::{Ride, SubSport};
use super::journal::{Journal, Source};
use super::link::{Control, ControlId, ControlOutcome, LinkEvent, LinkFailure, SensorLink};
use super::session::{Session, Tick, PEDALS_HOLD};
use crate::error::CommandError;
use crate::import::power_curve::MAX_HOLD_S;
use crate::models::training::{FinishKind, LinkProblem, LinkState, LinkStatus, SimLive, TrainingFinish, TrainingLive, TrainingPhase};

/// How often the session is ticked.
pub const TICK: Duration = Duration::from_millis(250);
/// A value older than this is not shown (the ride holds the pedals as long).
const FRESH: Duration = Duration::from_secs(PEDALS_HOLD as u64);
/// Journal failures kept for the screen.
const WARNINGS: usize = 3;
/// The wall clock running ahead of the session's by more than this is a
/// sleep (`Instant` does not count it on macOS).
const SLEEP_SLACK: f64 = 5.0;
/// Between two tries to let the trainer go.
const RELEASE_RETRY: Duration = Duration::from_secs(1);

/// Session time, the wall clock, and waiting.
pub trait Clock {
    fn now(&self) -> Duration;
    fn wall_unix(&self) -> f64;
    fn sleep(&self, d: Duration);
}

/// The real one: session time from the session's start `Instant`.
pub struct SystemClock {
    epoch: Instant,
}

impl SystemClock {
    pub fn new(epoch: Instant) -> SystemClock {
        SystemClock { epoch }
    }
}

impl Clock for SystemClock {
    fn now(&self) -> Duration {
        self.epoch.elapsed()
    }
    fn wall_unix(&self) -> f64 {
        SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64())
    }
    fn sleep(&self, d: Duration) {
        std::thread::sleep(d);
    }
}

pub type Reply<T> = Sender<Result<T, CommandError>>;

/// What the screen asks for.
pub enum Order {
    /// Start the ride's clock.
    Begin(Reply<()>),
    Lap,
    Pause,
    Resume,
    /// ERG: hold these watts; None rides free.
    SetTarget(Option<u16>),
    /// ERG: follow this workout from the next second (from the start of
    /// the ride, set before it).
    SetWorkout(Workout),
    /// SIM: ride this course from its start (#365).
    SetSim(Box<SimPlan>),
    /// SIM: the share of the course's grade the trainer is sent, %.
    SetDifficulty(u8),
    /// SIM: no course any more; the brake is let go (#366).
    ClearSim,
    /// SIM: virtual gears on or off (#384).
    SetGears(bool),
    /// SIM: so many gears harder (negative: easier).
    Shift(i8),
    /// SIM: the course being ridden and its number, for the screen (#408).
    /// Only the plan's handle crosses: the screen's work on it is done off
    /// the ride's loop.
    SimPlan(Reply<Option<(u64, std::sync::Arc<SimPlan>)>>),
    /// A device plugin's device joins the session (#385); one of the same
    /// plugin and address already in it is replaced.
    AddDevice(Box<PluginDevice>),
    /// A plugin's devices leave the session (it was turned off, the user
    /// unpaired it): let go at once.
    RemoveDevices(String),
    /// A strap or pedals join the session (#430); the answer says why one
    /// may not, and the link is let go then.
    AddSensor(Source, Box<dyn SensorLink>, Reply<()>),
    /// A strap or pedals leave the session (#430); the answer says why they
    /// may not.
    RemoveSensor(Source, Reply<()>),
    /// End the ride, let the trainer go, import it.
    Finish(Reply<TrainingFinish>),
    /// End the ride, let the trainer go, throw it away.
    Discard(Reply<()>),
    /// Drop the links before a ride began.
    Leave(Reply<()>),
}

/// Whether a device of `role` may join the session (#430): a strap at any
/// time, pedals only before the ride (mid-ride its power would change its
/// source halfway), one of each, and never another trainer.
fn may_join(session: &Session, role: Source) -> Result<(), CommandError> {
    may_change(session, role)?;
    if session.roles().contains(&role) {
        return Err(CommandError::coded("training.roleTaken", "The session has that device already"));
    }
    Ok(())
}

/// Whether a device of `role` may join or leave the session now: a strap at
/// any time, pedals only before the ride, never the trainer.
fn may_change(session: &Session, role: Source) -> Result<(), CommandError> {
    if role == Source::Trainer {
        return Err(CommandError::coded("training.trainerFixed", "The trainer is not changed in a session: disconnect first"));
    }
    if role == Source::Pedals && session.riding() {
        return Err(CommandError::coded("training.pedalsInRide", "Power pedals are added or removed before the ride starts"));
    }
    Ok(())
}

/// What the app does for a ride.
pub trait Host {
    /// The ride begins: claim the vault, open the journal, keep the Mac
    /// awake. An error leaves the session pairing.
    fn begin(&mut self, start_unix: i64, sub_sport: SubSport) -> Result<Option<Journal>, CommandError>;
    /// The ride is over and the trainer let go: import it (and remove the
    /// journal).
    fn finish(&mut self, ride: &Ride, journal: Option<&Path>) -> Result<TrainingFinish, CommandError>;
    /// Throw the ride away.
    fn discard(&mut self, journal: Option<&Path>) -> Result<(), CommandError>;
    fn show(&mut self, live: &TrainingLive);
    /// The ride is over and the session goes on, its devices connected
    /// (#429): let go of the vault and the Mac until the next ride.
    fn rest(&mut self);
    /// The session is over, however it ended: let go of the vault and the
    /// Mac.
    fn done(&mut self);
    /// Whether the device plugin `plugin_id` may still run a device, with
    /// the manifest it joined with (it was not turned off, updated nor
    /// uninstalled, and its consent holds). Never waits on the vault: busy,
    /// it answers Unknown. Asked every 2 s, so a plugin turned off or updated
    /// may run its device that long more.
    fn plugin_still_allowed(&mut self, plugin_id: &str, manifest: &str) -> Allowed;
}

/// The times the ride's best average power is kept over, seconds (#551).
const PEAK_WINDOWS: [usize; 5] = [5, 60, 300, 1200, 3600];

/// The best average power of the ride so far over each of `PEAK_WINDOWS`,
/// kept up a second at a time, on the basis the saved activity's power
/// curve is drawn on (`import::power_curve`), so that the screen says what
/// the activity will: over elapsed time, from the first reading on; a second
/// without a reading takes the last one for up to `MAX_HOLD_S`, and is 0 W
/// beyond that, so a pause is in the window and can only bring an average
/// down.
#[derive(Default)]
struct Peaks {
    /// The watts of every second up to and with each, from the first reading.
    sum: Vec<u64>,
    /// The last reading: its second, and its watts.
    last: Option<(u32, u16)>,
    best: [Option<u16>; 5],
}

impl Peaks {
    fn add(&mut self, t: u32, watts: Option<u16>) {
        // 65535 W is what the ride's file writes for "no power" (`fit`): no reading here either.
        let Some(watts) = watts.filter(|&w| w != u16::MAX) else { return };
        if let Some((was, held)) = self.last {
            // A second told again, or out of its turn, is not another second.
            if t <= was {
                return;
            }
            for gap in was + 1..t {
                self.second(if (gap - was) as usize <= MAX_HOLD_S { held } else { 0 });
            }
        }
        self.second(watts);
        self.last = Some((t, watts));
    }

    /// One more second of the ride, at `watts`.
    fn second(&mut self, watts: u16) {
        let before = self.sum.last().copied().unwrap_or(0);
        self.sum.push(before + u64::from(watts));
        let n = self.sum.len();
        for (best, &window) in self.best.iter_mut().zip(&PEAK_WINDOWS) {
            if n >= window {
                let over = self.sum[n - 1] - n.checked_sub(window + 1).map_or(0, |before| self.sum[before]);
                let avg = (over as f64 / window as f64).round() as u16;
                *best = Some(best.map_or(avg, |b| b.max(avg)));
            }
        }
    }
}

/// How often the devices' plugins are checked, in ticks (2 s).
const DEVICE_CHECK_TICKS: u32 = 8;

/// The refusal to leave a ride that runs.
pub fn riding() -> CommandError {
    CommandError::coded("training.riding", "Finish or discard the ride first")
}

/// What the rest of the app hears while a ride runs: it holds the vault
/// and the trainer until it is finished or discarded.
pub fn ride_under_way() -> CommandError {
    CommandError::coded("training.rideUnderWay", "An indoor ride is under way: finish or discard it first")
}

/// The last value of one kind and when it came.
type Stamped<T> = Option<(T, Duration)>;

#[derive(Default, Clone, Copy)]
struct Latest {
    watts: Stamped<u16>,
    cadence: Stamped<u8>,
    heart_rate: Stamped<u8>,
    speed: Stamped<f32>,
}

/// What the screen is shown, kept up from the ticks.
struct View {
    links: Vec<LinkStatus>,
    latest: [Latest; 3],
    warnings: Vec<String>,
    /// Wall clock and session time at the ride's start.
    began: Option<(f64, Duration)>,
    watts_sum: u64,
    watts_n: u64,
    peaks: Peaks,
    counted: usize,
    erg: ErgHandle,
    sim: SimHandle,
    /// Letting go at the end: the last answer was a refusal.
    release_unconfirmed: bool,
}

fn slot(role: Source) -> usize {
    match role {
        Source::Trainer => 0,
        Source::Pedals => 1,
        Source::Strap => 2,
    }
}

fn problem_of(reason: &LinkFailure) -> (LinkProblem, Option<String>) {
    match reason {
        LinkFailure::PermissionDenied => (LinkProblem::PermissionDenied, None),
        LinkFailure::RadioOff => (LinkProblem::RadioOff, None),
        LinkFailure::AdapterGone => (LinkProblem::AdapterGone, None),
        LinkFailure::StickGone => (LinkProblem::StickGone, None),
        LinkFailure::StickBusy => (LinkProblem::StickBusy, None),
        LinkFailure::StickDenied => (LinkProblem::StickDenied, None),
        LinkFailure::Other(why) => (LinkProblem::Other, Some(why.clone())),
    }
}

impl View {
    /// The next ride's view: the links and their last values as they are,
    /// the ride's own numbers and warnings afresh.
    fn next_ride(self, erg: ErgHandle, sim: SimHandle) -> View {
        View { links: self.links, latest: self.latest, ..View::new(&[], erg, sim) }
    }

    fn new(roles: &[Source], erg: ErgHandle, sim: SimHandle) -> View {
        View {
            erg,
            sim,
            release_unconfirmed: false,
            links: roles
                .iter()
                .map(|&role| LinkStatus { role, state: LinkState::Searching, name: None, problem: None, detail: None })
                .collect(),
            latest: [Latest::default(); 3],
            warnings: Vec::new(),
            began: None,
            watts_sum: 0,
            watts_n: 0,
            peaks: Peaks::default(),
            counted: 0,
        }
    }

    fn warn(&mut self, warnings: Vec<String>) {
        for w in warnings {
            // A failing disk says the same every second: once is enough.
            if !self.warnings.contains(&w) {
                self.warnings.push(w);
            }
        }
        let extra = self.warnings.len().saturating_sub(WARNINGS);
        self.warnings.drain(..extra);
    }

    /// A device joins: its row is searching, in the roles' order.
    fn add_link(&mut self, role: Source) {
        let at = self.links.iter().take_while(|l| slot(l.role) < slot(role)).count();
        self.links.insert(at, LinkStatus { role, state: LinkState::Searching, name: None, problem: None, detail: None });
    }

    /// A device left: its row and its last values go.
    fn remove_link(&mut self, role: Source) {
        self.links.retain(|l| l.role != role);
        self.latest[slot(role)] = Latest::default();
    }

    fn link(&mut self, role: Source) -> Option<&mut LinkStatus> {
        self.links.iter_mut().find(|l| l.role == role)
    }

    fn absorb(&mut self, tick: Tick) {
        for (role, event) in tick.events {
            let Some(link) = self.link(role) else { continue };
            // The comings and goings of each device, for the log.
            match &event {
                LinkEvent::Connected { at } => eprintln!("[training] {role:?} connected at {:.1} s", at.as_secs_f32()),
                LinkEvent::Lost { at } => eprintln!("[training] {role:?} lost at {:.1} s", at.as_secs_f32()),
                LinkEvent::Back { at, outage } => eprintln!("[training] {role:?} back at {:.1} s, after {:.1} s", at.as_secs_f32(), outage.as_secs_f32()),
                LinkEvent::Failed { at, reason } => eprintln!("[training] {role:?} failed at {:.1} s: {reason:?}", at.as_secs_f32()),
                _ => {}
            }
            match event {
                LinkEvent::Connected { .. } | LinkEvent::Back { .. } => link.state = LinkState::Connected,
                LinkEvent::Lost { .. } => link.state = LinkState::Lost,
                LinkEvent::Failed { reason, .. } => {
                    let (problem, detail) = problem_of(&reason);
                    link.state = LinkState::Failed;
                    link.problem = Some(problem);
                    link.detail = detail;
                }
                LinkEvent::Identified { identity, .. } => {
                    link.name = identity.name.or(identity.model).or(link.name.take());
                }
                LinkEvent::Reading(r) => {
                    let l = &mut self.latest[slot(role)];
                    let at = r.at;
                    if let Some(w) = r.watts {
                        l.watts = Some((w, at));
                    }
                    if let Some(c) = r.cadence_rpm {
                        l.cadence = Some((c, at));
                    }
                    if let Some(h) = r.heart_rate {
                        l.heart_rate = Some((h, at));
                    }
                    if let Some(s) = r.speed_kmh {
                        l.speed = Some((s, at));
                    }
                }
                LinkEvent::Control { .. } => {}
            }
        }
        self.warn(tick.warnings);
    }

    fn connected(&self, role: Source) -> bool {
        self.state_of(role) == Some(LinkState::Connected)
    }

    fn state_of(&self, role: Source) -> Option<LinkState> {
        self.links.iter().find(|l| l.role == role).map(|l| l.state)
    }

    /// A value from `role` if it is fresh and its device connected.
    fn fresh<T: Copy>(&self, role: Source, now: Duration, pick: impl Fn(&Latest) -> Stamped<T>) -> Option<T> {
        if !self.connected(role) {
            return None;
        }
        pick(&self.latest[slot(role)]).filter(|&(_, at)| now.saturating_sub(at) <= FRESH).map(|(v, _)| v)
    }

    fn live(&mut self, session: &Session, phase: TrainingPhase, clock: &dyn Clock) -> TrainingLive {
        let now = clock.now();
        for s in &session.seconds()[self.counted..] {
            self.peaks.add(s.sample.t, s.sample.watts);
            if let Some(w) = s.sample.watts {
                self.watts_sum += u64::from(w);
                self.watts_n += 1;
            }
        }
        self.counted = session.seconds().len();
        let pedal_watts = self.fresh(Source::Pedals, now, |l| l.watts);
        let trainer_watts = self.fresh(Source::Trainer, now, |l| l.watts);
        let (watts, power_from) = match (pedal_watts, trainer_watts) {
            (Some(w), _) => (Some(w), Some(Source::Pedals)),
            (None, Some(w)) => (Some(w), Some(Source::Trainer)),
            _ => (None, None),
        };
        let cadence_rpm = self.fresh(Source::Pedals, now, |l| l.cadence).or(self.fresh(Source::Trainer, now, |l| l.cadence));
        let lap_began = session.lap_began();
        let slept = self.began.map_or(0.0, |(wall, at)| (clock.wall_unix() - wall) - now.saturating_sub(at).as_secs_f64());
        TrainingLive {
            phase,
            ride_s: session.seconds().len() as u32,
            lap_s: session.seconds().iter().rev().take_while(|s| s.sample.t >= lap_began).count() as u32,
            lap: session.laps() as u32,
            watts,
            power_from,
            trainer_watts,
            cadence_rpm,
            heart_rate: self.fresh(Source::Strap, now, |l| l.heart_rate),
            speed_kmh: self.fresh(Source::Trainer, now, |l| l.speed),
            distance_m: session.seconds().last().and_then(|s| s.sample.distance_m).unwrap_or(0.0),
            avg_watts: (self.watts_n > 0).then(|| (self.watts_sum as f64 / self.watts_n as f64).round() as u16),
            peak_w: self.peaks.best,
            profile: session.identified_profile().map(|p| p.name.to_string()),
            links: self.links.clone(),
            warnings: self.warnings.clone(),
            slept_s: if slept > SLEEP_SLACK { slept as u32 } else { 0 },
            release_unconfirmed: self.release_unconfirmed,
            // Letting go at the end is the runner's, as for ERG.
            sim: match phase {
                TrainingPhase::Finishing => None,
                _ => self.sim.view().map(SimLive::from),
            },
            // The runner fills them in: it holds the devices.
            devices: Vec::new(),
            erg: match phase {
                TrainingPhase::Pairing if session.target_power() == Some(false) => None,
                TrainingPhase::Pairing => self.erg.ready(),
                // Letting go at the end is the runner's, not ERG's.
                TrainingPhase::Finishing => None,
                _ => self.erg.view(),
            },
            // Said before the ride too, while another trainer can be picked.
            erg_unsupported: session.target_power() == Some(false),
            // ERG says nothing before the ride; the end is the runner's.
            power_match: self.erg.matching().filter(|_| phase != TrainingPhase::Finishing),
            workout: match phase {
                TrainingPhase::Finishing => None,
                _ => self.erg.workout_at(session.seconds().len() as u32),
            },
        }
    }
}

fn phase_of(session: &Session) -> TrainingPhase {
    match (session.riding(), session.paused()) {
        (false, _) => TrainingPhase::Pairing,
        (true, true) => TrainingPhase::Paused,
        (true, false) => TrainingPhase::Riding,
    }
}

/// Lets the trainer go before its link is dropped, within the profile's
/// release budget: asked until it confirms, again after an answer without
/// confirmation, and — a trainer lost for a moment keeps its brake — at
/// once when it is back. A trainer never heard, or gone for good, is not
/// waited for.
fn let_go(session: &mut Session, view: &mut View, clock: &dyn Clock, host: &mut dyn Host) {
    if matches!(view.state_of(Source::Trainer), None | Some(LinkState::Searching | LinkState::Failed)) {
        return;
    }
    let until = clock.now() + session.profile().release_budget;
    let mut asked: Option<ControlId> = None;
    let mut again_at = clock.now();
    while clock.now() < until {
        if asked.is_none() && clock.now() >= again_at && view.connected(Source::Trainer) {
            asked = Some(session.control(Control::Release));
        }
        let tick = session.tick(clock.now());
        let mut over = false;
        for (role, event) in &tick.events {
            match event {
                LinkEvent::Control { id, outcome, .. } if Some(*id) == asked => {
                    asked = None;
                    // Refused while connected: the trainer would not take
                    // it (BLE "not permitted": another app holds it). Late
                    // or unconfirmed answers are usual on some trainers.
                    view.release_unconfirmed = *outcome == ControlOutcome::Refused;
                    match outcome {
                        ControlOutcome::Acknowledged => over = true,
                        _ => again_at = clock.now() + RELEASE_RETRY,
                    }
                }
                LinkEvent::Back { .. } if *role == Source::Trainer => again_at = clock.now(),
                LinkEvent::Failed { .. } if *role == Source::Trainer => over = true,
                _ => {}
            }
        }
        view.absorb(tick);
        let live = view.live(session, TrainingPhase::Finishing, clock);
        host.show(&live);
        if over {
            return;
        }
        clock.sleep(TICK);
    }
}

/// Runs the session until it is finished, discarded or left, or the app
/// lets go of its orders (it quit: a ride's journal stays for next time).
pub fn run(mut session: Session, orders: Receiver<Order>, clock: &dyn Clock, host: &mut dyn Host) {
    let (mut erg, mut sim) = arm(&mut session);
    let mut view = View::new(&session.roles(), erg.clone(), sim.clone());
    // Device plugins' devices: dropped with the session, which lets them go.
    let mut devices: Vec<PluginDevice> = Vec::new();
    let mut ticks_to_check = DEVICE_CHECK_TICKS;
    // The course's end pauses the ride once; resuming after it rides on free.
    let mut paused_at_finish = false;
    loop {
        loop {
            let order = match orders.try_recv() {
                Ok(order) => order,
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    devices.clear();
                    host.done();
                    return;
                }
            };
            let now = clock.now();
            match order {
                Order::Begin(reply) => {
                    let result = if session.riding() {
                        Ok(())
                    } else {
                        let start_unix = clock.wall_unix().floor() as i64;
                        host.begin(start_unix, SubSport::IndoorCycling).map(|journal| {
                            let warnings = session.begin(clock.now(), start_unix, SubSport::IndoorCycling, journal);
                            view.began = Some((clock.wall_unix(), clock.now()));
                            view.warn(warnings);
                        })
                    };
                    let _ = reply.send(result);
                }
                Order::Lap => view.warn(session.lap(now)),
                // ERG and SIM never both drive the trainer: a target or a
                // workout ends the course, a course ends ERG.
                // ERG's target takes the trainer from the course's grade; a
                // workout that starts free takes nothing, so SIM lets go.
                Order::SetTarget(watts) => {
                    if watts.is_some() {
                        sim.clear(false);
                    }
                    erg.set_target(watts);
                }
                Order::SetWorkout(plan) => {
                    sim.clear(plan.steps.first().is_none_or(|s| s.free()));
                    erg.set_workout(plan);
                }
                Order::SetSim(plan) => {
                    erg.set_target(None);
                    sim.set_plan(*plan);
                    paused_at_finish = false;
                }
                Order::SetDifficulty(pct) => sim.set_difficulty(pct),
                Order::ClearSim => sim.clear(true),
                Order::SetGears(on) => sim.set_gears(on),
                Order::Shift(by) => sim.shift(by),
                Order::SimPlan(reply) => {
                    let _ = reply.send(Ok(sim.plan()));
                }
                // A device let go stops its plugin (up to a second): off the
                // ride's loop. One device per plugin: a new one replaces the
                // one it had (its card and its Forget are per plugin).
                Order::AddDevice(device) => {
                    let gone: Vec<PluginDevice> = devices.extract_if(.., |d| d.plugin_id == device.plugin_id).collect();
                    let_go_off_the_loop(gone);
                    devices.push(*device);
                }
                Order::RemoveDevices(plugin_id) => {
                    let gone: Vec<PluginDevice> = devices.extract_if(.., |d| d.plugin_id == plugin_id).collect();
                    let_go_off_the_loop(gone);
                }
                Order::AddSensor(role, link, reply) => {
                    let joined = may_join(&session, role);
                    if joined.is_ok() {
                        session.add_sensor(role, link);
                        view.add_link(role);
                    }
                    let _ = reply.send(joined);
                }
                Order::RemoveSensor(role, reply) => {
                    let left = may_change(&session, role);
                    if left.is_ok() {
                        session.remove_sensor(role);
                        view.remove_link(role);
                    }
                    let _ = reply.send(left);
                }
                Order::Pause => view.warn(session.pause(now)),
                Order::Resume => view.warn(session.resume(now)),
                Order::Leave(reply) => {
                    if session.riding() {
                        let _ = reply.send(Err(riding()));
                        continue;
                    }
                    drop(session);
                    devices.clear();
                    host.done();
                    let _ = reply.send(Ok(()));
                    return;
                }
                // The answer goes last: whoever waits for it finds the
                // session over and the vault free.
                // The ride ends, the session goes on with its devices
                // (#429). The answer goes last: whoever waits for it finds
                // the vault free and the screen pairing.
                // No ride under way (a quit just after the end asks again):
                // nothing to end, the trainer is not let go again.
                Order::Finish(reply) if !session.riding() => {
                    let _ = reply.send(Ok(TrainingFinish { kind: FinishKind::Empty, activity_id: None }));
                }
                Order::Discard(reply) if !session.riding() => {
                    let _ = reply.send(Ok(()));
                }
                Order::Finish(reply) => {
                    let (ride, journal, warnings) = session.end(now);
                    view.warn(warnings);
                    let_go(&mut session, &mut view, clock, host);
                    let result = host.finish(&ride, journal.as_deref());
                    (erg, sim, view) = next_ride(&mut session, view);
                    paused_at_finish = false;
                    rest(&session, &mut view, &devices, clock, host);
                    let _ = reply.send(result);
                }
                Order::Discard(reply) => {
                    let (_, journal, _) = session.end(now);
                    let_go(&mut session, &mut view, clock, host);
                    let result = host.discard(journal.as_deref());
                    (erg, sim, view) = next_ride(&mut session, view);
                    paused_at_finish = false;
                    rest(&session, &mut view, &devices, clock, host);
                    let _ = reply.send(result);
                }
            }
        }
        let tick = session.tick(clock.now());
        view.absorb(tick);
        // `pause` itself leaves a ride that is not riding, or paused, alone.
        if sim.finished() && !paused_at_finish {
            paused_at_finish = true;
            view.warn(session.pause(clock.now()));
        }
        // A device whose plugin may no longer run (turned off, updated,
        // uninstalled, its consent gone) is let go.
        ticks_to_check -= 1;
        if ticks_to_check == 0 {
            ticks_to_check = DEVICE_CHECK_TICKS;
            let gone: Vec<PluginDevice> = devices.extract_if(.., |d| host.plugin_still_allowed(&d.plugin_id, &d.manifest) == Allowed::No).collect();
            let_go_off_the_loop(gone);
        }
        // Device inputs shift the virtual gears, while a SIM ride has them.
        let gears = sim.view().is_some_and(|v| v.gears.is_some());
        for device in devices.iter_mut() {
            for input in device.poll() {
                let Input::Shift(by) = input;
                if gears {
                    sim.shift(by);
                }
                device.shifted(gears);
            }
        }
        let mut live = view.live(&session, phase_of(&session), clock);
        live.devices = devices.iter().map(PluginDevice::live).collect();
        host.show(&live);
        clock.sleep(TICK);
    }
}

/// The ride's controllers, ERG and SIM, new on `session`, and their handles.
fn arm(session: &mut Session) -> (ErgHandle, SimHandle) {
    let erg = ErgHandle::default();
    session.add_controller(Box::new(Erg::new(erg.clone())));
    let sim = SimHandle::default();
    session.add_controller(Box::new(Sim::new(sim.clone())));
    session.set_shaper(Box::new(SimShaper::new(sim.clone())));
    (erg, sim)
}

/// The session ready for the next ride, with the same links (#429).
fn next_ride(session: &mut Session, view: View) -> (ErgHandle, SimHandle, View) {
    session.next_ride();
    let (erg, sim) = arm(session);
    let view = view.next_ride(erg.clone(), sim.clone());
    (erg, sim, view)
}

/// Between rides: the screen is shown the session pairing again before the
/// host lets go of the vault, so a quit waiting for the ride finds none.
fn rest(session: &Session, view: &mut View, devices: &[PluginDevice], clock: &dyn Clock, host: &mut dyn Host) {
    let mut live = view.live(session, phase_of(session), clock);
    live.devices = devices.iter().map(PluginDevice::live).collect();
    host.show(&live);
    host.rest();
}

/// Devices replaced or removed mid-ride: their plugins stop (each up to a
/// second) on a thread of their own, not the ride's.
fn let_go_off_the_loop(gone: Vec<PluginDevice>) {
    if !gone.is_empty() {
        std::thread::spawn(move || drop(gone));
    }
}

/// Time for tests: every sleep moves it on at once, and it can be stopped
/// at a moment so a test can act there.
#[cfg(test)]
pub mod test_clock {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    /// Session time in milliseconds; the wall clock is `START` plus it and
    /// any sleep the test adds.
    #[derive(Clone, Default)]
    pub struct StepClock {
        pub ms: Arc<AtomicU64>,
        /// Seconds the "Mac slept": the wall clock moves, session time not.
        pub slept: Arc<AtomicU64>,
        /// Sleeps end here until the test moves it (u64::MAX: never stop).
        pub stop_at: Arc<AtomicU64>,
    }

    pub const START: f64 = 1_794_420_000.0;

    impl StepClock {
        pub fn new() -> StepClock {
            let c = StepClock::default();
            c.stop_at.store(u64::MAX, Ordering::SeqCst);
            c
        }
    }

    impl Clock for StepClock {
        fn now(&self) -> Duration {
            Duration::from_millis(self.ms.load(Ordering::SeqCst))
        }
        fn wall_unix(&self) -> f64 {
            START + self.ms.load(Ordering::SeqCst) as f64 / 1000.0 + self.slept.load(Ordering::SeqCst) as f64
        }
        fn sleep(&self, d: Duration) {
            let next = self.ms.load(Ordering::SeqCst) + d.as_millis() as u64;
            if next > self.stop_at.load(Ordering::SeqCst) {
                // Held: let the other thread act, without moving time.
                std::thread::sleep(Duration::from_micros(200));
                return;
            }
            self.ms.store(next, Ordering::SeqCst);
            // Let the other thread see each step.
            std::thread::yield_now();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_clock::{StepClock, START};
    use super::*;
    use crate::test_support::ScratchDir;
    use crate::trainer::fake::{FakeConfig, FakeTrainer};
    use crate::trainer::journal::{self, fixed};
    use crate::trainer::link::{ControlId, Identity, Reading, SensorLink, TrainerLink, Transport};
    use crate::trainer::profile::TrainerProfile;
    use std::path::PathBuf;
    use std::sync::atomic::Ordering;
    use std::sync::mpsc::channel;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct Seen {
        last: Option<TrainingLive>,
        /// The last thing shown while the ride ended (letting the trainer go).
        ending: Option<TrainingLive>,
        /// How many times the screen was shown something.
        shows: u64,
        /// Each phase once, in the order they came.
        phases: Vec<TrainingPhase>,
        finished: Vec<Ride>,
        calls: Vec<&'static str>,
        /// Device plugins no longer allowed, and ones the vault cannot tell
        /// about.
        disallowed: Vec<String>,
        unknown: Vec<String>,
    }

    /// A host that writes the journal into a scratch vault and records
    /// what it was asked.
    struct Recording {
        vault: PathBuf,
        seen: Arc<Mutex<Seen>>,
        refuse_begin: bool,
    }

    impl Host for Recording {
        fn begin(&mut self, start_unix: i64, sub_sport: SubSport) -> Result<Option<Journal>, CommandError> {
            self.seen.lock().unwrap().calls.push("begin");
            if self.refuse_begin {
                return Err(CommandError::coded("vault.busy", "Another vault operation is already in progress"));
            }
            Ok(Some(Journal::create(&self.vault, start_unix, sub_sport, fixed(None))?))
        }
        fn finish(&mut self, ride: &Ride, journal: Option<&Path>) -> Result<TrainingFinish, CommandError> {
            let mut seen = self.seen.lock().unwrap();
            seen.calls.push("finish");
            seen.finished.push(ride.clone());
            if let Some(p) = journal {
                journal::discard(p)?;
            }
            Ok(TrainingFinish { kind: FinishKind::Imported, activity_id: Some("new".into()) })
        }
        fn discard(&mut self, journal: Option<&Path>) -> Result<(), CommandError> {
            self.seen.lock().unwrap().calls.push("discard");
            if let Some(p) = journal {
                journal::discard(p)?;
            }
            Ok(())
        }
        fn show(&mut self, live: &TrainingLive) {
            let mut seen = self.seen.lock().unwrap();
            if seen.phases.last() != Some(&live.phase) {
                seen.phases.push(live.phase);
            }
            if live.phase == TrainingPhase::Finishing {
                seen.ending = Some(live.clone());
            }
            seen.last = Some(live.clone());
            seen.shows += 1;
        }
        /// Named for what the screen was shown first: a quit waiting for
        /// the ride must find it pairing once the vault is free.
        fn rest(&mut self) {
            let mut seen = self.seen.lock().unwrap();
            let shown = seen.last.as_ref().map(|l| l.phase);
            seen.calls.push(if shown == Some(TrainingPhase::Pairing) { "rest" } else { "rest, the ride still shown" });
        }
        fn done(&mut self) {
            self.seen.lock().unwrap().calls.push("done");
        }
        /// As the vault would: the probe plugins' manifest is "<id> manifest".
        fn plugin_still_allowed(&mut self, plugin_id: &str, manifest: &str) -> Allowed {
            let seen = self.seen.lock().unwrap();
            if seen.unknown.iter().any(|d| d == plugin_id) {
                Allowed::Unknown
            } else if seen.disallowed.iter().any(|d| d == plugin_id) || manifest != format!("{plugin_id} manifest") {
                Allowed::No
            } else {
                Allowed::Yes
            }
        }
    }

    /// A session running on its thread with time under the test's hand.
    struct Running {
        clock: StepClock,
        orders: Option<Sender<Order>>,
        seen: Arc<Mutex<Seen>>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl Running {
        fn start(session: Session, vault: &Path, refuse_begin: bool) -> Running {
            let clock = StepClock::new();
            clock.stop_at.store(0, Ordering::SeqCst);
            let (orders, rx) = channel();
            let seen = Arc::new(Mutex::new(Seen::default()));
            let mut host = Recording { vault: vault.to_path_buf(), seen: seen.clone(), refuse_begin };
            let c = clock.clone();
            let thread = std::thread::spawn(move || run(session, rx, &c, &mut host));
            Running { clock, orders: Some(orders), seen, thread: Some(thread) }
        }

        /// Lets session time run to `ms` and waits until it is there and
        /// shown.
        fn run_to(&self, ms: u64) {
            self.clock.stop_at.store(ms, Ordering::SeqCst);
            while self.clock.ms.load(Ordering::SeqCst) + TICK.as_millis() as u64 <= ms {
                std::thread::yield_now();
            }
            // Two more rounds, so what that moment brought (and the orders
            // sent before) is shown.
            let shows = || self.seen.lock().unwrap().shows;
            let before = shows();
            while shows() < before + 2 {
                std::thread::yield_now();
            }
        }

        fn free(&self) {
            self.clock.stop_at.store(u64::MAX, Ordering::SeqCst);
        }

        fn last(&self) -> TrainingLive {
            self.seen.lock().unwrap().last.clone().expect("shown")
        }

        fn tell(&self, order: Order) {
            self.orders.as_ref().unwrap().send(order).unwrap();
        }

        fn ask<T>(&self, order: impl FnOnce(Reply<T>) -> Order) -> Result<T, CommandError> {
            let (tx, rx) = channel();
            self.tell(order(tx));
            rx.recv().unwrap()
        }

        /// Ends the session, the devices let go (a ride ended keeps them,
        /// #429); returns what it did.
        fn leave(self) -> Seen {
            self.ask(Order::Leave).unwrap();
            self.join()
        }

        /// Waits for the thread to end; returns what it did.
        fn join(mut self) -> Seen {
            self.thread.take().unwrap().join().unwrap();
            std::mem::take(&mut *self.seen.lock().unwrap())
        }
    }

    fn avanti() -> Box<FakeTrainer> {
        Box::new(FakeTrainer::new(FakeConfig::elite_avanti(80)))
    }

    /// Pedals at 200 W and 90 rpm once a second; silent from 100 to 110 s.
    struct Pedals(u64);
    impl SensorLink for Pedals {
        fn identity(&self) -> Option<&Identity> {
            None
        }
        fn poll(&mut self, now: Duration) -> Vec<LinkEvent> {
            let mut out = Vec::new();
            if self.0 == 0 {
                out.push(LinkEvent::Connected { at: Duration::ZERO });
                out.push(LinkEvent::Identified {
                    at: Duration::ZERO,
                    identity: Identity { name: Some("ASSIOMA".into()), ..Identity::new(Transport::Ble) },
                });
            }
            while self.0 * 1000 <= now.as_millis() as u64 {
                if !(100..110).contains(&self.0) {
                    let at = Duration::from_secs(self.0);
                    out.push(LinkEvent::Reading(Reading { at, watts: Some(200), cadence_rpm: Some(90), ..Reading::default() }));
                }
                self.0 += 1;
            }
            out
        }
    }

    fn join(r: &Running, role: Source, link: impl SensorLink + 'static) -> Result<(), CommandError> {
        r.ask(|tx| Order::AddSensor(role, Box::new(link), tx))
    }

    /// Before the ride a strap and pedals join, one of each and never a
    /// trainer (#430); their rows come in the roles' order, whichever joined
    /// first, and they stay for the next ride.
    #[test]
    fn a_strap_and_pedals_join_before_the_ride() {
        let vault = ScratchDir::new("runner_join");
        let r = Running::start(Session::pairing(avanti(), None, None), &vault, false);
        r.run_to(2_000);
        join(&r, Source::Strap, Strap(0)).unwrap();
        join(&r, Source::Pedals, Pedals(0)).unwrap();
        assert_eq!(join(&r, Source::Pedals, Pedals(2)).unwrap_err().code, Some("training.roleTaken"));
        assert_eq!(join(&r, Source::Trainer, Strap(2)).unwrap_err().code, Some("training.trainerFixed"));
        r.run_to(4_000);
        let roles: Vec<(Source, LinkState)> = r.last().links.iter().map(|l| (l.role, l.state)).collect();
        let connected = LinkState::Connected;
        assert_eq!(roles, vec![(Source::Trainer, connected), (Source::Pedals, connected), (Source::Strap, connected)]);
        r.ask(Order::Begin).unwrap();
        r.run_to(10_000);
        r.free();
        r.ask(Order::Finish).unwrap();
        assert_eq!(join(&r, Source::Strap, Strap(0)).unwrap_err().code, Some("training.roleTaken"), "kept for the next ride");
        let seen = r.leave();
        let ride = &seen.finished[0];
        assert_eq!((ride.samples[5].watts, ride.samples[5].heart_rate), (Some(200), Some(131)));
    }

    /// A strap that does not work is removed in the ride and another joins
    /// (#430); pedals are removed only before it, the trainer never.
    #[test]
    fn a_strap_is_removed_in_the_ride_and_another_joins() {
        let vault = ScratchDir::new("runner_remove");
        let r = Running::start(Session::pairing(avanti(), Some(Box::new(Pedals(0))), Some(Box::new(Denied))), &vault, false);
        r.run_to(2_000);
        r.ask(Order::Begin).unwrap();
        r.run_to(10_000);
        let remove = |role| r.ask(|tx| Order::RemoveSensor(role, tx));
        assert_eq!(remove(Source::Trainer).unwrap_err().code, Some("training.trainerFixed"));
        assert_eq!(remove(Source::Pedals).unwrap_err().code, Some("training.pedalsInRide"));
        remove(Source::Strap).unwrap();
        remove(Source::Strap).unwrap();
        r.run_to(11_000);
        let shown: Vec<Source> = r.last().links.iter().map(|l| l.role).collect();
        assert_eq!(shown, vec![Source::Trainer, Source::Pedals]);
        let sure = r.last();
        join(&r, Source::Strap, Strap(sure.ride_s as u64 + 4)).unwrap();
        r.run_to(30_000);
        r.free();
        r.ask(Order::Finish).unwrap();
        remove(Source::Pedals).unwrap();
        // Shown on the next rounds: the order is answered before.
        let shows = r.seen.lock().unwrap().shows;
        while r.seen.lock().unwrap().shows < shows + 2 {
            std::thread::yield_now();
        }
        let shown: Vec<Source> = r.last().links.iter().map(|l| l.role).collect();
        assert_eq!(shown, vec![Source::Trainer, Source::Strap], "pedals go before the next ride");
        let seen = r.leave();
        let ride = &seen.finished[0];
        assert!(ride.samples[..8].iter().all(|s| s.heart_rate.is_none()), "the strap that did not work");
        assert_eq!(ride.samples[20].heart_rate, Some(131), "the one that joined");
    }

    /// In a ride a strap joins, pedals do not: the ride's power would change
    /// its source halfway. The strap gives heart rate from then on.
    #[test]
    fn a_strap_joins_a_ride_under_way_and_pedals_do_not() {
        let vault = ScratchDir::new("runner_join_ride");
        let r = Running::start(Session::pairing(avanti(), None, None), &vault, false);
        r.run_to(2_000);
        r.ask(Order::Begin).unwrap();
        r.run_to(20_000);
        assert_eq!(join(&r, Source::Pedals, Pedals(5)).unwrap_err().code, Some("training.pedalsInRide"));
        r.run_to(21_000);
        assert_eq!(r.last().links.len(), 1, "no row for a device refused");
        let sure = r.last();
        assert_eq!(sure.phase, TrainingPhase::Riding);
        join(&r, Source::Strap, Strap(sure.ride_s as u64 + 4)).unwrap();
        r.run_to(40_000);
        let shown: Vec<Source> = r.last().links.iter().map(|l| l.role).collect();
        assert_eq!(shown, vec![Source::Trainer, Source::Strap]);
        r.free();
        r.ask(Order::Finish).unwrap();
        join(&r, Source::Pedals, Pedals(0)).unwrap();
        let seen = r.leave();
        let ride = &seen.finished[0];
        let joined = ride.samples.iter().position(|s| s.heart_rate.is_some()).expect("a heart rate");
        assert!(joined >= 15, "nothing before the strap: from {joined} s");
        assert!(ride.samples[joined..ride.samples.len() - 2].iter().all(|s| s.heart_rate == Some(131)));
    }

    /// A strap that cannot get the radio.
    struct Denied;
    impl SensorLink for Denied {
        fn identity(&self) -> Option<&Identity> {
            None
        }
        fn poll(&mut self, now: Duration) -> Vec<LinkEvent> {
            vec![LinkEvent::Failed { at: now, reason: LinkFailure::PermissionDenied }]
        }
    }

    /// The best power over a time is the best of its windows: a second without
    /// a reading takes the last one for up to ten seconds, and is 0 W beyond,
    /// so a pause is in a window and brings its average down.
    #[test]
    fn the_best_power_is_kept_over_each_time_as_the_saved_activity_will_have_it() {
        let mut peaks = Peaks::default();
        // No reading yet: nothing to count from.
        peaks.add(0, None);
        for (t, watts) in [(1, Some(100)), (2, Some(100)), (3, None), (4, Some(300))] {
            peaks.add(t, watts);
        }
        assert_eq!(peaks.best, [None; 5], "four seconds are not five");
        peaks.add(5, Some(300));
        assert_eq!(peaks.best[0], Some(180), "the second without a reading took the last one: 900 W·s over 5 s");
        peaks.add(6, Some(400));
        assert_eq!(peaks.best[0], Some(240), "the window moved on: 1200 over 5");
        peaks.add(7, Some(0));
        assert_eq!(peaks.best[0], Some(240), "a worse window changes nothing");
        peaks.add(8, Some(503));
        assert_eq!(peaks.best[0], Some(301), "300.6 W is 301, not 300");
        // A second told again, or out of its turn, is not another second.
        peaks.add(8, Some(2_000));
        peaks.add(3, Some(2_000));
        assert_eq!(peaks.best[0], Some(301));
        // Readings lost for nine seconds: the last one stands for them.
        peaks.add(18, Some(503));
        assert_eq!(peaks.best[0], Some(503));
        // What the ride's file writes as "no power" is no reading here either.
        peaks.add(19, Some(u16::MAX));
        assert_eq!(peaks.best[0], Some(503));

        // A pause is in the window, as 0 W past the ten seconds a reading is held for: it brings an average down
        // and breaks no window.
        let mut paused = Peaks::default();
        for t in 0..60 {
            paused.add(t, Some(300));
        }
        assert_eq!(paused.best, [Some(300), Some(300), None, None, None]);
        for t in 120..180 {
            paused.add(t, Some(if t == 120 { 300 } else { 400 }));
        }
        assert_eq!(paused.best[1], Some(398), "the last minute: 300 and 59 × 400");
        for t in 180..300 {
            paused.add(t, Some(400));
        }
        assert_eq!(paused.best[2], Some(310), "five minutes with the pause in them: 70 s at 300, 50 s at 0, 300, 179 s at 400");
    }

    /// What the screen says is what the saved activity's power curve will say
    /// (#551): the live count and the import's (`compute_power_curve`) on the
    /// same seconds, as a session records them (`t` rising, a pause a gap)
    /// and the ride's file keeps them. Rides of every shape: long pauses,
    /// readings lost for a second to twelve about the ten a reading is held
    /// for, seconds without power, seconds at 0 W, changes of effort.
    #[test]
    fn the_best_power_on_the_screen_is_the_saved_activitys_power_curve() {
        struct Rng(u64);
        impl Rng {
            fn below(&mut self, n: u64) -> u64 {
                self.0 ^= self.0 << 13;
                self.0 ^= self.0 >> 7;
                self.0 ^= self.0 << 17;
                self.0 % n
            }
        }
        let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
        let mut compared = 0;
        for ride in 0..200 {
            let mut seconds: Vec<(u32, Option<u16>)> = Vec::new();
            let mut t = rng.below(30) as u32;
            let mut level = 200;
            for _ in 0..1 + rng.below(8_000) {
                t += match rng.below(1_000) {
                    0..=3 => 1 + rng.below(4_000) as u32,
                    4..=15 => 1 + rng.below(12) as u32,
                    _ => 0,
                };
                level = if rng.below(50) == 0 { rng.below(1_200) } else { level };
                let watts = match rng.below(20) {
                    0 => None,
                    1 => Some(0),
                    _ => Some((level + 1 + rng.below(60)) as u16),
                };
                seconds.push((t, watts));
                t += 1;
            }
            let mut peaks = Peaks::default();
            seconds.iter().for_each(|&(t, watts)| peaks.add(t, watts));
            let times: Vec<Option<f64>> = seconds.iter().map(|&(t, _)| Some(1_700_000_000.0 + f64::from(t))).collect();
            let power: Vec<Option<i32>> = seconds.iter().map(|&(_, watts)| watts.map(i32::from)).collect();
            let curve = crate::import::power_curve::compute_power_curve(&times, &power);
            for (best, &window) in peaks.best.iter().zip(&PEAK_WINDOWS) {
                let saved = curve.iter().find(|p| p.window_s == window as i64).map(|p| p.watts.round() as u16);
                assert_eq!(*best, saved, "ride {ride}, {window} s");
                compared += usize::from(saved.is_some());
            }
        }
        assert!(compared > 400, "{compared}");
    }

    #[test]
    fn a_ride_from_pairing_to_the_import() {
        let vault = ScratchDir::new("runner_ride");
        assert!(Denied.identity().is_none() && Pedals(0).identity().is_none());
        let session = Session::pairing(avanti(), Some(Box::new(Pedals(0))), Some(Box::new(Denied)));
        let r = Running::start(session, &vault, false);

        r.run_to(10_000);
        let pairing = r.last();
        assert_eq!(pairing.phase, TrainingPhase::Pairing);
        assert_eq!((pairing.watts, pairing.power_from), (Some(200), Some(Source::Pedals)), "readings show while pairing");
        assert!(pairing.trainer_watts.is_some_and(|w| w > 150), "{pairing:?}");
        assert_eq!(pairing.cadence_rpm, Some(90));
        assert!(pairing.speed_kmh.is_some());
        assert_eq!((pairing.ride_s, pairing.lap, pairing.avg_watts), (0, 1, None));
        assert_eq!(pairing.profile.as_deref(), Some("Elite Avanti"));
        let states: Vec<(Source, LinkState)> = pairing.links.iter().map(|l| (l.role, l.state)).collect();
        assert_eq!(
            states,
            vec![(Source::Trainer, LinkState::Connected), (Source::Pedals, LinkState::Connected), (Source::Strap, LinkState::Failed)]
        );
        assert_eq!(pairing.links[1].name.as_deref(), Some("ASSIOMA"));
        assert_eq!(pairing.links[2].problem, Some(LinkProblem::PermissionDenied));
        assert_eq!(pairing.heart_rate, None);

        r.ask(Order::Begin).unwrap();
        r.ask(Order::Begin).unwrap(); // again: the ride runs already
        assert_eq!(r.ask(Order::Leave).unwrap_err().code, Some("training.riding"));
        r.run_to(70_000);
        let riding = r.last();
        assert_eq!((riding.phase, riding.ride_s), (TrainingPhase::Riding, 60));
        assert_eq!(riding.avg_watts, Some(200));
        // A minute ridden: the best 5 s (they hold the one second pushed harder) and the best minute are known, the longer ones not yet.
        assert_eq!(pairing.peak_w, [None; 5]);
        assert_eq!(riding.peak_w, [Some(205), Some(200), None, None, None]);
        assert!(riding.distance_m > 400.0, "{}", riding.distance_m);

        r.run_to(105_000);
        assert_eq!(r.last().power_from, Some(Source::Trainer), "the pedals went quiet at 100 s");

        r.run_to(120_000);
        r.tell(Order::Lap);
        r.run_to(150_000);
        let lap = r.last();
        assert_eq!((lap.lap, lap.lap_s, lap.ride_s), (2, 30, 140));

        r.tell(Order::Pause);
        r.run_to(200_000);
        let paused = r.last();
        assert_eq!((paused.phase, paused.ride_s), (TrainingPhase::Paused, 141), "second 140 was ridden to its end");
        r.tell(Order::Resume);
        r.clock.slept.store(30, Ordering::SeqCst); // the lid was shut
        r.run_to(260_000);
        let resumed = r.last();
        assert_eq!((resumed.phase, resumed.ride_s), (TrainingPhase::Riding, 141 + 60));
        assert_eq!(resumed.slept_s, 30);

        r.free();
        let finished = r.ask(Order::Finish).unwrap();
        assert_eq!(finished, TrainingFinish { kind: FinishKind::Imported, activity_id: Some("new".into()) });
        assert_eq!(r.seen.lock().unwrap().calls, vec!["begin", "finish", "rest"], "the vault let go before the answer");
        let seen = r.leave();
        assert_eq!(seen.calls, vec!["begin", "finish", "rest", "done"]);
        assert!(seen.ending.as_ref().is_some_and(|l| !l.release_unconfirmed), "the Avanti confirmed letting go");
        assert_eq!(
            seen.phases,
            vec![
                TrainingPhase::Pairing,
                TrainingPhase::Riding,
                TrainingPhase::Paused,
                TrainingPhase::Riding,
                TrainingPhase::Finishing,
                TrainingPhase::Pairing
            ]
        );
        let ride = &seen.finished[0];
        assert_eq!(ride.pauses, vec![(141, 190)]);
        assert_eq!(ride.start_unix, (START + 10.0) as i64);
        assert_eq!(ride.lap_starts, vec![110]);
        assert!(ride.samples.len() >= 201);
        assert!(journal::pending(&vault).is_empty());
    }

    /// A ride's end keeps the session and its devices (#429): the next ride
    /// starts from nothing, with the links as they were, and is recorded
    /// on its own.
    #[test]
    fn the_next_ride_keeps_the_devices_and_starts_afresh() {
        let vault = ScratchDir::new("runner_next_ride");
        let mut inner = FakeTrainer::new(FakeConfig::elite_avanti(80));
        let pedals = inner.pedals(Vec::new(), Vec::new());
        let sent = Arc::new(Mutex::new(Vec::new()));
        let trainer = Box::new(Logged { inner, now: Duration::ZERO, sent: sent.clone() });
        let r = Running::start(Session::pairing(trainer, Some(Box::new(pedals)), None), &vault, false);
        r.run_to(3_000);
        r.ask(Order::Begin).unwrap();
        r.tell(Order::SetTarget(Some(150)));
        r.run_to(30_000);
        r.tell(Order::Lap);
        r.run_to(40_000);
        r.tell(Order::Pause);
        r.run_to(45_000);
        let links = r.last().links;
        r.free();
        r.ask(Order::Finish).unwrap();

        let next = r.last();
        assert_eq!((next.phase, next.ride_s, next.lap, next.avg_watts, next.erg), (TrainingPhase::Pairing, 0, 1, None, None));
        assert!(next.links.iter().all(|l| l.state == LinkState::Connected), "{:?}", next.links);
        assert_eq!(next.links, links, "the links as they were");
        assert_eq!(next.profile.as_deref(), Some("Elite Avanti"));
        assert!(journal::pending(&vault).is_empty());

        let at = r.clock.ms.load(Ordering::SeqCst);
        r.run_to(at + 2_000);
        assert!(r.last().watts.is_some(), "the pedals still heard");
        r.ask(Order::Begin).unwrap();
        r.run_to(at + 22_000);
        let riding = r.last();
        assert_eq!((riding.phase, riding.lap), (TrainingPhase::Riding, 1));
        assert!((19..=21).contains(&riding.ride_s), "{}", riding.ride_s);
        assert_eq!(journal::pending(&vault).len(), 1, "a journal of its own");
        // The last ride's ERG holds nothing in this one: its controllers went.
        let next_began = Duration::from_millis(at + 2_000);
        let held = sent.lock().unwrap().iter().filter(|(t, c)| *t >= next_began && matches!(c, Control::TargetPower(_))).count();
        assert_eq!(held, 0, "no target sent in the next ride");
        assert!(sent.lock().unwrap().iter().any(|(t, c)| *t < next_began && *c == Control::TargetPower(150)), "it was in the first");
        r.free();
        r.ask(Order::Finish).unwrap();

        let seen = r.leave();
        assert_eq!(seen.calls, vec!["begin", "finish", "rest", "begin", "finish", "rest", "done"]);
        let (first, second) = (&seen.finished[0], &seen.finished[1]);
        // The first ran from 3 s to 45 s of the session. The clock stops up
        // to a tick short of where it is held, and `at` is read as it runs
        // free, maybe right at 45 s: 42 s apart is all that is sure.
        assert!(second.start_unix >= first.start_unix + 42, "{} then {}", first.start_unix, second.start_unix);
        assert!((20..=23).contains(&second.samples.len()), "none of the first ride's: {}", second.samples.len());
        assert_eq!((second.lap_starts.len(), second.pauses.len()), (0, 0));
        assert_eq!(second.devices.len(), first.devices.len(), "the devices are written into the next ride too");
        assert!(second.samples.iter().skip(2).all(|s| s.watts.is_some()), "power from the first second on");
        assert!(journal::pending(&vault).is_empty());
    }

    /// Finish or Discard without a ride (a quit just after the end): answered
    /// at once, nothing imported, the trainer not let go again.
    #[test]
    fn ending_no_ride_is_answered_at_once() {
        let vault = ScratchDir::new("runner_no_ride_to_end");
        let sent = Arc::new(Mutex::new(Vec::new()));
        let trainer = Box::new(Logged { inner: FakeTrainer::new(FakeConfig::elite_avanti(80)), now: Duration::ZERO, sent: sent.clone() });
        let r = Running::start(Session::pairing(trainer, None, None), &vault, false);
        r.run_to(3_000);
        // Time runs: a release asked would come and be seen, not wait forever.
        r.free();
        assert_eq!(r.ask(Order::Finish).unwrap(), TrainingFinish { kind: FinishKind::Empty, activity_id: None });
        r.ask(Order::Discard).unwrap();
        assert_eq!(r.last().phase, TrainingPhase::Pairing);
        assert!(!sent.lock().unwrap().iter().any(|(_, c)| *c == Control::Release), "{:?}", sent.lock().unwrap());
        assert_eq!(r.leave().calls, vec!["done"], "nothing finished, discarded nor rested");
    }

    #[test]
    fn leaving_before_the_ride_drops_the_links() {
        let vault = ScratchDir::new("runner_leave");
        let r = Running::start(Session::pairing(avanti(), None, None), &vault, false);
        r.run_to(3_000);
        r.ask(Order::Leave).unwrap();
        assert_eq!(r.join().calls, vec!["done"]);
    }

    #[test]
    fn a_refused_begin_leaves_the_session_pairing() {
        let vault = ScratchDir::new("runner_refused");
        let r = Running::start(Session::pairing(avanti(), None, None), &vault, true);
        r.run_to(3_000);
        assert_eq!(r.ask(Order::Begin).unwrap_err().code, Some("vault.busy"));
        r.run_to(6_000);
        assert_eq!(r.last().phase, TrainingPhase::Pairing);
        r.free();
        // No ride began: nothing to discard.
        r.ask(Order::Discard).unwrap();
        let seen = r.leave();
        assert_eq!(seen.calls, vec!["begin", "done"]);
    }

    /// A trainer that said it cannot hold watts: the screen says so while
    /// pairing, when another can still be picked (#292).
    #[test]
    fn a_trainer_without_erg_is_said_before_the_ride() {
        let vault = ScratchDir::new("runner_no_erg");
        let mut cfg = FakeConfig::elite_avanti(80);
        cfg.identity.target_power = Some(false);
        cfg.identify_after = Duration::ZERO;
        let r = Running::start(Session::pairing(Box::new(FakeTrainer::new(cfg)), None, None), &vault, false);
        r.run_to(1_000);
        assert!(r.last().erg_unsupported, "said with no target set");
        r.tell(Order::SetTarget(Some(160)));
        r.run_to(2_000);
        let live = r.last();
        assert!(live.erg_unsupported);
        assert_eq!(live.erg, None, "no target is held with it");
        r.ask(Order::Leave).unwrap();
        r.join();
    }

    #[test]
    fn the_screen_sets_the_erg_target_and_sees_what_erg_does() {
        use crate::models::training::{ErgLive, ErgState, MatchLive, MatchState};
        let vault = ScratchDir::new("runner_erg");
        let mut trainer = avanti();
        let pedals = trainer.pedals(Vec::new(), Vec::new());
        let r = Running::start(Session::pairing(trainer, Some(Box::new(pedals)), None), &vault, false);
        r.run_to(3_000);
        r.tell(Order::SetTarget(Some(160))); // set while pairing: held from the start
        r.run_to(4_000);
        assert_eq!(r.last().erg, Some(ErgLive { target_w: 160, state: ErgState::Ready }), "held from the start of the ride");
        assert_eq!(r.last().power_match, None);
        r.ask(Order::Begin).unwrap();
        r.run_to(40_000);
        let riding = r.last();
        assert_eq!(riding.erg, Some(ErgLive { target_w: 160, state: ErgState::Holding }));
        assert_eq!(riding.power_match, Some(MatchLive { state: MatchState::Matching, trainer_target_w: 160 }), "true pedals: 0 W off");
        assert!(riding.trainer_watts.is_some_and(|w| w.abs_diff(160) <= 16), "{riding:?}");
        r.tell(Order::Pause);
        r.run_to(45_000);
        assert_eq!(r.last().erg.map(|e| e.state), Some(ErgState::Paused));
        r.tell(Order::Resume);
        r.tell(Order::SetTarget(None));
        r.run_to(50_000);
        assert_eq!(r.last().erg, None, "riding free");
        r.tell(Order::SetTarget(Some(200)));
        r.run_to(55_000);
        assert_eq!(r.last().workout, None);
        let steps = vec![crate::trainer::erg::Step { secs: 600, from: 180, to: 180, cadence: None }];
        r.tell(Order::SetWorkout(Workout { name: "Steady".into(), steps, cues: Vec::new() }));
        r.run_to(60_000);
        let following = r.last();
        assert_eq!(following.erg.map(|e| e.target_w), Some(180));
        assert_eq!(following.workout.map(|w| (w.name, w.step, w.done)), Some(("Steady".to_string(), 0, false)));
        r.free();
        r.ask(Order::Finish).unwrap();
        // The next ride starts free: no target, no workout of the last one.
        let next = r.last();
        assert_eq!((next.phase, next.erg, next.workout), (TrainingPhase::Pairing, None, None));
        let seen = r.leave();
        let last = seen.ending.expect("shown");
        assert_eq!((last.erg, last.power_match, last.workout), (None, None, None), "letting go at the end is not ERG's");
    }

    /// A trainer whose controls are logged, by session time.
    struct Logged {
        inner: FakeTrainer,
        now: Duration,
        sent: Arc<Mutex<Vec<(Duration, Control)>>>,
    }

    impl SensorLink for Logged {
        fn identity(&self) -> Option<&Identity> {
            self.inner.identity()
        }
        fn poll(&mut self, now: Duration) -> Vec<LinkEvent> {
            self.now = now;
            self.inner.poll(now)
        }
    }

    impl TrainerLink for Logged {
        fn use_profile(&mut self, profile: &'static crate::trainer::profile::TrainerProfile) {
            self.inner.use_profile(profile);
        }
        fn send(&mut self, control: Control) -> ControlId {
            self.sent.lock().unwrap().push((self.now, control));
            self.inner.send(control)
        }
    }

    /// A device plugin's device in the session (#385): its card is shown,
    /// its presses shift the virtual gears while a SIM ride has them (and
    /// say they shift nothing otherwise), and removing it lets it go.
    #[test]
    fn a_device_plugin_s_presses_shift_the_virtual_gears() {
        use crate::trainer::course::{Course, Fix};
        use crate::trainer::physics::Body;
        use crate::trainer::plugin_device::tests::{connected, plugin, press, probe, FakeRadio};
        use crate::trainer::plugin_device::PluginDevice;
        let vault = ScratchDir::new("runner_device");
        let r = Running::start(Session::pairing(Box::new(FakeTrainer::new(FakeConfig::elite_avanti(80))), None, None), &vault, false);
        let (radio, air) = FakeRadio::new();
        air.lock().unwrap().events.push(connected());
        r.tell(Order::AddDevice(Box::new(PluginDevice::start(&plugin("com.p", probe(), true), "AA", Box::new(radio)))));
        // Time runs on in steps while the plugin answers on its own thread.
        let mut t = 0u64;
        let mut until = |what: &dyn Fn(&TrainingLive) -> bool| {
            for _ in 0..400 {
                t += 250;
                r.run_to(t);
                if what(&r.last()) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            assert!(what(&r.last()), "never: {:?} {:?} {:?}", r.last().phase, r.last().sim, r.last().devices);
        };
        until(&|l| l.devices.first().is_some_and(|d| d.label.as_deref() == Some("1 characteristics")));
        assert_eq!(r.last().devices[0].plugin_id, "com.p");

        // No SIM ride with gears: a press shifts nothing, and says so.
        air.lock().unwrap().events.push(press(&[2, 1]));
        until(&|l| l.devices[0].not_shifting);

        // A SIM ride with gears: a press is a gear harder.
        r.ask(Order::Begin).unwrap();
        // No course yet: the screen is handed none (#408).
        assert!(r.ask(Order::SimPlan).unwrap().is_none());
        let fixes: Vec<Fix> = (0..=400).map(|i| Fix { lat: 45.0 + f64::from(i) * 5.0 / 111_194.9, lon: 7.0, elevation_m: Some(100.0) }).collect();
        let course = Course::from_fixes(&fixes).unwrap();
        r.tell(Order::SetSim(Box::new(SimPlan { course, body: Body::new(Some(75.0), Some(9.0), Some(1.75)), weight_g: None })));
        // The course: the plan itself is handed over.
        let (_, plan) = r.ask(Order::SimPlan).unwrap().expect("the course");
        assert!((plan.course.total_m() - 2_000.0).abs() < 1.0);
        r.tell(Order::SetGears(true));
        r.tell(Order::Shift(-1));
        until(&|l| l.sim.and_then(|s| s.gears).and_then(|g| g.gear).is_some());
        let gear = r.last().sim.and_then(|s| s.gears).and_then(|g| g.gear).unwrap();
        // One press, one gear: presses closer than 150 ms (real time) are one.
        std::thread::sleep(crate::plugins::device::INPUT_GAP * 2);
        air.lock().unwrap().events.push(press(&[2, 1]));
        until(&|l| l.sim.and_then(|s| s.gears).and_then(|g| g.gear) == Some(gear + 1));
        assert!(!r.last().devices[0].not_shifting);

        // The same plugin and address again: replaced, one card; another
        // address of it replaces that too (one device per plugin), and
        // another plugin's stays; removed: let go.
        let (again, air_again) = FakeRadio::new();
        r.tell(Order::AddDevice(Box::new(PluginDevice::start(&plugin("com.p", probe(), true), "AA", Box::new(again)))));
        until(&|l| l.devices.len() == 1 && l.devices[0].label.is_none());
        // Let go off the loop: waited for, up to 5 s.
        let let_go = |air: &std::sync::Arc<std::sync::Mutex<crate::trainer::plugin_device::tests::Air>>| {
            (0..1000).any(|_| air.lock().unwrap().dropped || { std::thread::sleep(Duration::from_millis(5)); false })
        };
        assert!(let_go(&air), "the first one let go");
        let (another, air_another) = FakeRadio::new();
        r.tell(Order::AddDevice(Box::new(PluginDevice::start(&plugin("com.q", probe(), true), "CC", Box::new(another)))));
        until(&|l| l.devices.len() == 2);
        let (other, air_other) = FakeRadio::new();
        r.tell(Order::AddDevice(Box::new(PluginDevice::start(&plugin("com.p", probe(), true), "BB", Box::new(other)))));
        assert!(let_go(&air_again), "replaced by another address of the plugin");
        assert_eq!(r.last().devices.len(), 2);
        assert!(!air_another.lock().unwrap().dropped, "another plugin's stays");
        r.tell(Order::RemoveDevices("com.p".into()));
        until(&|l| l.devices.len() == 1 && l.devices[0].plugin_id == "com.q");
        assert!(let_go(&air_other));
        r.tell(Order::RemoveDevices("com.q".into()));
        until(&|l| l.devices.is_empty());
        assert!(let_go(&air_another));
        // One added to the end of the ride is let go before the answer.
        // The vault unable to tell: the device stays over a few checks.
        let (busy, air_busy) = FakeRadio::new();
        r.seen.lock().unwrap().unknown.push("com.busy".into());
        r.tell(Order::AddDevice(Box::new(PluginDevice::start(&plugin("com.busy", probe(), true), "EE", Box::new(busy)))));
        until(&|l| l.devices.len() == 1);
        // Three checks' worth of ticks.
        let ticks = std::cell::Cell::new(0);
        until(&|_| {
            ticks.set(ticks.get() + 1);
            ticks.get() > 3 * DEVICE_CHECK_TICKS
        });
        assert_eq!(r.last().devices.len(), 1, "unknown is not no");
        r.tell(Order::RemoveDevices("com.busy".into()));
        until(&|l| l.devices.is_empty());
        assert!(let_go(&air_busy));
        // Updated: the same plugin with another manifest is let go.
        let (updated, air_updated) = FakeRadio::new();
        let mut newer = plugin("com.up", probe(), true);
        newer.manifest = "com.up manifest, an older one".into();
        r.tell(Order::AddDevice(Box::new(PluginDevice::start(&newer, "FF", Box::new(updated)))));
        until(&|l| l.devices.is_empty());
        assert!(let_go(&air_updated));
        // A plugin no longer allowed (turned off, updated): its device is
        // let go within a check.
        let (off, air_off) = FakeRadio::new();
        r.tell(Order::AddDevice(Box::new(PluginDevice::start(&plugin("com.off", probe(), true), "DD", Box::new(off)))));
        until(&|l| l.devices.len() == 1);
        r.seen.lock().unwrap().disallowed.push("com.off".into());
        until(&|l| l.devices.is_empty());
        assert!(let_go(&air_off));
        let (last, air_last) = FakeRadio::new();
        air_last.lock().unwrap().slow_drop = true;
        r.tell(Order::AddDevice(Box::new(PluginDevice::start(&plugin("com.p", probe(), true), "CC", Box::new(last)))));
        until(&|l| l.devices.len() == 1);
        r.free();
        r.ask(Order::Discard).unwrap();
        // The ride ended, its devices stay (#429); leaving lets them go.
        assert!(!air_last.lock().unwrap().dropped);
        assert_eq!(r.last().devices.len(), 1);
        r.ask(Order::Leave).unwrap();
        assert!(air_last.lock().unwrap().dropped, "let go before the answer");
        r.join();
    }

    /// SIM through the runner (#365): the plan and the difficulty are the
    /// screen's orders, and the course's end pauses the ride once — saving
    /// it is the rider's; resumed, it rides on.
    #[test]
    fn a_sim_ride_pauses_at_the_course_s_end() {
        use crate::trainer::course::{Course, Fix};
        use crate::trainer::physics::Body;
        let vault = ScratchDir::new("runner_sim");
        let sent = Arc::new(Mutex::new(Vec::new()));
        let trainer = Logged { inner: FakeTrainer::new(FakeConfig::elite_avanti(80)), now: Duration::ZERO, sent: sent.clone() };
        let r = Running::start(Session::pairing(Box::new(trainer), None, None), &vault, false);
        let grades_after = |ms: u64| sent.lock().unwrap().iter().filter(|(t, c)| *t >= Duration::from_millis(ms) && matches!(c, Control::Grade { .. })).count();
        r.run_to(2_000);
        // 300 m north, flat.
        let fixes: Vec<Fix> = (0..=60).map(|i| Fix { lat: 45.0 + f64::from(i) * 5.0 / 111_194.9, lon: 7.0, elevation_m: Some(100.0) }).collect();
        let course = Course::from_fixes(&fixes).unwrap();
        let body = Body::new(Some(75.0), Some(9.0), Some(1.75));
        r.tell(Order::SetSim(Box::new(SimPlan { course: course.clone(), body, weight_g: Some((75_000, 9_000)) })));
        r.tell(Order::SetDifficulty(80));
        r.ask(Order::Begin).unwrap();
        r.run_to(20_000);
        assert_eq!(r.last().phase, TrainingPhase::Riding);
        // About 9 m/s on the flat: the end within a minute.
        r.run_to(90_000);
        let at_end = r.last();
        assert_eq!(at_end.phase, TrainingPhase::Paused, "the course's end pauses the ride");
        let ride_s = at_end.ride_s;
        assert!((20..60).contains(&ride_s), "{ride_s}");
        r.run_to(100_000);
        assert_eq!(r.last().ride_s, ride_s, "the timer stopped");
        // Resumed by the rider, the ride goes on, and is not paused again.
        r.tell(Order::Resume);
        r.run_to(110_000);
        assert_eq!(r.last().phase, TrainingPhase::Riding);
        assert!(r.last().ride_s > ride_s);
        r.run_to(130_000);
        assert_eq!(r.last().phase, TrainingPhase::Riding);

        // A second course pauses at its end too.
        r.tell(Order::SetSim(Box::new(SimPlan { course: course.clone(), body, weight_g: None })));
        r.run_to(220_000);
        assert_eq!(r.last().phase, TrainingPhase::Paused, "the second course's end");
        r.tell(Order::Resume);

        // ERG and SIM never both: a target ends the course (no grade after
        // it), a course the target.
        r.tell(Order::SetSim(Box::new(SimPlan { course: course.clone(), body, weight_g: None })));
        r.run_to(225_000);
        assert!(grades_after(220_000) > 0, "a third course rides");
        r.tell(Order::SetTarget(Some(150)));
        r.run_to(226_000);
        r.run_to(240_000);
        assert!(r.last().erg.is_some(), "ERG holds");
        assert_eq!(grades_after(226_000), 0, "SIM fell silent");
        r.tell(Order::SetSim(Box::new(SimPlan { course: course.clone(), body, weight_g: None })));
        r.run_to(250_000);
        assert_eq!(r.last().erg, None, "the course ended ERG");
        assert!(grades_after(240_000) > 0);
        // A workout ends the course too; one that starts free has it let go.
        let step = |from| crate::trainer::erg::Step { secs: 600, from, to: from, cadence: None };
        r.tell(Order::SetWorkout(Workout { name: "W".into(), steps: vec![step(0), step(150)], cues: Vec::new() }));
        r.run_to(251_000);
        r.run_to(265_000);
        assert_eq!(grades_after(251_000), 0, "SIM fell silent");
        let released = sent.lock().unwrap().iter().any(|(t, c)| *t >= Duration::from_millis(250_000) && *c == Control::Release);
        assert!(released, "a free start lets the grade go");
        r.tell(Order::SetSim(Box::new(SimPlan { course: course.clone(), body, weight_g: None })));
        r.run_to(275_000);
        r.tell(Order::SetWorkout(Workout { name: "W".into(), steps: vec![step(150)], cues: Vec::new() }));
        r.run_to(276_000);
        r.run_to(290_000);
        assert!(r.last().erg.is_some(), "the workout holds");
        assert_eq!(grades_after(276_000), 0, "SIM fell silent");

        // Ending a route lets the brake go and leaves no course behind.
        r.tell(Order::SetTarget(None));
        r.tell(Order::SetSim(Box::new(SimPlan { course: course.clone(), body, weight_g: None })));
        r.run_to(300_000);
        assert!(r.last().sim.is_some());
        // Virtual gears (#384): on, shifted, shown; off again.
        let gear = |r: &Running| r.last().sim.and_then(|s| s.gears).map(|g| g.gear);
        assert_eq!(gear(&r), None);
        r.tell(Order::SetGears(true));
        r.tell(Order::Shift(-2));
        r.run_to(300_500);
        assert_eq!(gear(&r), Some(Some(crate::trainer::gears::GEARS / 2 - 2)));
        r.tell(Order::SetGears(false));
        r.run_to(300_750);
        assert_eq!(gear(&r), None);
        r.tell(Order::ClearSim);
        r.run_to(301_000);
        r.run_to(315_000);
        assert_eq!(r.last().sim, None, "no course");
        assert_eq!(grades_after(301_000), 0, "SIM fell silent");
        let let_go = sent.lock().unwrap().iter().any(|(t, c)| *t >= Duration::from_millis(300_000) && *c == Control::Release);
        assert!(let_go, "the brake let go");
        r.free();
        r.ask(Order::Finish).unwrap();
        // The next ride has no course of the last one.
        assert_eq!(r.last().sim, None);
        r.leave();
    }

    #[test]
    fn a_discarded_ride_lets_the_trainer_go_and_leaves_no_journal() {
        let vault = ScratchDir::new("runner_discard");
        let r = Running::start(Session::pairing(avanti(), None, None), &vault, false);
        r.run_to(3_000);
        r.ask(Order::Begin).unwrap();
        r.run_to(20_000);
        assert_eq!(journal::pending(&vault).len(), 1);
        r.free();
        r.ask(Order::Discard).unwrap();
        assert!(journal::pending(&vault).is_empty());
        let seen = r.leave();
        assert_eq!(seen.calls, vec!["begin", "discard", "rest", "done"]);
        assert_eq!(seen.phases[seen.phases.len() - 2..], [TrainingPhase::Finishing, TrainingPhase::Pairing]);
    }

    #[test]
    fn an_app_that_quits_leaves_the_journal_for_next_time() {
        let vault = ScratchDir::new("runner_quit");
        let mut r = Running::start(Session::pairing(avanti(), None, None), &vault, false);
        r.run_to(3_000);
        r.ask(Order::Begin).unwrap();
        r.run_to(10_000);
        r.orders = None; // the app let go of its orders
        r.free();
        assert_eq!(r.join().calls, vec!["begin", "done"]);
        assert_eq!(journal::pending(&vault).len(), 1);
    }

    /// A trainer that answers the first release as `first`, the next ones
    /// as `second` (None: the link fails), and records how often it was
    /// asked.
    struct Stubborn {
        first: ControlOutcome,
        second: Option<ControlOutcome>,
        asked: Arc<Mutex<u32>>,
        owed: Vec<ControlId>,
        connected: bool,
    }
    impl SensorLink for Stubborn {
        fn identity(&self) -> Option<&Identity> {
            None
        }
        fn poll(&mut self, now: Duration) -> Vec<LinkEvent> {
            let mut out = Vec::new();
            if !self.connected {
                self.connected = true;
                out.push(LinkEvent::Connected { at: now });
            }
            for id in self.owed.drain(..) {
                let n = *self.asked.lock().unwrap();
                match (n, self.second) {
                    (1, _) => out.push(LinkEvent::Control { id, at: now, control: Control::Release, outcome: self.first }),
                    (_, Some(outcome)) => out.push(LinkEvent::Control { id, at: now, control: Control::Release, outcome }),
                    (_, None) => out.push(LinkEvent::Failed { at: now, reason: LinkFailure::AdapterGone }),
                }
            }
            out
        }
    }
    impl TrainerLink for Stubborn {
        fn use_profile(&mut self, _: &'static TrainerProfile) {}
        fn send(&mut self, _: Control) -> ControlId {
            let mut asked = self.asked.lock().unwrap();
            *asked += 1;
            let id = ControlId(u64::from(*asked));
            self.owed.push(id);
            id
        }
    }

    /// How many releases went out, and whether the screen ended up saying
    /// the trainer would not take them.
    fn released(first: ControlOutcome, second: Option<ControlOutcome>) -> (u32, bool) {
        let vault = ScratchDir::new("runner_release");
        let asked = Arc::new(Mutex::new(0));
        let mut trainer = Stubborn { first, second, asked: asked.clone(), owed: Vec::new(), connected: false };
        assert!(trainer.identity().is_none());
        trainer.use_profile(&crate::trainer::profile::GENERIC);
        let r = Running::start(Session::pairing(Box::new(trainer), None, None), &vault, false);
        r.run_to(2_000);
        // A ride to end: with none, there is nothing to let go (#429).
        r.ask(Order::Begin).unwrap();
        r.free();
        assert_eq!(r.ask(Order::Finish).unwrap().kind, FinishKind::Imported);
        let seen = r.leave();
        let refused = seen.ending.expect("shown").release_unconfirmed;
        let n = *asked.lock().unwrap();
        (n, refused)
    }

    #[test]
    fn the_release_is_asked_again_until_the_trainer_confirms_or_goes() {
        use ControlOutcome::{Acknowledged, NotAcknowledged, Refused, TimedOut};
        // A time-out is usual (a slow answer): nothing said.
        assert_eq!(released(TimedOut, Some(Acknowledged)), (2, false), "timed out, then confirmed");
        // Refused, then taken: the warning goes with the confirmation.
        assert_eq!(released(Refused, Some(Acknowledged)), (2, false));
        // Refused: asked again within the budget, and the screen says why.
        let (n, refused) = released(TimedOut, Some(Refused));
        assert!(n >= 10 && refused, "{n} {refused}");
        assert_eq!(released(TimedOut, None), (2, false), "the link failed while letting go");
        // Never confirmed: asked once a second until the budget is spent.
        let generic = crate::trainer::profile::GENERIC.release_budget.as_secs() as u32;
        let (n, refused) = released(TimedOut, Some(NotAcknowledged));
        assert!(n >= generic / 2 && !refused, "{n} {refused}");
    }

    /// Finished during a drop: the trainer keeps its brake through a short
    /// one, so the release waits for it to come back.
    #[test]
    fn a_ride_finished_in_a_drop_lets_go_once_the_trainer_is_back() {
        let vault = ScratchDir::new("runner_drop_finish");
        let trainer = FakeTrainer::new(FakeConfig::elite_avanti(85).with_drop(Duration::from_secs(19), Duration::from_secs(6)));
        let r = Running::start(Session::pairing(Box::new(trainer), None, None), &vault, false);
        r.run_to(3_000);
        r.ask(Order::Begin).unwrap();
        r.run_to(20_500);
        assert_eq!(r.last().links[0].state, LinkState::Lost);
        r.free();
        let clock = r.clock.clone();
        assert_eq!(r.ask(Order::Finish).unwrap().kind, FinishKind::Imported);
        let ended = clock.ms.load(Ordering::SeqCst);
        let seen = r.leave();
        let last = seen.ending.expect("shown");
        assert_eq!(last.links[0].state, LinkState::Connected, "it waited for the trainer to come back");
        assert!((25_000..36_000).contains(&ended), "back at 25 s, let go then, not the whole budget: {ended}");
    }

    /// A trainer never heard is not asked to let go.
    #[test]
    fn a_trainer_never_heard_is_not_asked() {
        let vault = ScratchDir::new("runner_silent");
        struct Silent(Arc<Mutex<u32>>);
        impl SensorLink for Silent {
            fn identity(&self) -> Option<&Identity> {
                None
            }
            fn poll(&mut self, _: Duration) -> Vec<LinkEvent> {
                Vec::new()
            }
        }
        impl TrainerLink for Silent {
            fn use_profile(&mut self, _: &'static TrainerProfile) {}
            fn send(&mut self, _: Control) -> ControlId {
                *self.0.lock().unwrap() += 1;
                ControlId(0)
            }
        }
        let asked = Arc::new(Mutex::new(0));
        let mut silent = Silent(asked.clone());
        assert!(silent.identity().is_none());
        silent.use_profile(&crate::trainer::profile::GENERIC);
        silent.send(Control::Release); // the count starts at 1
        let r = Running::start(Session::pairing(Box::new(silent), None, None), &vault, false);
        r.run_to(1_000);
        assert_eq!(r.last().links[0].state, LinkState::Searching);
        r.ask(Order::Begin).unwrap();
        r.free();
        assert_eq!(r.ask(Order::Finish).unwrap().kind, FinishKind::Imported, "a ride was ended");
        r.leave();
        assert_eq!(*asked.lock().unwrap(), 1, "the ride's end asked nothing more");
    }

    /// A strap beating once a second.
    struct Strap(u64);
    impl SensorLink for Strap {
        fn identity(&self) -> Option<&Identity> {
            None
        }
        fn poll(&mut self, now: Duration) -> Vec<LinkEvent> {
            let mut out = Vec::new();
            if self.0 == 0 {
                out.push(LinkEvent::Connected { at: Duration::ZERO });
            }
            while self.0 * 1000 <= now.as_millis() as u64 {
                let at = Duration::from_secs(self.0);
                out.push(LinkEvent::Reading(Reading { at, heart_rate: Some(131), ..Reading::default() }));
                self.0 += 1;
            }
            out
        }
    }

    /// A trainer that drops for 15 s shows "reconnecting", then its watts
    /// again; the ride goes on through it.
    #[test]
    fn a_trainer_that_drops_and_comes_back() {
        let vault = ScratchDir::new("runner_drop");
        assert!(Strap(0).identity().is_none());
        let trainer = FakeTrainer::new(FakeConfig::elite_avanti(80).with_drop(Duration::from_secs(20), Duration::from_secs(15)));
        let r = Running::start(Session::pairing(Box::new(trainer), None, Some(Box::new(Strap(0)))), &vault, false);
        r.run_to(5_000);
        r.ask(Order::Begin).unwrap();
        r.run_to(28_000);
        let lost = r.last();
        assert_eq!(lost.links[0].state, LinkState::Lost);
        assert_eq!((lost.watts, lost.speed_kmh), (None, None), "nothing stale is shown");
        assert_eq!(lost.heart_rate, Some(131), "the strap goes on");
        r.run_to(50_000);
        let back = r.last();
        assert_eq!(back.links[0].state, LinkState::Connected);
        assert!(back.watts.is_some_and(|w| w > 150), "{back:?}");
        assert_eq!(back.ride_s, 45, "every second counted through the drop");
        r.free();
        r.ask(Order::Finish).unwrap();
        let seen = r.leave();
        let ride = &seen.finished[0];
        let without_power = ride.samples.iter().filter(|s| s.watts.is_none()).count();
        assert!((10..=16).contains(&without_power), "the drop's seconds have no power: {without_power}");
        // The beat at 5.0 s went with the last pairing tick: second 0 has
        // none, every later one has.
        assert!(ride.samples[1..].iter().all(|s| s.heart_rate == Some(131)));
    }

    #[test]
    fn warnings_are_kept_once_and_the_newest_few() {
        let mut v = View::new(&[Source::Trainer], ErgHandle::default(), SimHandle::default());
        v.warn(vec!["disk full".into(), "disk full".into()]);
        v.warn(vec!["a".into(), "b".into(), "c".into()]);
        assert_eq!(v.warnings, vec!["a", "b", "c"]);
        v.warn(vec!["b".into()]);
        assert_eq!(v.warnings, vec!["a", "b", "c"], "a known one is not added again");
    }

    #[test]
    fn a_link_failure_is_told_by_kind() {
        assert_eq!(problem_of(&LinkFailure::RadioOff), (LinkProblem::RadioOff, None));
        assert_eq!(problem_of(&LinkFailure::AdapterGone), (LinkProblem::AdapterGone, None));
        assert_eq!(problem_of(&LinkFailure::StickGone), (LinkProblem::StickGone, None));
        assert_eq!(problem_of(&LinkFailure::StickBusy), (LinkProblem::StickBusy, None));
        assert_eq!(problem_of(&LinkFailure::StickDenied), (LinkProblem::StickDenied, None));
        assert_eq!(problem_of(&LinkFailure::Other("boom".into())), (LinkProblem::Other, Some("boom".into())));
        let clock = SystemClock::new(Instant::now());
        clock.sleep(Duration::from_millis(1));
        assert!(clock.now() >= Duration::from_millis(1) && clock.wall_unix() > 1_700_000_000.0);
    }
}
