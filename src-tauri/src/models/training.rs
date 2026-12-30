//! What the training screen is told (indoor rides, #273).

use serde::{Deserialize, Serialize};

/// Which sensor a value or a link is: also how the ride's journal names
/// the source of a second's power and cadence.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SensorRole {
    Trainer,
    Pedals,
    Strap,
}

/// Whether ANT+ can be used (it needs the ANT+ network key, which is not in
/// the sources).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AntKeyStatus {
    /// This build was given it.
    pub built_in: bool,
    /// It is known: built in, or typed in.
    pub known: bool,
    /// Where Garmin publishes it…
    pub page: String,
    /// …and the agreement its use is subject to.
    pub agreement: String,
}

/// Why an ANT+ stick did not search along.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StickProblem {
    /// Another app holds it (Zwift, Garmin Express).
    InUse,
    /// The system keeps it from the user (Linux without the udev rule).
    NoAccess,
    /// Anything else, in the stick's own words.
    Other { detail: String },
}

/// What a search found, and why the stick (if one is plugged in) did not
/// search along.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Found {
    pub devices: Vec<FoundDevice>,
    pub stick: Option<StickProblem>,
    /// The open session holds the stick, which did not search (#430).
    pub stick_in_session: bool,
}

/// How a device is reached.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Radio {
    Ble,
    /// Through an ANT+ USB stick.
    Ant,
}

/// The device chosen for a device plugin, which joins a ride as it pairs:
/// what the pairing screen shows before a ride.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ChosenPluginDevice {
    pub plugin_id: String,
    pub plugin_name: String,
    pub address: String,
    pub connect_on_launch: bool,
    pub early: Option<PluginDeviceLive>,
    /// What the device called itself when it was chosen, if anything: which
    /// of a plugin's devices this is.
    pub name: Option<String>,
}

/// A device a device plugin could take, found advertising (#385).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FoundPluginDevice {
    pub plugin_id: String,
    pub plugin_name: String,
    /// The address the OS gave it, to pick it by.
    pub address: String,
    /// The name it advertised, if any.
    pub name: Option<String>,
}

/// A device that advertised during a search, for the screen to offer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FoundDevice {
    pub role: SensorRole,
    /// The same trainer may be found both ways: the user picks.
    pub radio: Radio,
    /// What the OS calls it; a link's `Target.address`.
    pub address: String,
    pub name: Option<String>,
    /// Pedals that are two devices (an Assioma Duo over BLE: one per leg):
    /// the other pedal's address. Both are linked, their power summed.
    pub other_side: Option<String>,
    /// One pedal of such a pair, seen without the other: its power is one
    /// leg's.
    pub lone_side: bool,
}

/// Where the session is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TrainingPhase {
    /// The devices connect; nothing is recorded.
    Pairing,
    Riding,
    Paused,
    /// The ride is over: the trainer is let go, then the ride imported.
    Finishing,
}

/// One device's link as the screen shows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LinkState {
    /// Not heard yet.
    Searching,
    Connected,
    /// Gone for now; the link looks for it again (routine for some trainers).
    Lost,
    /// Given up for good; see `problem`.
    Failed,
}

/// Why a link gave up, for the screen to say in its own words.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LinkProblem {
    PermissionDenied,
    RadioOff,
    AdapterGone,
    StickGone,
    StickBusy,
    StickDenied,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LinkStatus {
    pub role: SensorRole,
    pub state: LinkState,
    /// What the device calls itself, once it said.
    pub name: Option<String>,
    pub problem: Option<LinkProblem>,
    /// The library's own words for `Other`.
    pub detail: Option<String>,
}

/// What ERG is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ErgState {
    /// The target waits for the legs: before the ride, at its start, after
    /// a pause.
    Ready,
    /// Sent, not confirmed yet (or the trainer is out of reach).
    Waiting,
    /// The trainer holds the target (or settles on it).
    Holding,
    /// The watts stayed away from the target: the target goes again.
    OffTarget,
    /// The legs stalled: the brake is let go until they turn.
    LowCadence,
    /// The ride is paused: the brake is let go.
    Paused,
    /// Nothing sends a cadence: held on the trainer's watts, let go only
    /// once they stop (slowing down is not seen).
    NoCadence,
    /// Riding free: the brake is being let go, not confirmed yet
    /// (`target_w` is 0).
    Releasing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct ErgLive {
    pub target_w: u16,
    pub state: ErgState,
}

/// Power match: whether ERG is held by the pedals' watts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MatchState {
    /// Held by the pedals: the trainer is sent a corrected target.
    Matching,
    /// The ride's pedals are not heard (not yet, or lost): held by the
    /// trainer's own watts.
    NoPedals,
}

/// A workout interval, power as a share of FTP.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct WorkoutSegment {
    pub secs: u32,
    pub from: f32,
    pub to: f32,
    /// No target: ridden free.
    pub free: bool,
    pub cadence: Option<u8>,
}

/// What was left out of a workout file, or ridden otherwise.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WorkoutNote {
    /// An element this app does not know, without a duration: skipped.
    Unknown { element: String },
    /// An element this app does not know, with a duration (`MaxEffort`,
    /// …): ridden free for as long.
    RiddenFree { element: String },
    /// A value missing or out of range: the interval skipped.
    BadValue { element: String },
    /// A message placed by distance, not time.
    DistanceCue,
    /// A message past the end of its interval.
    CueOutside,
}

/// Why a workout file cannot be ridden.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WorkoutProblem {
    /// Not XML, or broken.
    Unreadable { detail: String },
    /// XML, but no `<workout_file>` with a `<workout>`.
    NotAWorkout,
    /// A running workout (paces, not powers).
    Run,
    /// Intervals in metres, not seconds.
    Distance,
    /// Nothing that can be ridden in it.
    Empty,
    /// Longer than a day, or more intervals than a workout has.
    TooLong,
    TooBig,
}

/// A workout file in the workouts folder.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WorkoutFile {
    /// Within the folder, `/`-separated: how it is started.
    pub path: String,
    pub name: String,
    pub duration_s: u32,
    /// Its power over time, a few dozen points at most (to draw).
    pub profile: Vec<WorkoutSegment>,
    /// What was left out of it.
    pub notes: Vec<WorkoutNote>,
    /// Why it cannot be ridden.
    pub problem: Option<WorkoutProblem>,
}

/// The workouts folder and what is in it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WorkoutList {
    pub dir: Option<String>,
    /// The folder picked is gone.
    pub missing: bool,
    pub workouts: Vec<WorkoutFile>,
}

/// The workout under way.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WorkoutLive {
    pub name: String,
    pub elapsed_s: u32,
    pub total_s: u32,
    /// The step under way, from 0; `steps` once it is over.
    pub step: u32,
    pub steps: u32,
    /// Seconds left in the step.
    pub step_left_s: u32,
    /// The step has no target: ridden free.
    pub free: bool,
    /// The cadence the step suggests.
    pub cadence: Option<u8>,
    pub next: Option<NextStep>,
    /// A line the workout shows now.
    pub cue: Option<String>,
    pub done: bool,
}

/// The step after this one (0 W both ways: ridden free).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct NextStep {
    pub secs: u32,
    pub from_w: u16,
    pub to_w: u16,
}

/// Power match while ERG holds a target on a ride with pedals.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct MatchLive {
    pub state: MatchState,
    /// What the trainer is sent for the target.
    pub trainer_target_w: u16,
}

/// The ride as it is now, a few times a second.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TrainingLive {
    pub phase: TrainingPhase,
    /// Seconds recorded (the timer: pauses left out).
    pub ride_s: u32,
    /// Seconds recorded since the lap began.
    pub lap_s: u32,
    /// The lap under way, from 1.
    pub lap: u32,
    pub watts: Option<u16>,
    pub power_from: Option<SensorRole>,
    /// The trainer's own watts, apart from the pedals'.
    pub trainer_watts: Option<u16>,
    pub cadence_rpm: Option<u8>,
    pub heart_rate: Option<u8>,
    pub speed_kmh: Option<f32>,
    pub distance_m: f32,
    pub avg_watts: Option<u16>,
    /// The best average power of the ride so far over 5 s, 1, 5, 20 and
    /// 60 min, watts (#551), counted as the saved activity's power curve is;
    /// None for a time the ride has not lasted yet.
    pub peak_w: [Option<u16>; 5],
    /// The trainer's profile, once it said who it is.
    pub profile: Option<String>,
    pub links: Vec<LinkStatus>,
    /// Journal writes that failed (the ride goes on), newest last.
    pub warnings: Vec<String>,
    /// Seconds the Mac slept during the ride: they are not in it.
    pub slept_s: u32,
    /// ERG, while a target is set; None riding free.
    pub erg: Option<ErgLive>,
    /// The trainer said it cannot hold a target power: ERG is off with it,
    /// whatever the target (said while pairing too).
    pub erg_unsupported: bool,
    /// Power match, while ERG holds a target on a ride with pedals.
    pub power_match: Option<MatchLive>,
    /// The workout ERG follows, if one.
    pub workout: Option<WorkoutLive>,
    /// Finishing: the trainer refused letting go (another app may control
    /// it); still asked for a few seconds.
    pub release_unconfirmed: bool,
    /// SIM, while a course is ridden (#366).
    pub sim: Option<SimLive>,
    /// The device plugins' devices in this session (#385).
    pub devices: Vec<PluginDeviceLive>,
}

/// A device plugin's device, as its card shows it (#385).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PluginDeviceLive {
    pub plugin_id: String,
    pub plugin_name: String,
    pub status: PluginDeviceStatus,
    /// Why it failed or stopped, when it did: a code the screen words (the
    /// details go to the log).
    pub problem: Option<DeviceProblem>,
    /// The plugin's own short word on it (plain text, at most 40).
    pub label: Option<String>,
    /// The plugin says the device is in error (a refused handshake).
    pub plugin_error: bool,
    pub battery_pct: Option<u8>,
    /// Its last input found no virtual gears to shift.
    pub not_shifting: bool,
}

/// Why a device plugin's device failed or stopped (#385).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceProblem {
    /// The plugin hung, crashed or ran out of its budget.
    StoppedResponding,
    /// Its module did not load (missing, too big, refused).
    NotLoaded,
    /// It kept answering what the app cannot read.
    Malformed,
    BluetoothUnavailable,
    /// The device kept refusing the plugin's subscriptions.
    SubscribeFailing,
    /// The Bluetooth link itself is gone.
    LinkGone,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginDeviceStatus {
    Searching,
    Connecting,
    Ready,
    /// A fitness device: never a plugin's.
    Refused,
    Failed,
    /// The plugin stopped (or was turned off): the device was let go.
    Stopped,
}

/// What a SIM ride shows (#366).
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct SimLive {
    /// Which course: a new one, or the same one picked again, has another
    /// number ([`SimTrack`] carries it too).
    pub course_id: u64,
    pub state: SimLiveState,
    pub distance_m: f64,
    pub distance_left_m: f64,
    pub speed_kmh: f64,
    pub lat: f64,
    pub lon: f64,
    pub elevation_m: f64,
    /// The course's grade at the rider, %.
    pub grade_pct: f64,
    /// The grade the trainer confirmed, % (the difficulty's share; in a
    /// virtual gear, the grade that makes it resist as the gear would).
    pub trainer_grade_pct: Option<f64>,
    pub difficulty: u8,
    /// The virtual gears (#384), None while off.
    pub gears: Option<SimGearsLive>,
}

/// The virtual gear a SIM ride is in (#384).
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct SimGearsLive {
    /// 1-based; None while the trainer's cog is being measured.
    pub gear: Option<u8>,
    /// How many gears there are.
    pub count: u8,
    /// The gear's ratio, wheel turns a crank turn.
    pub ratio: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SimLiveState {
    Waiting,
    Riding,
    Paused,
    Finished,
    Unsupported,
}

/// A ride of the vault that can be a course (#366).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CourseCandidate {
    pub id: String,
    pub title: Option<String>,
    pub start_time: String,
    pub sport_type: String,
    pub distance_m: Option<f64>,
    pub elev_gain_m: Option<f64>,
    pub location_name: Option<String>,
}

/// Where a course comes from: a ride of the vault, or a GPX file.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CourseSource {
    Activity { id: String },
    Gpx { path: String },
}

/// A course as the screen draws it, before the ride: a sample of it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CoursePreview {
    pub name: Option<String>,
    pub total_m: f64,
    pub has_elevation: bool,
    /// Its points are a virtual world's (#417): no map and no terrain.
    pub simulated: bool,
    pub points: Vec<CourseSample>,
}

/// The course a SIM ride follows, for the screen (#408): its own points,
/// simplified, from 0 at the stretch's start, as the ride counts its distance.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SimTrack {
    /// The course's number, as [`SimLive`] says it.
    pub course_id: u64,
    /// Where the stretch starts on the route it was cut from.
    pub start_on_source_m: f64,
    pub total_m: f64,
    pub has_elevation: bool,
    /// As [`CoursePreview`] says it.
    pub simulated: bool,
    pub points: Vec<CourseSample>,
    /// The road's heights and grades, all of them: `points` leaves out what a
    /// line on a map does not need.
    pub profile: RoadProfile,
}

/// A course's heights and grades at each of its points, in columns. `f32`:
/// centimetres on a thousand kilometres are enough to draw, and as text it is
/// half the length.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RoadProfile {
    pub distance_m: Vec<f32>,
    pub elevation_m: Vec<f32>,
    pub grade_pct: Vec<f32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct CourseSample {
    pub distance_m: f64,
    pub lat: f64,
    pub lon: f64,
    pub elevation_m: f64,
    pub grade_pct: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FinishKind {
    Imported,
    /// The same ride was in the library already.
    Duplicate,
    /// Not one value was recorded: nothing to import.
    Empty,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TrainingFinish {
    pub kind: FinishKind,
    /// The new activity, to open.
    pub activity_id: Option<String>,
}

/// A ride a crash or a closed app left unfinished.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PendingRide {
    pub start_unix: i64,
    /// Seconds recorded; None when it does not read.
    pub ride_s: Option<u32>,
    /// Encrypted and the vault locked.
    pub locked: bool,
    /// Encrypted, but this vault is not: it was sealed under another
    /// vault's key and cannot be opened here.
    pub sealed_elsewhere: bool,
    /// Why it does not read (another key, a ruined file).
    pub unreadable: Option<String>,
}
