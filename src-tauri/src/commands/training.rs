//! The training screen's commands (#273): find devices, pair, ride,
//! finish — and the rides a crash left behind.
//!
//! The ride runs on a thread of its own (`trainer::runner`). A command
//! hands it an order; one that has an answer waits for it off the async
//! runtime. The thread holds `vault_flight` from the start of the ride to
//! its end, so encryption, restore and relocation cannot change the vault
//! under an open journal, and keeps the computer awake. Live values reach the
//! screen as `training:live` events (null once the session is over).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use super::import::ensure_vault_unlocked;
use super::vault_busy_in;
use crate::error::CommandError;
use crate::models::training::{
    AntKeyStatus, ChosenPluginDevice, CourseCandidate, CoursePreview, CourseSample, CourseSource, FinishKind, Found, FoundDevice, FoundPluginDevice, PendingRide, SensorRole,
    SimTrack, StickProblem, TrainingFinish, TrainingLive, TrainingPhase, WorkoutList,
};
use crate::models::time_in_zone::TimeInZone;
use crate::state::{AppState, SingleFlightGuard};
use crate::trainer::awake::KeepAwake;
use crate::trainer::erg::MAX_TARGET;
use crate::trainer::fit::{Ride, SubSport};
use crate::trainer::journal::{self, Journal, KeyFn};
use crate::trainer::library::{self, ride_key};
use crate::trainer::link::{LinkFailure, SensorLink};
use crate::trainer::runner::{self, Clock, Host, Order, Reply};
use crate::trainer::ant::key as ant_key;
use crate::trainer::course::Course;
use crate::trainer::physics::{bike_kg_or_default, known_rider_kg, Body};
use crate::trainer::session::Session;
use crate::trainer::sim::SimPlan;
use crate::trainer::workouts;

#[cfg(radios)]
pub(crate) mod early;

/// The live values, a few times a second; null when the session is over.
pub const LIVE_EVENT: &str = "training:live";

/// The session's side the commands see.
#[derive(Default)]
pub struct TrainingState {
    /// Orders to the ride's thread; None when no session runs.
    orders: Mutex<Option<Sender<Order>>>,
    #[cfg(radios)]
    early: Mutex<early::EarlyDevices>,
    /// What the screen was last shown, for a screen that comes back.
    live: Mutex<Option<TrainingLive>>,
    /// The running ride's journal: not offered as a left-over one.
    active: Mutex<Option<PathBuf>>,
    /// A quit is waiting for the ride to finish.
    quitting: AtomicBool,
    /// What the open session was connected with, for a device that joins it.
    opened: Mutex<Option<Opened>>,
}

/// What a session was connected with (#430).
#[derive(Debug, Clone, PartialEq, Eq)]
struct Opened {
    /// Its links' time origin: a link that joins counts from it too, or its
    /// readings would fall in other seconds than the rest's.
    epoch: std::time::Instant,
    /// The roles whose links are on the ANT+ stick: its channels open once,
    /// with the first; it is free again once none is left.
    stick: Vec<SensorRole>,
}

#[cfg_attr(radios, allow(dead_code))]
fn unsupported() -> CommandError {
    CommandError::coded("training.unsupported", "Indoor training needs macOS or Linux")
}

fn no_session() -> CommandError {
    CommandError::coded("training.none", "No trainer is connected")
}

fn busy() -> CommandError {
    CommandError::coded("training.busy", "A trainer is connected already")
}

/// Why Bluetooth could not be used, in words the user can act on.
#[cfg_attr(not(radios), allow(dead_code))]
fn link_failure(failure: LinkFailure) -> CommandError {
    match failure {
        LinkFailure::PermissionDenied => CommandError::coded(
            "training.bluetoothDenied",
            "Syzify may not use Bluetooth: allow it in the system's settings (on macOS: System Settings → Privacy & Security → Bluetooth)",
        ),
        LinkFailure::RadioOff => CommandError::coded("training.bluetoothOff", "Bluetooth is off"),
        LinkFailure::AdapterGone => CommandError::coded("training.noBluetooth", "No Bluetooth adapter"),
        LinkFailure::StickGone => CommandError::coded("training.noStick", "No ANT+ stick is plugged in"),
        LinkFailure::StickBusy => CommandError::coded("training.stickBusy", "Another app is using the ANT+ stick"),
        LinkFailure::StickDenied => CommandError::coded("training.stickDenied", "Syzify may not use the ANT+ stick: install the udev rule and plug the stick in again"),
        LinkFailure::Other(why) => why.into(),
    }
}

/// The devices to link: a trainer always (an empty address would search
/// for ever), pedals and a strap when named.
#[cfg_attr(not(radios), allow(dead_code))]
fn targets(trainer: String, pedals: Vec<String>, strap: Option<String>) -> Result<(String, Vec<String>, Option<String>), CommandError> {
    if trainer.trim().is_empty() {
        return Err(CommandError::coded("training.noTrainer", "Pick a trainer to ride with"));
    }
    let pedals: Vec<String> = pedals.into_iter().filter(|a| !a.trim().is_empty()).collect();
    // One pedal device, or the two of a pair (an Assioma Duo over BLE),
    // left first: the order is the caller's word.
    if pedals.len() > 2 {
        return Err(CommandError::coded("training.tooManyPedals", "Pick one pair of pedals"));
    }
    let strap = strap.filter(|a| !a.trim().is_empty());
    // One device, one link: two links on one device would fight over it
    // (and its power would count twice).
    let mut all: Vec<&String> = std::iter::once(&trainer).chain(&pedals).chain(&strap).collect();
    all.sort();
    if all.windows(2).any(|w| w[0] == w[1]) {
        return Err(CommandError::coded("training.sameDevice", "One device was picked twice"));
    }
    Ok((trainer, pedals, strap))
}

fn active_journal(training: &TrainingState) -> Result<Option<PathBuf>, CommandError> {
    Ok(training.active.lock().map_err(|e| e.to_string())?.clone())
}

/// Whether a ride is under way (begun and not over): pairing is not one.
fn ride_running(training: &TrainingState) -> bool {
    training
        .live
        .lock()
        .is_ok_and(|live| live.as_ref().is_some_and(|l| l.phase != TrainingPhase::Pairing))
}

/// Refuses what would end the process under a ride (a restart, an
/// update): the trainer would not be let go and the ride not saved.
pub(crate) fn ensure_no_ride<R: Runtime>(app: &AppHandle<R>) -> Result<(), CommandError> {
    match app.try_state::<TrainingState>() {
        Some(training) if ride_running(&training) => Err(runner::ride_under_way()),
        _ => Ok(()),
    }
}

/// The app is asked to quit (Cmd+Q, the last window closed). A ride under
/// way is finished first — the trainer let go, the ride imported — and
/// `then` quits; returns true when the quit must wait for that. Asked
/// again while it finishes, the app quits at once (the journal stays for
/// next time).
pub(crate) fn finish_before_exit<R: Runtime>(app: &AppHandle<R>, then: impl FnOnce() + Send + 'static) -> bool {
    let Some(training) = app.try_state::<TrainingState>() else { return false };
    if !ride_running(&training) || training.quitting.swap(true, Ordering::SeqCst) {
        return false;
    }
    let Ok(Some(orders)) = training.orders.lock().map(|o| o.clone()) else { return false };
    let (tx, rx) = channel();
    if orders.send(Order::Finish(tx)).is_err() {
        return false;
    }
    std::thread::spawn(move || {
        // The answer comes once the session is over, whatever it was.
        let _ = rx.recv();
        then();
    });
    true
}

/// The app is asked to exit with `code`: whether to hold the exit for the
/// ride (`finish_before_exit`). A restart cannot be held — Tauri ignores
/// `prevent_exit` for it — and `restart_app` refuses under a ride anyway.
pub(crate) fn hold_exit<R: Runtime>(app: &AppHandle<R>, code: Option<i32>, then: impl FnOnce() + Send + 'static) -> bool {
    code != Some(tauri::RESTART_EXIT_CODE) && finish_before_exit(app, then)
}

/// The app is about to exit: the devices its links still hold are let go
/// of, where the system would keep them (see the driver's `let_go`). Not
/// for long: a device that does not answer is left to the system.
pub(crate) fn let_go_of_devices() {
    // Only where there is something to let go of: nothing is waited for
    // in the event loop elsewhere.
    #[cfg(all(radios, target_os = "linux"))]
    tauri::async_runtime::block_on(async {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(6), crate::trainer::ble::driver::let_go()).await;
    });
}

/// `let_go_of_devices` when `exiting`: the event loop's one line, so that
/// what it decides is here.
pub(crate) fn let_go_of_devices_at(exiting: bool) {
    if exiting {
        let_go_of_devices();
    }
}

/// The app's side of a ride.
struct AppHost<'a, R: Runtime> {
    app: &'a AppHandle<R>,
    state: &'a AppState,
    training: &'a TrainingState,
    flight: Option<SingleFlightGuard<'a>>,
    awake: Option<KeepAwake>,
    /// `done` ran: the session's slots are free.
    over: bool,
}

/// A ride thread that panicked never said `done`: the host says it on its
/// way out, or the app would stay "connected" until restarted.
impl<R: Runtime> Drop for AppHost<'_, R> {
    fn drop(&mut self) {
        if !self.over {
            self.done();
        }
    }
}

impl<R: Runtime> Host for AppHost<'_, R> {
    fn begin(&mut self, start_unix: i64, sub_sport: SubSport) -> Result<Option<Journal>, CommandError> {
        let flight = self.state.vault_flight.try_begin_ride().ok_or_else(|| vault_busy_in(&self.state.vault_flight))?;
        ensure_vault_unlocked(self.state)?;
        let app = self.app.clone();
        let key: KeyFn = Box::new(move || ride_key(&app.state::<AppState>()));
        let journal = Journal::create(&self.state.vault_path, start_unix, sub_sport, key)?;
        *self.training.active.lock().map_err(|e| e.to_string())? = Some(journal.path().to_path_buf());
        self.flight = Some(flight);
        self.awake = KeepAwake::start();
        Ok(Some(journal))
    }

    fn finish(&mut self, ride: &Ride, journal: Option<&Path>) -> Result<TrainingFinish, CommandError> {
        let finished = ensure_vault_unlocked(self.state).and_then(|()| library::finish_ride(self.state, ride, journal));
        if matches!(finished, Ok(TrainingFinish { kind: FinishKind::Imported, .. })) {
            let _ = self.app.emit("activities:updated", ());
        }
        finished
    }

    fn discard(&mut self, journal: Option<&Path>) -> Result<(), CommandError> {
        match journal {
            Some(path) => Ok(journal::discard(path)?),
            None => Ok(()),
        }
    }

    fn show(&mut self, live: &TrainingLive) {
        if let Ok(mut last) = self.training.live.lock() {
            *last = Some(live.clone());
        }
        let _ = self.app.emit(LIVE_EVENT, live);
    }

    /// Never waits on the vault (an import, a re-encryption): the ride's
    /// loop drives the trainer.
    fn plugin_still_allowed(&mut self, plugin_id: &str, manifest: &str) -> crate::plugins::devices::Allowed {
        match self.state.db.try_lock() {
            Ok(conn) => crate::plugins::devices::still_allowed(&conn, &self.state.vault_path, plugin_id, manifest),
            Err(_) => crate::plugins::devices::Allowed::Unknown,
        }
    }

    fn rest(&mut self) {
        self.flight = None;
        self.awake = None;
        if let Ok(mut active) = self.training.active.lock() {
            *active = None;
        }
        // A quit that waited for the ride has its answer: one later waits
        // for the next ride.
        self.training.quitting.store(false, Ordering::SeqCst);
    }

    fn done(&mut self) {
        self.over = true;
        self.rest();
        if let Ok(mut live) = self.training.live.lock() {
            *live = None;
        }
        if let Ok(mut opened) = self.training.opened.lock() {
            *opened = None;
        }
        if let Ok(mut orders) = self.training.orders.lock() {
            *orders = None;
        }
        let _ = self.app.emit(LIVE_EVENT, None::<TrainingLive>);
    }
}

fn ensure_free<R: Runtime>(app: &AppHandle<R>) -> Result<(), CommandError> {
    match app.state::<TrainingState>().orders.lock().map_err(|e| e.to_string())?.is_some() {
        true => Err(busy()),
        false => Ok(()),
    }
}

/// Runs `session` on its own thread until it ends.
pub(crate) fn start_session<R: Runtime>(
    app: &AppHandle<R>,
    session: Session,
    clock: impl Clock + Send + 'static,
) -> Result<(), CommandError> {
    let training = app.state::<TrainingState>();
    let mut orders = training.orders.lock().map_err(|e| e.to_string())?;
    if orders.is_some() {
        return Err(busy());
    }
    let (tx, rx) = channel();
    let app = app.clone();
    std::thread::Builder::new()
        .name("syzify-ride".into())
        .spawn(move || {
            let state = app.state::<AppState>();
            let training = app.state::<TrainingState>();
            let mut host =
                AppHost { app: &app, state: state.inner(), training: training.inner(), flight: None, awake: None, over: false };
            runner::run(session, rx, &clock, &mut host);
        })
        .map_err(|e| e.to_string())?;
    *orders = Some(tx);
    Ok(())
}

fn tell<R: Runtime>(app: &AppHandle<R>, order: Order) -> Result<(), CommandError> {
    let sender = app.state::<TrainingState>().orders.lock().map_err(|e| e.to_string())?.clone().ok_or_else(no_session)?;
    sender.send(order).map_err(|_| no_session())
}

/// Sends an order with an answer and waits for it off the async runtime.
async fn ask<R: Runtime, T: Send + 'static>(app: &AppHandle<R>, order: impl FnOnce(Reply<T>) -> Order) -> Result<T, CommandError> {
    let (tx, rx) = channel();
    tell(app, order(tx))?;
    tauri::async_runtime::spawn_blocking(move || rx.recv())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| no_session())?
}

/// What both radios found, by role (Bluetooth first within one), and why
/// the stick did not search along. Bluetooth's failure stands only when
/// ANT+ found nothing either.
#[cfg_attr(not(radios), allow(dead_code))]
/// `held`: the open session holds the stick, which did not search (#430).
fn merge_found(
    ble: Result<Vec<FoundDevice>, CommandError>,
    ant: Result<Vec<FoundDevice>, StickProblem>,
    held: bool,
) -> Result<Found, CommandError> {
    let (ant, stick) = match ant {
        Ok(devices) => (devices, None),
        Err(problem) => (Vec::new(), Some(problem)),
    };
    let mut devices = match ble {
        Ok(devices) => devices,
        Err(e) if ant.is_empty() => return Err(e),
        Err(_) => Vec::new(),
    };
    devices.extend(ant);
    let rank = |r: SensorRole| match r {
        SensorRole::Trainer => 0,
        SensorRole::Pedals => 1,
        SensorRole::Strap => 2,
    };
    devices.sort_by_key(|f| rank(f.role));
    Ok(Found { devices, stick, stick_in_session: held })
}

/// The channels on the stick of the picked devices that go over ANT+ (in
/// pick order), and what the stick is to look for.
type AntPlan = (Vec<Option<usize>>, Vec<crate::trainer::ant::machine::Wanted>);

/// Which picked devices go over ANT+ (their addresses say so). A build
/// without the network key has none to offer.
#[cfg_attr(not(radios), allow(dead_code))]
fn ant_plan(picked: &[(SensorRole, &str)], has_key: bool) -> Result<AntPlan, CommandError> {
    use crate::trainer::ant::{discover::parse_address, machine::Wanted};
    let mut wanted = Vec::new();
    let channels = picked
        .iter()
        .map(|&(role, address)| {
            let sender = parse_address(address)?;
            wanted.push(Wanted { role, number: sender.number });
            Some(wanted.len() - 1)
        })
        .collect();
    if !wanted.is_empty() && !has_key {
        return Err(CommandError::coded("training.noAntKey", "No ANT+ network key yet: enter it on the training screen"));
    }
    Ok((channels, wanted))
}

/// The ANT+ network key to use: this build's, else the one typed in.
fn ant_key(state: &AppState) -> Result<Option<[u8; 8]>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let entered = crate::db::settings::get_setting(&conn, ant_key::SETTING).map_err(|e| e.to_string())?;
    Ok(ant_key::network_key(entered.as_deref()))
}

/// Trainers, power meters and straps advertising now (a few seconds' scan),
/// over Bluetooth and an ANT+ stick at once.
#[tauri::command]
pub async fn training_scan<R: Runtime>(seconds: Option<u32>, app: AppHandle<R>) -> Result<Found, CommandError> {
    #[cfg(radios)]
    {
        let window = std::time::Duration::from_secs(u64::from(seconds.unwrap_or(6).clamp(2, 20)));
        // A key that cannot be read is none: Bluetooth searches anyway. A
        // stick the session holds does not search.
        let held = stick_held(&app.state::<TrainingState>());
        let key = ant_key(&app.state::<AppState>()).ok().flatten().filter(|_| !held);
        let (ble, ant) = tokio::join!(
            crate::trainer::ble::driver::find_devices(window),
            crate::trainer::ant::driver::find_devices(window, key)
        );
        merge_found(ble.map_err(link_failure), ant, held)
    }
    #[cfg(not(radios))]
    {
        let _ = (seconds, app);
        Err(unsupported())
    }
}

/// The device plugins the ride can use now.
fn device_plugins<R: Runtime>(app: &AppHandle<R>) -> Result<Vec<crate::plugins::devices::DevicePlugin>, CommandError> {
    let state = app.state::<AppState>();
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(crate::plugins::devices::list(&conn, &state.vault_path)?)
}

/// The devices of the device plugins advertising now (a few seconds'
/// scan for their services), never a fitness device (#385). None without a
/// device plugin, and no scan then.
#[tauri::command]
pub async fn training_scan_plugin_devices<R: Runtime>(seconds: Option<u32>, app: AppHandle<R>) -> Result<Vec<FoundPluginDevice>, CommandError> {
    let plugins = device_plugins(&app)?;
    if plugins.is_empty() {
        return Ok(Vec::new());
    }
    #[cfg(radios)]
    {
        use crate::trainer::ble::device_machine::PluginFinder;
        let window = std::time::Duration::from_secs(u64::from(seconds.unwrap_or(6).clamp(2, 20)));
        let finder = PluginFinder::new(plugins.iter().map(|p| (p.id.clone(), p.services.clone())).collect());
        let found = crate::trainer::ble::device_driver::find_plugin_devices(window, finder).await.map_err(link_failure)?;
        let name_of = |id: &str| plugins.iter().find(|p| p.id == id).map(|p| p.name.clone()).unwrap_or_default();
        Ok(found
            .into_iter()
            .map(|d| FoundPluginDevice { plugin_name: name_of(&d.plugin_id), plugin_id: d.plugin_id, address: d.address, name: d.name })
            .collect())
    }
    #[cfg(not(radios))]
    {
        let _ = seconds;
        Err(unsupported())
    }
}

#[cfg(radios)]
impl TrainingState {
    /// The devices connected ahead of a ride. A panic under this lock (a
    /// plugin's device is polled there) does not end them for good: what is
    /// kept is a map of links, whole between any two steps.
    fn early(&self) -> std::sync::MutexGuard<'_, early::EarlyDevices> {
        self.early.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

fn no_device_plugin(id: &str) -> CommandError {
    CommandError::coded("training.noDevicePlugin", format!("{id} is not a device plugin the ride can use: turn it on, or check its permissions")).param("id", id)
}

/// The device plugin `id` the ride can use, or why not.
fn device_plugin<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<crate::plugins::devices::DevicePlugin, CommandError> {
    let state = app.state::<AppState>();
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    crate::plugins::devices::find(&conn, &state.vault_path, id)?
        .ok_or_else(|| no_device_plugin(id))
}

/// The devices chosen for the device plugins the ride can use now: each
/// joins a ride as it pairs. What the pairing screen shows before a ride.
#[tauri::command]
pub fn training_chosen_plugin_devices<R: Runtime>(app: AppHandle<R>) -> Result<Vec<ChosenPluginDevice>, CommandError> {
    let state = app.state::<AppState>();
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let mut chosen = Vec::new();
    for plugin in crate::plugins::devices::list(&conn, &state.vault_path)? {
        if let Some(address) = crate::plugins::devices::remembered(&conn, &plugin.id)? {
            let name = crate::plugins::devices::remembered_name(&conn, &plugin.id)?;
            let connect_on_launch = crate::plugins::devices::on_launch(&conn, &plugin.id, &address)?;
            #[cfg(radios)]
            let early = app.state::<TrainingState>().early().live(&plugin.id, &address);
            #[cfg(not(radios))]
            let early = None;
            chosen.push(ChosenPluginDevice { plugin_id: plugin.id, plugin_name: plugin.name, address, name, connect_on_launch, early });
        }
    }
    Ok(chosen)
}

/// A device plugin's saved device is connected when the app starts from
/// now on, and at once; or no more, and let go of (#559).
#[tauri::command]
pub fn training_device_on_launch<R: Runtime>(plugin_id: String, address: String, enabled: bool, app: AppHandle<R>) -> Result<(), CommandError> {
    #[cfg(radios)]
    {
        device_on_launch(&app, &plugin_id, &address, enabled, crate::trainer::ble::device_driver::link)
    }
    #[cfg(not(radios))]
    {
        let _ = (plugin_id, address, enabled, app);
        Err(unsupported())
    }
}

/// The device is connected over the radio `link` starts and the choice
/// kept, or the choice dropped and the device let go. Only the device the
/// plugin holds now can be opted in: a card that went stale must never
/// start another one. A device another plugin is connected to is refused,
/// and the choice not kept: it would do nothing at the next start either.
#[cfg(radios)]
fn device_on_launch<R: Runtime>(
    app: &AppHandle<R>,
    plugin_id: &str,
    address: &str,
    enabled: bool,
    link: impl FnOnce(&crate::plugins::devices::DevicePlugin, &str) -> DeviceRadioBox,
) -> Result<(), CommandError> {
    use crate::plugins::devices;
    let state = app.state::<AppState>();
    ensure_vault_unlocked(&state)?;
    let plugin = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        let plugin = devices::find(&db, &state.vault_path, plugin_id)?.ok_or_else(|| no_device_plugin(plugin_id))?;
        if address.is_empty() || devices::remembered(&db, plugin_id)?.as_deref() != Some(address) {
            return Err(CommandError::coded("training.deviceChanged", "The saved device has changed. Select it again."));
        }
        // Kept before the link is started: the worker's check lets go of a link nobody opted in.
        devices::set_on_launch(&db, plugin_id, enabled.then_some(address))?;
        plugin
    };
    if !enabled {
        app.state::<TrainingState>().early().remove(plugin_id);
        return Ok(());
    }
    // The link is started with the vault let go: nothing that goes wrong there may hold the vault. A device
    // forgotten or changed meanwhile is the worker's check's to let go.
    if let Err(refused) = early::connect(app, &plugin, address, link) {
        devices::set_on_launch(&*state.db.lock().map_err(|e| e.to_string())?, plugin_id, None)?;
        return Err(refused);
    }
    Ok(())
}

/// A device plugin's device joins the ride under way (#385), and is
/// remembered for the next rides, with the name it was found by. Without
/// a ride it is only remembered: chosen ahead, it joins the next ride as
/// that pairs.
#[tauri::command]
pub fn training_add_plugin_device<R: Runtime>(plugin_id: String, address: String, name: Option<String>, app: AppHandle<R>) -> Result<(), CommandError> {
    let plugin = device_plugin(&app, &plugin_id)?;
    if address.is_empty() || address.len() > 128 {
        return Err(CommandError::coded("training.badDevice", "That is not a device address"));
    }
    #[cfg(radios)]
    {
        choose_device(&app, &plugin, &address, name.as_deref(), crate::trainer::ble::device_driver::link)
    }
    #[cfg(not(radios))]
    {
        let _ = (plugin, name);
        Err(unsupported())
    }
}

/// The device joins the ride under way over the radio `link` starts, and
/// is remembered. Without a ride it is only remembered, and no link is
/// started: said by the adding itself, so a ride that ends as the device
/// is chosen refuses nothing.
#[cfg(radios)]
fn choose_device<R: Runtime>(
    app: &AppHandle<R>,
    plugin: &crate::plugins::devices::DevicePlugin,
    address: &str,
    name: Option<&str>,
    link: impl FnOnce(&crate::plugins::devices::DevicePlugin, &str) -> DeviceRadioBox,
) -> Result<(), CommandError> {
    match add_device(app, plugin, address, link) {
        Err(e) if e.code == Some("training.none") => {}
        other => other?,
    }
    let state = app.state::<AppState>();
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    crate::plugins::devices::remember(&conn, &plugin.id, Some(address), name)?;
    // Another device than the one connected ahead: that link goes with its opt-in.
    if !crate::plugins::devices::on_launch(&conn, &plugin.id, address)? {
        app.state::<TrainingState>().early().remove(&plugin.id);
    }
    Ok(())
}

/// The radio of a device plugin's device, as the ride holds it.
#[cfg(radios)]
type DeviceRadioBox = Box<dyn crate::trainer::plugin_device::DeviceRadio>;

/// Starts the device's link (`link`) and its plugin, and hands them to the
/// ride.
#[cfg(radios)]
fn add_device<R: Runtime>(app: &AppHandle<R>, plugin: &crate::plugins::devices::DevicePlugin, address: &str, link: impl FnOnce(&crate::plugins::devices::DevicePlugin, &str) -> DeviceRadioBox) -> Result<(), CommandError> {
    use crate::trainer::plugin_device::PluginDevice;
    let training = app.state::<TrainingState>();
    // No ride, no link started. With one, the link connected ahead (#559) is the ride's from here on: the device
    // is connected once. A new link is started outside the locks.
    let (ride, ahead) = {
        let orders = training.orders.lock().map_err(|e| e.to_string())?;
        (orders.clone().ok_or_else(no_session)?, training.early().take(plugin, address))
    };
    let device = ahead.unwrap_or_else(|| PluginDevice::start(plugin, address, link(plugin, address)));
    // A ride that ended meanwhile takes nothing: the device comes back, and is let go as any other (not here, where
    // its plugin would be waited for).
    if let Err(std::sync::mpsc::SendError(Order::AddDevice(undelivered))) = ride.send(Order::AddDevice(Box::new(device))) {
        early::let_go(Some(*undelivered));
        return Err(no_session());
    }
    Ok(())
}

/// The devices the device plugins were last given join a ride as it pairs,
/// each over the radio `link` starts for it, or over the link it was
/// connected ahead with (#559). Under a session nothing stays connected
/// ahead: a link the session was not handed (its plugin's device could not
/// be read from the vault) is let go.
#[cfg(radios)]
fn add_remembered_devices<R: Runtime>(app: &AppHandle<R>, link: impl Fn(&crate::plugins::devices::DevicePlugin, &str) -> DeviceRadioBox) {
    hand_remembered_devices(app, link);
    app.state::<TrainingState>().early().clear();
}

#[cfg(radios)]
fn hand_remembered_devices<R: Runtime>(app: &AppHandle<R>, link: impl Fn(&crate::plugins::devices::DevicePlugin, &str) -> DeviceRadioBox) {
    let Ok(plugins) = device_plugins(app) else { return };
    for plugin in plugins {
        let remembered = {
            let state = app.state::<AppState>();
            let Ok(conn) = state.db.lock() else { return };
            crate::plugins::devices::remembered(&conn, &plugin.id).ok().flatten()
        };
        if let Some(address) = remembered {
            if let Err(e) = add_device(app, &plugin, &address, &link) {
                eprintln!("device plugin {}: its remembered device not added: {}", plugin.id, e.message);
            }
        }
    }
}

/// A device plugin's device leaves the ride, if one is under way, and is
/// forgotten.
#[tauri::command]
pub fn training_forget_plugin_device<R: Runtime>(plugin_id: String, app: AppHandle<R>) -> Result<(), CommandError> {
    {
        let state = app.state::<AppState>();
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        crate::plugins::devices::remember(&conn, &plugin_id, None, None)?;
        #[cfg(radios)]
        app.state::<TrainingState>().early().remove(&plugin_id);
    }
    match tell(&app, Order::RemoveDevices(plugin_id)) {
        Err(e) if e.code == Some("training.none") => Ok(()),
        other => other,
    }
}

/// Whether ANT+ can be used: the key built in, or typed in.
#[tauri::command]
pub fn training_ant_key(state: State<'_, AppState>) -> Result<AntKeyStatus, CommandError> {
    Ok(AntKeyStatus {
        built_in: ant_key::built_in(),
        known: ant_key(&state)?.is_some(),
        page: ant_key::KEY_PAGE.to_string(),
        agreement: ant_key::AGREEMENT_PAGE.to_string(),
    })
}

/// Keeps the ANT+ network key the user typed in (it must be the one Garmin
/// publishes); None forgets it.
#[tauri::command]
pub fn training_set_ant_key(key: Option<String>, state: State<'_, AppState>) -> Result<(), CommandError> {
    set_ant_key(&state, key, ant_key::KEY_SHA256)
}

/// Keeps `key` if it is the one whose hash is `sha`; None forgets it.
fn set_ant_key(state: &AppState, key: Option<String>, sha: &str) -> Result<(), CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let result = match key {
        Some(text) => {
            let kept = ant_key::checked(&text, sha).ok_or_else(|| CommandError::coded("training.badAntKey", "That is not the ANT+ network key"))?;
            crate::db::settings::set_setting(&conn, ant_key::SETTING, &kept)
        }
        None => crate::db::settings::delete_setting(&conn, ant_key::SETTING),
    };
    Ok(result.map_err(|e| e.to_string())?)
}

/// Links the picked devices (BLE addresses from `training_scan`) and starts
/// pairing. `pedals`: none, one device, or a pair's two (left, right) —
/// summed into one power source.
#[tauri::command]
pub fn training_connect<R: Runtime>(
    trainer: String,
    pedals: Vec<String>,
    strap: Option<String>,
    app: AppHandle<R>,
) -> Result<(), CommandError> {
    #[cfg(radios)]
    {
        use crate::trainer::ant::driver::{self as ant, AntLink};
        use crate::trainer::ble::driver::BleLink;
        use crate::trainer::ble::machine::{Role, Target};
        use crate::trainer::link::TrainerLink;
        use crate::trainer::pedals::PedalPair;
        let (trainer, pedals, strap) = targets(trainer, pedals, strap)?;
        ensure_free(&app)?;
        let epoch = std::time::Instant::now();
        // The ANT+ devices share the stick, a channel each.
        let mut picked = vec![(SensorRole::Trainer, trainer.as_str())];
        picked.extend(pedals.iter().map(|a| (SensorRole::Pedals, a.as_str())));
        picked.extend(strap.iter().map(|a| (SensorRole::Strap, a.as_str())));
        let key = ant_key(&app.state::<AppState>())?;
        let (channels, wanted) = ant_plan(&picked, key.is_some())?;
        let opened = Opened { epoch, stick: picked.iter().zip(&channels).filter(|(_, ch)| ch.is_some()).map(|(p, _)| p.0).collect() };
        let mut on_stick: Vec<Option<AntLink>> = match (wanted.is_empty(), key) {
            (false, Some(key)) => ant::start(wanted, key, epoch).into_iter().map(Some).collect(),
            _ => Vec::new(),
        };
        // Each pick's own link on the stick, by its place among the picks.
        let mut by_pick: Vec<Option<AntLink>> = channels.iter().map(|ch| ch.and_then(|ch| on_stick[ch].take())).collect();
        let ble = |role, address: String| BleLink::start(Target { role, address: Some(address), name_contains: None }, epoch);
        let trainer: Box<dyn TrainerLink> = match by_pick[0].take() {
            Some(link) => Box::new(link),
            None => Box::new(ble(Role::Trainer, trainer)),
        };
        let mut sensor = |pick: usize, role, address: String| -> Box<dyn SensorLink> {
            match by_pick[pick].take() {
                Some(link) => Box::new(link),
                None => Box::new(ble(role, address)),
            }
        };
        let strap_pick = 1 + pedals.len();
        let mut sides = pedals.into_iter().enumerate().map(|(i, a)| sensor(1 + i, Role::Pedals, a)).collect::<Vec<_>>().into_iter();
        let pedals = match (sides.next(), sides.next()) {
            (Some(left), Some(right)) => Some(Box::new(PedalPair::new(left, right)) as Box<dyn SensorLink>),
            (one, _) => one,
        };
        let strap = strap.map(|a| sensor(strap_pick, Role::Heart, a));
        let session = Session::pairing(trainer, pedals, strap);
        start_session(&app, session, runner::SystemClock::new(epoch))?;
        *app.state::<TrainingState>().opened.lock().map_err(|e| e.to_string())? = Some(opened);
        add_remembered_devices(&app, crate::trainer::ble::device_driver::link);
        Ok(())
    }
    #[cfg(not(radios))]
    {
        targets(trainer, pedals, strap)?;
        ensure_free(&app)?;
        Err(unsupported())
    }
}

/// Whether the open session holds the ANT+ stick.
fn stick_held(training: &TrainingState) -> bool {
    training.opened.lock().is_ok_and(|o| o.as_ref().is_some_and(|o| !o.stick.is_empty()))
}

/// The addresses of a device joining the session: a strap's one, or pedals'
/// one or a pair's two (left, right). Never a trainer.
fn joining(role: SensorRole, addresses: Vec<String>) -> Result<Vec<String>, CommandError> {
    let most = match role {
        SensorRole::Trainer => return Err(CommandError::coded("training.trainerFixed", "The trainer is not changed in a session: disconnect first")),
        SensorRole::Pedals => 2,
        SensorRole::Strap => 1,
    };
    let addresses: Vec<String> = addresses.into_iter().filter(|a| !a.trim().is_empty()).collect();
    let bad = addresses.is_empty() || addresses.len() > most || addresses.iter().any(|a| a.len() > 128);
    if bad || addresses.windows(2).any(|w| w[0] == w[1]) {
        return Err(CommandError::coded("training.badDevice", "That is not a device address"));
    }
    Ok(addresses)
}

/// The session's epoch, for a device of `role` joining it. One that goes on
/// the stick takes it: a session holds it once, its channels opened with
/// its first device on it.
fn reserve(training: &TrainingState, role: SensorRole, on_stick: bool) -> Result<std::time::Instant, CommandError> {
    let mut opened = training.opened.lock().map_err(|e| e.to_string())?;
    let opened = opened.as_mut().ok_or_else(no_session)?;
    if on_stick && !opened.stick.is_empty() {
        return Err(CommandError::coded("training.stickHeld", "The ANT+ stick is in use by this session: add a Bluetooth device, or disconnect first"));
    }
    if on_stick {
        opened.stick.push(role);
    }
    Ok(opened.epoch)
}

/// `role`'s device is off the stick (refused, or removed) in the session of
/// `epoch`, if it is still open: not a later one's.
fn release_stick(training: &TrainingState, role: SensorRole, epoch: Option<std::time::Instant>) {
    let _ = training.opened.lock().map(|mut opened| {
        opened.iter_mut().filter(|o| epoch.is_none_or(|e| e == o.epoch)).for_each(|o| o.stick.retain(|&r| r != role))
    });
}

/// One link for a device joining the session: each address on the stick
/// where the plan puts it, else over Bluetooth; a pair's two pedals summed
/// into one power source.
#[cfg_attr(not(radios), allow(dead_code))]
fn sensor_link(
    addresses: Vec<String>,
    (channels, wanted): AntPlan,
    on_stick: impl FnOnce(Vec<crate::trainer::ant::machine::Wanted>) -> Vec<Box<dyn SensorLink>>,
    mut ble: impl FnMut(String) -> Box<dyn SensorLink>,
) -> Box<dyn SensorLink> {
    let mut stick: Vec<Option<Box<dyn SensorLink>>> = match wanted.is_empty() {
        true => Vec::new(),
        false => on_stick(wanted).into_iter().map(Some).collect(),
    };
    let mut links: Vec<Box<dyn SensorLink>> = addresses
        .into_iter()
        .zip(channels)
        .map(|(address, ch)| ch.and_then(|ch| stick.get_mut(ch)?.take()).unwrap_or_else(|| ble(address)))
        .collect();
    let first = links.remove(0);
    match links.pop() {
        Some(right) => Box::new(crate::trainer::pedals::PedalPair::new(first, right)),
        None => first,
    }
}

/// The links of a device joining the session: `(role, addresses, plan, key,
/// epoch)`.
#[cfg_attr(not(radios), allow(dead_code))]
type Radios = fn(SensorRole, Vec<String>, AntPlan, Option<[u8; 8]>, std::time::Instant) -> Box<dyn SensorLink>;

/// The radios: the stick's driver and Bluetooth, counting from the session's
/// epoch.
#[cfg(radios)]
fn radios(role: SensorRole, addresses: Vec<String>, plan: AntPlan, key: Option<[u8; 8]>, epoch: std::time::Instant) -> Box<dyn SensorLink> {
    use crate::trainer::ant::driver as ant;
    use crate::trainer::ble::driver::BleLink;
    use crate::trainer::ble::machine::{Role, Target};
    let role = if role == SensorRole::Pedals { Role::Pedals } else { Role::Heart };
    let on_stick = |wanted| key.map_or_else(Vec::new, |key| ant::start(wanted, key, epoch).into_iter().map(|l| Box::new(l) as Box<dyn SensorLink>).collect());
    let ble = |address| Box::new(BleLink::start(Target { role, address: Some(address), name_contains: None }, epoch)) as Box<dyn SensorLink>;
    sensor_link(addresses, plan, on_stick, ble)
}

/// Hands a device joining the session to it, its links started by `radios`
/// (over ANT+ with `key`).
#[cfg_attr(not(radios), allow(dead_code))]
async fn add_sensor<R: Runtime>(
    app: &AppHandle<R>,
    role: SensorRole,
    addresses: Vec<String>,
    key: Option<[u8; 8]>,
    radios: Radios,
) -> Result<(), CommandError> {
    let addresses = joining(role, addresses)?;
    let picked: Vec<(SensorRole, &str)> = addresses.iter().map(|a| (role, a.as_str())).collect();
    let plan = ant_plan(&picked, key.is_some())?;
    let on_stick = !plan.1.is_empty();
    let epoch = reserve(&app.state::<TrainingState>(), role, on_stick)?;
    let link = radios(role, addresses, plan, key, epoch);
    let joined = ask(app, move |tx| Order::AddSensor(role, link, tx)).await;
    if joined.is_err() && on_stick {
        release_stick(&app.state::<TrainingState>(), role, Some(epoch));
    }
    joined
}

/// A strap (at any time) or pedals (before the ride) leave the open session
/// (#430): one that never worked, or someone else's. Another may join then.
#[tauri::command]
pub async fn training_remove_sensor<R: Runtime>(role: SensorRole, app: AppHandle<R>) -> Result<(), CommandError> {
    ask(&app, move |tx| Order::RemoveSensor(role, tx)).await?;
    release_stick(&app.state::<TrainingState>(), role, None);
    Ok(())
}

/// A strap (at any time) or pedals (before the ride) join the open session
/// (#430), over Bluetooth, or over ANT+ while the session does not hold the
/// stick. `addresses`: the strap's, or the pedals' one or a pair's two.
#[tauri::command]
pub async fn training_add_sensor<R: Runtime>(role: SensorRole, addresses: Vec<String>, app: AppHandle<R>) -> Result<(), CommandError> {
    let addresses = joining(role, addresses)?;
    #[cfg(radios)]
    {
        let key = ant_key(&app.state::<AppState>())?;
        add_sensor(&app, role, addresses, key, radios).await
    }
    #[cfg(not(radios))]
    {
        let _ = (addresses, app);
        Err(unsupported())
    }
}

#[tauri::command]
pub async fn training_begin<R: Runtime>(app: AppHandle<R>) -> Result<(), CommandError> {
    ask(&app, Order::Begin).await
}

#[tauri::command]
pub fn training_lap<R: Runtime>(app: AppHandle<R>) -> Result<(), CommandError> {
    tell(&app, Order::Lap)
}

#[tauri::command]
pub fn training_pause<R: Runtime>(app: AppHandle<R>) -> Result<(), CommandError> {
    tell(&app, Order::Pause)
}

#[tauri::command]
pub fn training_resume<R: Runtime>(app: AppHandle<R>) -> Result<(), CommandError> {
    tell(&app, Order::Resume)
}

/// ERG: hold `watts` (1 to 2000); None rides free.
#[tauri::command]
pub fn training_set_target<R: Runtime>(watts: Option<u32>, app: AppHandle<R>) -> Result<(), CommandError> {
    let target = match watts {
        None => None,
        Some(w) if (1..=u32::from(MAX_TARGET)).contains(&w) => Some(w as u16),
        Some(w) => {
            return Err(CommandError::coded("training.badTarget", format!("A target of {w} W is out of range")).param("watts", w));
        }
    };
    tell(&app, Order::SetTarget(target))
}

/// Ends the ride: lets the trainer go, imports the ride.
#[tauri::command]
pub async fn training_finish<R: Runtime>(app: AppHandle<R>) -> Result<TrainingFinish, CommandError> {
    ask(&app, Order::Finish).await
}

/// Ends the ride and throws it away.
#[tauri::command]
pub async fn training_discard<R: Runtime>(app: AppHandle<R>) -> Result<(), CommandError> {
    ask(&app, Order::Discard).await
}

/// Drops the links before a ride began.
#[tauri::command]
pub async fn training_leave<R: Runtime>(app: AppHandle<R>) -> Result<(), CommandError> {
    ask(&app, Order::Leave).await
}

/// What the screen was last shown; None when no session runs.
#[tauri::command]
pub fn training_live(training: State<'_, TrainingState>) -> Result<Option<TrainingLive>, CommandError> {
    Ok(training.live.lock().map_err(|e| e.to_string())?.clone())
}

/// The rider's current FTP (the newest ride's), for power zones.
#[tauri::command]
pub fn training_ftp(state: State<'_, AppState>) -> Result<Option<f64>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let rides = crate::models::activity::SportType::family("ride");
    Ok(crate::db::activities::latest_ftp(&conn, rides).map_err(|e| e.to_string())?)
}

/// The HR zones a ride now will be read by (the last a device recorded
/// with a ride, else with a run), for the heart rate's color on the ride's
/// screen (#551): rows shaped like an activity's, with no time in them.
/// Empty with none recorded.
#[tauri::command]
pub fn training_hr_zones(state: State<'_, AppState>) -> Result<Vec<TimeInZone>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let now = chrono::Utc::now().timestamp_millis() as f64 / 1000.0;
    Ok(crate::db::training_load::hr_zones_of_a_ride_at(&conn, now).map_err(|e| e.to_string())?)
}

fn workouts_dir(state: &AppState) -> Result<Option<String>, CommandError> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(crate::db::settings::get_setting(&conn, workouts::DIR_SETTING).map_err(|e| e.to_string())?)
}

/// The workouts folder and its workouts, each file read: off the main
/// thread.
#[tauri::command]
pub async fn training_workouts<R: Runtime>(app: AppHandle<R>) -> Result<WorkoutList, CommandError> {
    let dir = workouts_dir(&app.state::<AppState>())?;
    let Some(folder) = dir.clone() else { return Ok(WorkoutList { dir, missing: false, workouts: Vec::new() }) };
    let read = move || (!Path::new(&folder).is_dir(), workouts::list(Path::new(&folder)));
    let (missing, workouts) = tauri::async_runtime::spawn_blocking(read).await.map_err(|e| e.to_string())?;
    Ok(WorkoutList { dir, missing, workouts })
}

#[tauri::command]
pub fn training_set_workouts_dir(dir: String, state: State<'_, AppState>) -> Result<(), CommandError> {
    // Absolute: a relative one would mean wherever the app was started.
    if !Path::new(&dir).is_absolute() || !Path::new(&dir).is_dir() {
        return Err(CommandError::coded("training.notAFolder", format!("{dir} is not a folder")).param("path", dir));
    }
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(crate::db::settings::set_setting(&conn, workouts::DIR_SETTING, &dir).map_err(|e| e.to_string())?)
}

/// ERG follows the workout at `path` in the workouts folder, in watts
/// from the FTP of the latest ride.
#[tauri::command]
pub async fn training_start_workout<R: Runtime>(path: String, app: AppHandle<R>) -> Result<(), CommandError> {
    let ftp = training_ftp(app.state())?;
    start_workout(&app, path, ftp).await
}

async fn start_workout<R: Runtime>(app: &AppHandle<R>, path: String, ftp: Option<f64>) -> Result<(), CommandError> {
    let dir = workouts_dir(&app.state::<AppState>())?
        .ok_or_else(|| CommandError::coded("training.noWorkoutsDir", "Pick a folder of workouts first"))?;
    let ftp = ftp.map(|f| f.round().clamp(1.0, f64::from(MAX_TARGET)) as u16);
    let ftp = ftp.ok_or_else(|| CommandError::coded("training.noFtpForWorkout", "A workout needs an FTP, and none was found in your rides"))?;
    let (plan, name) = tauri::async_runtime::spawn_blocking(move || workouts::load(Path::new(&dir), &path)).await.map_err(|e| e.to_string())??;
    tell(app, Order::SetWorkout(plan.workout(&name, ftp)))
}

/// Rides a crash or a closed app left unfinished. Each journal is read
/// whole (and opened, when sealed): off the main thread.
#[tauri::command]
pub async fn training_pending<R: Runtime>(app: AppHandle<R>) -> Result<Vec<PendingRide>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let active = active_journal(&app.state::<TrainingState>())?;
        Ok(library::pending(&app.state::<AppState>(), active.as_deref()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn training_finish_pending<R: Runtime>(start_unix: i64, app: AppHandle<R>) -> Result<TrainingFinish, CommandError> {
    let handle = app.clone();
    let finished = tauri::async_runtime::spawn_blocking(move || {
        let state = handle.state::<AppState>();
        ensure_vault_unlocked(&state)?;
        let active = active_journal(&handle.state::<TrainingState>())?;
        library::finish_pending(&state, active.as_deref(), start_unix)
    })
    .await
    .map_err(|e| e.to_string())??;
    if finished.kind == FinishKind::Imported {
        let _ = app.emit("activities:updated", ());
    }
    Ok(finished)
}

#[tauri::command]
pub fn training_discard_pending(
    start_unix: i64,
    state: State<'_, AppState>,
    training: State<'_, TrainingState>,
) -> Result<(), CommandError> {
    library::discard_pending(&state, active_journal(&training)?.as_deref(), start_unix)
}

/// How many rides the course picker lists at most (#366).
const COURSE_CANDIDATES: usize = 100;
/// A GPX route bigger than this is no route.
const MAX_GPX_BYTES: u64 = 50 * 1024 * 1024;
/// The points of a course the screen draws.
const PREVIEW_POINTS: usize = 600;

/// The rides of the vault a SIM ride can follow: rides with a track,
/// newest first, by title or place (#366).
#[tauri::command]
pub fn training_course_candidates(query: Option<String>, state: State<'_, AppState>) -> Result<Vec<CourseCandidate>, CommandError> {
    ensure_vault_unlocked(&state)?;
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let (rides, query) = (crate::models::activity::SportType::family("ride"), query.as_deref().unwrap_or(""));
    Ok(crate::db::activities::course_candidates(&conn, rides, query, COURSE_CANDIDATES).map_err(|e| e.to_string())?)
}

/// The course a source gives, ridden the way it was recorded or the other
/// way (#491), and its name.
fn course_of(state: &AppState, source: &CourseSource, reversed: bool) -> Result<(Course, Option<String>), CommandError> {
    let (course, name) = load_course(state, source, MAX_GPX_BYTES)?;
    Ok((if reversed { course.reversed() } else { course }, name))
}

/// The course a source gives, and its name.
fn load_course(state: &AppState, source: &CourseSource, max_gpx: u64) -> Result<(Course, Option<String>), CommandError> {
    ensure_vault_unlocked(state)?;
    match source {
        CourseSource::Activity { id } => {
            let (of, geo, title) = {
                let conn = state.db.lock().map_err(|e| e.to_string())?;
                let of = crate::db::activities::sport_and_device(&conn, id).map_err(|e| e.to_string())?;
                let geo = crate::db::trackpoints::get_track_geometry(&conn, id).map_err(|e| e.to_string())?;
                (of, geo, crate::db::activities::title_of(&conn, id).map_err(|e| e.to_string())?)
            };
            let (sport, device) = of.unwrap_or_default();
            Ok((Course::from_activity(&sport, device.as_deref(), &geo)?, title))
        }
        CourseSource::Gpx { path } => {
            use std::io::Read;
            let path = Path::new(path);
            let too_big = || {
                let mb = max_gpx / (1024 * 1024);
                CommandError::coded("course.tooBig", format!("A route file can be at most {mb} MB")).param("mb", mb)
            };
            // A file, not a device or a pipe that never ends, and read no
            // further than the limit: one past it is too big, however big
            // it is or grows meanwhile.
            if !std::fs::metadata(path).map_err(|e| e.to_string())?.is_file() {
                return Err(format!("{} is not a file", path.display()).into());
            }
            let mut bytes = Vec::new();
            std::fs::File::open(path).map_err(|e| e.to_string())?.take(max_gpx + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
            if bytes.len() as u64 > max_gpx {
                return Err(too_big());
            }
            let name = path.file_stem().map(|s| s.to_string_lossy().into_owned());
            Ok((Course::from_gpx(&bytes)?, name))
        }
    }
}

/// A course as the screen draws it before the ride (#366), `reversed` to
/// ride it the other way. Off the async runtime's threads: a route file may
/// be big.
#[tauri::command]
pub async fn training_course<R: Runtime>(source: CourseSource, reversed: bool, app: AppHandle<R>) -> Result<CoursePreview, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let (course, name) = course_of(&app.state::<AppState>(), &source, reversed)?;
        Ok(preview(&course, name))
    })
    .await.map_err(|e| e.to_string())?
}

/// How far, metres, the drawn track may stray from the course's points.
const TRACK_TOLERANCE_M: f64 = 1.5;

/// The course the SIM ride follows, for the screen (#408): every bend of it,
/// for a line on the road and a camera that turns with it, and to draw the
/// map again after the screen was reloaded mid-ride. None without a session
/// or a course. Simplified off the ride's loop.
#[tauri::command]
pub async fn training_sim_track<R: Runtime>(app: AppHandle<R>) -> Result<Option<SimTrack>, CommandError> {
    let plan = match ask(&app, Order::SimPlan).await {
        Err(e) if e.code == no_session().code => return Ok(None),
        plan => plan?,
    };
    let Some((course_id, plan)) = plan else { return Ok(None) };
    tauri::async_runtime::spawn_blocking(move || {
        let course = &plan.course;
        Some(SimTrack {
            course_id,
            start_on_source_m: course.start_on_source_m(),
            total_m: course.total_m(),
            has_elevation: course.has_elevation(),
            simulated: course.simulated(),
            points: course.track(TRACK_TOLERANCE_M),
            profile: course.profile(),
        })
    })
    .await
    .map_err(|e| CommandError::from(e.to_string()))
}

fn preview(course: &Course, name: Option<String>) -> CoursePreview {
    let points = course
        .sample(PREVIEW_POINTS)
        .into_iter()
        .map(|p| CourseSample { distance_m: p.distance_m, lat: p.lat, lon: p.lon, elevation_m: p.elevation_m, grade_pct: p.grade_pct })
        .collect();
    CoursePreview { name, total_m: course.total_m(), has_elevation: course.has_elevation(), simulated: course.simulated(), points }
}

/// Ride `source` from `start_m` to `finish_m` on the bike `gear_id` (#366),
/// `reversed` the other way, the two counted from what was its end:
/// the rider's weight and height from the Profile, the bike's weight from
/// the Garage. The trainer is sent the rider's weight whenever it is known,
/// with the bike's or an average bike's — the one the physics rides with —
/// so it never keeps another app's.
#[tauri::command]
pub async fn training_start_course<R: Runtime>(
    source: CourseSource,
    reversed: bool,
    start_m: f64,
    finish_m: f64,
    gear_id: Option<String>,
    app: AppHandle<R>,
) -> Result<(), CommandError> {
    let handle = app.clone();
    let plan = move || sim_plan(&handle.state::<AppState>(), &source, reversed, start_m, finish_m, gear_id.as_deref());
    let plan = tauri::async_runtime::spawn_blocking(plan).await.map_err(|e| e.to_string())??;
    tell(&app, Order::SetSim(Box::new(plan)))
}

fn sim_plan(state: &AppState, source: &CourseSource, reversed: bool, start_m: f64, finish_m: f64, gear_id: Option<&str>) -> Result<SimPlan, CommandError> {
    let (course, _) = course_of(state, source, reversed)?;
    let course = course.window(start_m, finish_m)?;
    let (rider, bike_kg) = {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        let rider = crate::db::rider::get(&conn).map_err(|e| e.to_string())?;
        let bike = match gear_id {
            Some(id) => crate::db::gear::get(&conn, id).map_err(|e| e.to_string())?.and_then(|g| g.weight_kg),
            None => None,
        };
        (rider, bike)
    };
    let body = Body::new(rider.weight_kg, bike_kg, rider.height_cm.map(|h| h / 100.0));
    let grams = |kg: f64| (kg * 1000.0).round() as u32;
    let weight_g = known_rider_kg(rider.weight_kg).map(|r| (grams(r), grams(bike_kg_or_default(bike_kg))));
    Ok(SimPlan { course, body, weight_g })
}

/// No course any more: the brake is let go, and ERG, a workout or another
/// route can take the trainer (#366).
#[tauri::command]
pub fn training_clear_course<R: Runtime>(app: AppHandle<R>) -> Result<(), CommandError> {
    tell(&app, Order::ClearSim)
}

/// The share of the course's grade the trainer is sent, 0–100 % (#366).
#[tauri::command]
pub fn training_set_difficulty<R: Runtime>(pct: u32, app: AppHandle<R>) -> Result<(), CommandError> {
    if pct > 100 {
        return Err(CommandError::coded("training.badDifficulty", format!("A difficulty of {pct} % is out of range")).param("pct", pct));
    }
    tell(&app, Order::SetDifficulty(pct as u8))
}

/// Virtual gears on or off for the route under way (#384).
#[tauri::command]
pub fn training_set_gears<R: Runtime>(on: bool, app: AppHandle<R>) -> Result<(), CommandError> {
    tell(&app, Order::SetGears(on))
}

/// So many virtual gears harder (negative: easier), at most the table's
/// span either way (#384).
#[tauri::command]
pub fn training_shift<R: Runtime>(by: i32, app: AppHandle<R>) -> Result<(), CommandError> {
    let span = i32::from(crate::trainer::gears::GEARS);
    if by == 0 || by.abs() > span {
        return Err(CommandError::coded("training.badShift", format!("A shift of {by} gears is out of range")).param("by", by));
    }
    tell(&app, Order::Shift(by as i8))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{EncryptionScopes, VaultLock};
    use crate::test_support::{mock_app_at, ScratchDir};
    use crate::trainer::fake::{FakeConfig, FakeTrainer};
    use crate::trainer::journal::{fixed, Second};
    use crate::trainer::runner::test_clock::StepClock;
    use std::sync::Arc;
    use std::time::{Duration, Instant};
    use tauri::async_runtime::block_on;

    /// 2026-11-11 18:00:00 UTC.
    const START: i64 = 1_794_420_000;

    fn app_at(vault: &Path) -> tauri::App<tauri::test::MockRuntime> {
        let app = mock_app_at(vault);
        app.manage(TrainingState::default());
        app
    }

    fn lock(activities: bool) -> VaultLock {
        VaultLock {
            salt: String::new(),
            verifier: String::new(),
            nonce: String::new(),
            created_at: String::new(),
            scopes: EncryptionScopes { activities, database: false, photos: !activities },
            disabling: None,
        }
    }

    /// Waits (a real 20 s at most) until the screen was shown `what`.
    fn wait_for(app: &tauri::App<tauri::test::MockRuntime>, what: impl Fn(&TrainingLive) -> bool) -> TrainingLive {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if let Some(live) = training_live(app.state()).unwrap() {
                if what(&live) {
                    return live;
                }
            }
            assert!(Instant::now() < deadline, "never shown");
            std::thread::yield_now();
        }
    }

    fn avanti() -> Box<FakeTrainer> {
        Box::new(FakeTrainer::new(FakeConfig::elite_avanti(85)))
    }

    /// A left-over journal of `seconds` seconds at 180 W.
    fn left_over_ride(vault: &Path, start: i64, key: Option<[u8; 32]>, seconds: u32) {
        let mut j = Journal::create(vault, start, SubSport::IndoorCycling, fixed(key)).unwrap();
        for t in 0..seconds {
            let sample = crate::trainer::fit::Sample { t, watts: Some(180), ..Default::default() };
            j.append(&journal::Entry::Second(Second { sample, ..Second::default() })).unwrap();
        }
    }

    #[test]
    fn the_rides_key_is_none_off_scope_and_an_error_while_locked() {
        let vault = ScratchDir::new("training_key");
        let app = app_at(&vault);
        let state = app.state::<AppState>();
        assert_eq!(ride_key(&state), Ok(None), "no encryption");
        crate::crypto::write_vault_lock(&vault, &lock(false)).unwrap();
        assert_eq!(ride_key(&state), Ok(None), "photos only: rides stay plain");
        crate::crypto::write_vault_lock(&vault, &lock(true)).unwrap();
        assert!(ride_key(&state).is_err(), "activities encrypted, vault locked");
        *state.encryption_key.lock().unwrap() = Some([3; 32]);
        assert_eq!(ride_key(&state), Ok(Some([3; 32])));
    }

    #[test]
    fn a_ride_through_the_commands() {
        let vault = ScratchDir::new("training_ride");
        let app = app_at(&vault);
        let handle = app.handle().clone();
        assert_eq!(training_lap(handle.clone()).unwrap_err().code, Some("training.none"));
        assert_eq!(training_live(app.state()).unwrap(), None);

        let clock = StepClock::new();
        clock.stop_at.store(5_000, Ordering::SeqCst);
        start_session(&handle, Session::pairing(avanti(), None, None), clock.clone()).unwrap();
        let again = start_session(&handle, Session::pairing(avanti(), None, None), clock.clone());
        assert_eq!(again.unwrap_err().code, Some("training.busy"));
        assert_eq!(ensure_free(&handle).unwrap_err().code, Some("training.busy"));
        wait_for(&app, |l| l.phase == crate::models::training::TrainingPhase::Pairing);

        block_on(training_begin(handle.clone())).unwrap();
        let state = app.state::<AppState>();
        assert!(state.vault_flight.try_begin().is_none(), "the ride holds the vault");
        // The running ride is not a left-over one.
        assert!(block_on(training_pending(handle.clone())).unwrap().is_empty());
        assert_eq!(journal::pending(&vault).len(), 1);
        let active = journal::start_of(&journal::pending(&vault)[0]).unwrap();
        assert_eq!(
            training_discard_pending(active, app.state(), app.state()).unwrap_err().code,
            Some("training.riding")
        );
        let finish_running = block_on(training_finish_pending(active, handle.clone()));
        assert_eq!(finish_running.unwrap_err().code, Some("training.riding"));
        assert_eq!(block_on(training_leave(handle.clone())).unwrap_err().code, Some("training.riding"));

        clock.stop_at.store(65_000, Ordering::SeqCst);
        wait_for(&app, |l| l.ride_s >= 50);
        training_lap(handle.clone()).unwrap();
        training_pause(handle.clone()).unwrap();
        training_resume(handle.clone()).unwrap();
        // Free: letting the trainer go takes time of its own.
        clock.stop_at.store(u64::MAX, Ordering::SeqCst);
        let finished = block_on(training_finish(handle.clone())).unwrap();
        assert_eq!(finished.kind, FinishKind::Imported);
        let id = finished.activity_id.expect("the new activity");
        let conn = state.db.lock().unwrap();
        let sport: String = conn.query_row("SELECT sport_type FROM activity WHERE id = ?1", [&id], |r| r.get(0)).unwrap();
        assert_eq!(sport, "indoor_ride");
        drop(conn);
        assert_eq!(training_ftp(app.state()).unwrap(), None, "no FTP known yet");
        let set_ftp = "UPDATE activity SET threshold_power_w = 254 WHERE id = ?1";
        state.db.lock().unwrap().execute(set_ftp, [&id]).unwrap();
        assert_eq!(training_ftp(app.state()).unwrap(), Some(254.0));
        // The heart rate's zones on the ride's screen: none recorded yet, then a watch's of an old ride.
        assert!(training_hr_zones(app.state()).unwrap().is_empty());
        {
            let conn = state.db.lock().unwrap();
            conn.execute("INSERT INTO activity (id, start_time, sport_type, duration_s) VALUES ('watch', '2020-01-01T09:00:00Z', 'ride', 3600)", []).unwrap();
            for (index, top) in [Some(100.0), Some(120.0), Some(140.0), Some(160.0), Some(180.0), Some(190.0), None].into_iter().enumerate() {
                let row = "INSERT INTO time_in_zone (activity_id, zone_type, zone_index, time_s, zone_high_boundary) VALUES ('watch', 'hr', ?1, 0, ?2)";
                conn.execute(row, rusqlite::params![index as i64, top]).unwrap();
            }
        }
        let zones = training_hr_zones(app.state()).unwrap();
        assert_eq!(zones.iter().map(|z| z.zone_high_boundary).collect::<Vec<_>>(), [Some(100.0), Some(120.0), Some(140.0), Some(160.0), Some(180.0), Some(190.0), None]);

        // The ride over, the session goes on with its devices (#429): the
        // vault is free, no journal is left, nothing is under way.
        assert_eq!(training_live(app.state()).unwrap().map(|l| l.phase), Some(TrainingPhase::Pairing));
        assert!(state.vault_flight.try_begin().is_some());
        assert!(journal::pending(&vault).is_empty());
        assert!(block_on(training_pending(handle.clone())).unwrap().is_empty());
        assert_eq!(*app.state::<TrainingState>().active.lock().unwrap(), None, "no journal is the running ride's");
        ensure_no_ride(&handle).unwrap();
        assert_eq!(ensure_free(&handle).unwrap_err().code, Some("training.busy"), "connected still");
        // Disconnect: nothing runs.
        block_on(training_leave(handle.clone())).unwrap();
        assert_eq!(training_live(app.state()).unwrap(), None);
        assert_eq!(training_pause(handle.clone()).unwrap_err().code, Some("training.none"));
        ensure_free(&handle).unwrap();
    }

    #[test]
    fn a_ride_discarded_or_left_through_the_commands() {
        let vault = ScratchDir::new("training_discard");
        let app = app_at(&vault);
        let handle = app.handle().clone();
        let clock = StepClock::new();
        clock.stop_at.store(3_000, Ordering::SeqCst);
        start_session(&handle, Session::pairing(avanti(), None, None), clock.clone()).unwrap();
        wait_for(&app, |_| true);
        block_on(training_leave(handle.clone())).unwrap();
        assert_eq!(training_live(app.state()).unwrap(), None);

        // Discarded before it began: no journal to remove.
        let clock = StepClock::new();
        clock.stop_at.store(3_000, Ordering::SeqCst);
        start_session(&handle, Session::pairing(avanti(), None, None), clock.clone()).unwrap();
        wait_for(&app, |_| true);
        clock.stop_at.store(u64::MAX, Ordering::SeqCst);
        block_on(training_discard(handle.clone())).unwrap();
        assert!(journal::pending(&vault).is_empty());
        block_on(training_leave(handle.clone())).unwrap();

        let clock = StepClock::new();
        clock.stop_at.store(3_000, Ordering::SeqCst);
        start_session(&handle, Session::pairing(avanti(), None, None), clock.clone()).unwrap();
        block_on(training_begin(handle.clone())).unwrap();
        clock.stop_at.store(u64::MAX, Ordering::SeqCst);
        block_on(training_discard(handle.clone())).unwrap();
        assert!(journal::pending(&vault).is_empty());
        assert_eq!(training_live(app.state()).unwrap().map(|l| l.phase), Some(TrainingPhase::Pairing), "discarded, still connected");
        block_on(training_leave(handle.clone())).unwrap();
        let n: i64 = app.state::<AppState>().db.lock().unwrap().query_row("SELECT COUNT(*) FROM activity", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    fn a_begin_on_a_busy_vault_is_refused_and_the_session_pairs_on() {
        let vault = ScratchDir::new("training_busy");
        let app = app_at(&vault);
        let handle = app.handle().clone();
        let clock = StepClock::new();
        clock.stop_at.store(3_000, Ordering::SeqCst);
        start_session(&handle, Session::pairing(avanti(), None, None), clock.clone()).unwrap();
        {
            let state = app.state::<AppState>();
            let _backup = state.vault_flight.try_begin().unwrap();
            assert_eq!(block_on(training_begin(handle.clone())).unwrap_err(), crate::commands::vault_busy());
        }
        // Locked: the activities scope on, no key.
        crate::crypto::write_vault_lock(&vault, &lock(true)).unwrap();
        assert_eq!(block_on(training_begin(handle.clone())).unwrap_err().code, Some("vault.locked"));
        assert!(app.state::<AppState>().vault_flight.try_begin().is_some(), "a refused begin keeps nothing");
        block_on(training_leave(handle)).unwrap();
    }

    #[test]
    fn left_over_rides_are_listed_finished_and_discarded() {
        let vault = ScratchDir::new("training_left_over");
        let app = app_at(&vault);
        let handle = app.handle().clone();
        left_over_ride(&vault, START, None, 120);
        left_over_ride(&vault, START + 1000, Some([5; 32]), 60);
        left_over_ride(&vault, START + 2000, None, 0);
        std::fs::write(journal::path_of(&vault, START + 3000), b"not a journal").unwrap();

        let pending = block_on(training_pending(handle.clone())).unwrap();
        // (start, seconds, sealed elsewhere — the vault is not encrypted, unreadable)
        let summary: Vec<(i64, Option<u32>, bool, bool)> =
            pending.iter().map(|p| (p.start_unix - START, p.ride_s, p.sealed_elsewhere, p.unreadable.is_some())).collect();
        assert_eq!(summary, vec![(0, Some(120), false, false), (1000, None, true, false), (2000, Some(0), false, false), (3000, None, false, true)]);
        assert!(pending.iter().all(|p| !p.locked));

        // Encryption waits for them.
        let scopes = EncryptionScopes { activities: true, database: false, photos: false };
        let enable = block_on(crate::commands::settings::enable_encryption("pw".into(), scopes, handle.clone()));
        assert_eq!(enable.unwrap_err().code, Some("training.pendingRides"));
        let disable = block_on(crate::commands::settings::disable_encryption("pw".into(), handle.clone()));
        assert_eq!(disable.unwrap_err().code, Some("training.pendingRides"));

        let finished = block_on(training_finish_pending(START, handle.clone())).unwrap();
        assert_eq!(finished.kind, FinishKind::Imported);
        assert!(finished.activity_id.is_some());
        let empty = block_on(training_finish_pending(START + 2000, handle.clone())).unwrap();
        assert_eq!(empty, TrainingFinish { kind: FinishKind::Empty, activity_id: None });
        // Sealed, and no lock says which key: it waits.
        let sealed = block_on(training_finish_pending(START + 1000, handle.clone()));
        assert_eq!(sealed.unwrap_err().code, Some("training.journalLocked"));
        let ruined = block_on(training_finish_pending(START + 3000, handle.clone()));
        assert_eq!(ruined.unwrap_err().code, None, "the journal's own words");
        training_discard_pending(START + 3000, app.state(), app.state()).unwrap();
        let gone = training_discard_pending(START + 3000, app.state(), app.state()).unwrap_err();
        assert_eq!(gone, CommandError::coded("training.noSuchRide", "That ride is gone"));

        // With the lock and the key, the sealed one finishes.
        crate::crypto::write_vault_lock(&vault, &lock(true)).unwrap();
        let locked = block_on(training_finish_pending(START + 1000, handle.clone()));
        assert_eq!(locked.unwrap_err().code, Some("vault.locked"));
        *app.state::<AppState>().encryption_key.lock().unwrap() = Some([5; 32]);
        assert_eq!(block_on(training_pending(handle.clone())).unwrap()[0].ride_s, Some(60));
        assert_eq!(block_on(training_finish_pending(START + 1000, handle.clone())).unwrap().kind, FinishKind::Imported);
        assert!(block_on(training_pending(handle.clone())).unwrap().is_empty());
        library::ensure_no_left_over_rides(&app.state::<AppState>()).unwrap();
    }

    #[test]
    fn the_same_ride_twice_is_a_duplicate() {
        let vault = ScratchDir::new("training_twice");
        let app = app_at(&vault);
        left_over_ride(&vault, START, None, 30);
        let ride = journal::read(&journal::path_of(&vault, START), None).unwrap().ride();
        let state = app.state::<AppState>();
        crate::trainer::ride::import_ride(&state.db.lock().unwrap(), &vault, &ride, None).unwrap();
        let first: String = state.db.lock().unwrap().query_row("SELECT id FROM activity", [], |r| r.get(0)).unwrap();
        let again = block_on(training_finish_pending(START, app.handle().clone())).unwrap();
        assert_eq!(again, TrainingFinish { kind: FinishKind::Duplicate, activity_id: Some(first) }, "the one in the library");
    }

    /// A ride thread that dies still frees the session and the vault.
    #[test]
    fn a_ride_thread_that_panics_frees_the_session() {
        use crate::trainer::link::{Control, ControlId, Identity, LinkEvent, SensorLink, TrainerLink};
        use crate::trainer::profile::TrainerProfile;
        struct Boom;
        impl SensorLink for Boom {
            fn identity(&self) -> Option<&Identity> {
                None
            }
            fn poll(&mut self, now: Duration) -> Vec<LinkEvent> {
                assert!(now < Duration::from_secs(5), "the radio task died");
                Vec::new()
            }
        }
        impl TrainerLink for Boom {
            fn use_profile(&mut self, _: &'static TrainerProfile) {}
            fn send(&mut self, _: Control) -> ControlId {
                ControlId(0)
            }
        }
        assert!(Boom.identity().is_none());
        Boom.use_profile(&crate::trainer::profile::GENERIC);
        assert_eq!(Boom.send(Control::Release), ControlId(0));
        let vault = ScratchDir::new("training_panic");
        let app = app_at(&vault);
        let handle = app.handle().clone();
        let clock = StepClock::new();
        clock.stop_at.store(1_000, Ordering::SeqCst);
        start_session(&handle, Session::pairing(Box::new(Boom), None, None), clock.clone()).unwrap();
        block_on(training_begin(handle.clone())).unwrap();
        assert!(app.state::<AppState>().vault_flight.try_begin().is_none());
        clock.stop_at.store(10_000, Ordering::SeqCst);
        let deadline = Instant::now() + Duration::from_secs(20);
        while ensure_free(&handle).is_err() {
            assert!(Instant::now() < deadline, "the session never let go");
            std::thread::yield_now();
        }
        assert!(app.state::<AppState>().vault_flight.try_begin().is_some());
        assert_eq!(training_live(app.state()).unwrap(), None);
        assert_eq!(journal::pending(&vault).len(), 1, "the journal stays for next time");
    }

    #[test]
    fn bluetooth_failures_are_told_by_kind() {
        let code = |f| link_failure(f).code;
        assert_eq!(code(LinkFailure::PermissionDenied), Some("training.bluetoothDenied"));
        assert_eq!(code(LinkFailure::RadioOff), Some("training.bluetoothOff"));
        assert_eq!(code(LinkFailure::AdapterGone), Some("training.noBluetooth"));
        assert_eq!(code(LinkFailure::StickGone), Some("training.noStick"));
        assert_eq!(code(LinkFailure::StickBusy), Some("training.stickBusy"));
        assert_eq!(code(LinkFailure::StickDenied), Some("training.stickDenied"));
        assert_eq!(link_failure(LinkFailure::Other("boom".into())), CommandError::from("boom"));
        assert_eq!(unsupported().code, Some("training.unsupported"));
    }

    #[test]
    fn an_erg_target_is_checked_and_handed_to_the_ride() {
        let vault = ScratchDir::new("training_target");
        let app = app_at(&vault);
        let handle = app.handle().clone();
        let out_of_range = |w: u32| CommandError::coded("training.badTarget", format!("A target of {w} W is out of range")).param("watts", w);
        assert_eq!(training_set_target(Some(0), handle.clone()).unwrap_err(), out_of_range(0));
        assert_eq!(training_set_target(Some(2001), handle.clone()).unwrap_err(), out_of_range(2001));
        assert_eq!(training_set_target(Some(150), handle.clone()).unwrap_err().code, Some("training.none"));

        let clock = StepClock::new();
        clock.stop_at.store(3_000, Ordering::SeqCst);
        start_session(&handle, Session::pairing(avanti(), None, None), clock.clone()).unwrap();
        block_on(training_begin(handle.clone())).unwrap();
        training_set_target(Some(2000), handle.clone()).unwrap();
        clock.stop_at.store(6_000, Ordering::SeqCst);
        wait_for(&app, |l| l.erg.is_some_and(|e| e.target_w == 2000));
        training_set_target(None, handle.clone()).unwrap();
        // Free: letting the trainer go takes time of its own, and on a slow
        // machine the clock already stands at its stop.
        clock.stop_at.store(u64::MAX, Ordering::SeqCst);
        wait_for(&app, |l| l.erg.is_none());
        block_on(training_discard(handle.clone())).unwrap();
        block_on(training_leave(handle)).unwrap();
    }

    /// A ride of the vault with a 1 km track climbing 5 %, titled.
    fn ride_with_track(app: &tauri::App<tauri::test::MockRuntime>, id: &str, title: &str) {
        use crate::models::activity::Activity;
        use crate::models::trackpoint::TrackPoint;
        let state = app.state::<AppState>();
        let conn = state.db.lock().unwrap();
        let a = Activity { id: id.into(), start_time: "2026-06-01T08:00:00+00:00".into(), sport_type: "ride".into(), title: Some(title.into()), ..Default::default() };
        crate::db::activities::insert_activity(&conn, &a).unwrap();
        let points: Vec<TrackPoint> = (0..=100)
            .map(|i| TrackPoint {
                activity_id: id.into(),
                lat: Some(45.0 + f64::from(i) * 10.0 / 111_194.9),
                lon: Some(7.0),
                altitude_m: Some(100.0 + f64::from(i) * 0.5),
                ..Default::default()
            })
            .collect();
        crate::db::trackpoints::insert_trackpoints(&conn, &points).unwrap();
    }

    /// A GPX route of `km` north, flat, without elevation.
    fn route_file(dir: &Path, km: u32) -> String {
        let points: String = (0..=km * 10)
            .map(|i| format!(r#"<trkpt lat="{}" lon="7"/>"#, 45.0 + f64::from(i) * 100.0 / 111_194.9))
            .collect();
        let path = dir.join("Planned route.gpx");
        std::fs::write(&path, format!(r#"<?xml version="1.0"?><gpx version="1.1" creator="t" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>{points}</trkseg></trk></gpx>"#)).unwrap();
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn a_course_comes_from_a_ride_or_a_route_file() {
        let vault = ScratchDir::new("training_course");
        let app = app_at(&vault);
        ride_with_track(&app, "r1", "Galibier");
        let found = training_course_candidates(Some("galib".into()), app.state()).unwrap();
        assert_eq!(found.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["r1"]);
        assert_eq!(training_course_candidates(None, app.state()).unwrap().len(), 1);

        let ride = block_on(training_course(CourseSource::Activity { id: "r1".into() }, false, app.handle().clone())).unwrap();
        assert_eq!(ride.name.as_deref(), Some("Galibier"));
        assert!(ride.has_elevation);
        assert!((ride.total_m - 1_000.0).abs() < 2.0, "{}", ride.total_m);
        assert!(ride.points.len() <= PREVIEW_POINTS && ride.points.len() > 50, "{}", ride.points.len());
        let (first, last) = (ride.points[0], ride.points[ride.points.len() - 1]);
        assert_eq!((first.distance_m, last.distance_m), (0.0, ride.total_m));
        assert!((ride.points[ride.points.len() / 2].grade_pct - 5.0).abs() < 0.1);
        assert!(!ride.simulated);
        // The same track ridden in a virtual world (#417): the sport and the
        // device tell.
        app.state::<AppState>().db.lock().unwrap().execute("UPDATE activity SET sport_type = 'virtual_ride', source_device = 'Zwift'", []).unwrap();
        let zwift = || CourseSource::Activity { id: "r1".into() };
        assert!(block_on(training_course(zwift(), false, app.handle().clone())).unwrap().simulated);
        assert!(sim_plan(&app.state::<AppState>(), &zwift(), false, 0.0, 500.0, None).unwrap().course.simulated());
        app.state::<AppState>().db.lock().unwrap().execute("UPDATE activity SET source_device = 'Syzify'", []).unwrap();
        assert!(!block_on(training_course(zwift(), false, app.handle().clone())).unwrap().simulated);

        let route = route_file(vault.path(), 2);
        let planned = block_on(training_course(CourseSource::Gpx { path: route.clone() }, false, app.handle().clone())).unwrap();
        // The other way (#491): the same course drawn from its end.
        let back = block_on(training_course(CourseSource::Gpx { path: route.clone() }, true, app.handle().clone())).unwrap();
        assert_eq!((back.name.clone(), back.total_m, back.points.len()), (planned.name.clone(), planned.total_m, planned.points.len()));
        assert_eq!(back.points[0].distance_m, 0.0);
        assert!((back.points[0].lat - planned.points[planned.points.len() - 1].lat).abs() < 1e-9);
        assert!((back.points[back.points.len() - 1].lat - planned.points[0].lat).abs() < 1e-9);
        assert_eq!(planned.name.as_deref(), Some("Planned route"));
        assert!(!planned.has_elevation && !planned.simulated);
        assert!((planned.total_m - 2_000.0).abs() < 2.0);

        let none = block_on(training_course(CourseSource::Activity { id: "nope".into() }, false, app.handle().clone())).unwrap_err();
        assert_eq!(none.code, Some("course.noTrack"));
        let missing = CourseSource::Gpx { path: vault.path().join("missing.gpx").to_string_lossy().into_owned() };
        assert_eq!(block_on(training_course(missing, false, app.handle().clone())).unwrap_err().code, None, "the system's own words");

        // A file past the limit is read only to the limit (a sparse one: no disk).
        let big = vault.path().join("big.gpx");
        std::fs::File::create(&big).unwrap().set_len(MAX_GPX_BYTES + 1).unwrap();
        let too_big = block_on(training_course(CourseSource::Gpx { path: big.to_string_lossy().into_owned() }, false, app.handle().clone())).unwrap_err();
        assert_eq!(too_big, CommandError::coded("course.tooBig", "A route file can be at most 50 MB").param("mb", 50u64));
        // Read no further than the limit, whatever the size said.
        let state = app.state::<AppState>();
        let small = CourseSource::Gpx { path: route_file(vault.path(), 1) };
        assert!(load_course(&state, &small, 1024 * 1024).unwrap().0.total_m() > 0.0);
        let err = load_course(&state, &small, 100).unwrap_err();
        assert_eq!(err.code, Some("course.tooBig"));
        // A folder is not a route file.
        let folder = CourseSource::Gpx { path: vault.path().to_string_lossy().into_owned() };
        let err = load_course(&state, &folder, MAX_GPX_BYTES).unwrap_err();
        assert!(err.code.is_none() && err.message.ends_with("is not a file"), "{err:?}");
    }

    /// A device (or a pipe) says length 0 and never ends: it is no route file.
    #[cfg(unix)]
    #[test]
    fn a_device_is_not_read_forever() {
        let vault = ScratchDir::new("training_course_fifo");
        let app = app_at(&vault);
        let state = app.state::<AppState>();
        let dev = CourseSource::Gpx { path: "/dev/zero".into() };
        let err = load_course(&state, &dev, MAX_GPX_BYTES).unwrap_err();
        assert!(err.code.is_none() && err.message.ends_with("is not a file"), "{err:?}");
    }

    /// A vault locked by its password says so, not "no such table".
    #[test]
    fn a_locked_vault_says_so_to_the_course_commands() {
        let vault = ScratchDir::new("training_course_locked");
        let app = app_at(&vault);
        crate::crypto::write_vault_lock(&vault, &lock(true)).unwrap();
        assert_eq!(training_course_candidates(None, app.state()).unwrap_err().code, Some("vault.locked"));
        let route = CourseSource::Gpx { path: route_file(vault.path(), 1) };
        assert_eq!(block_on(training_course(route, false, app.handle().clone())).unwrap_err().code, Some("vault.locked"));
    }

    /// The plan takes the window, the rider's profile and the bike's weight;
    /// the trainer is sent the weights only when both are known.
    #[test]
    fn a_sim_plan_is_the_window_the_rider_and_the_bike() {
        let vault = ScratchDir::new("training_sim_plan");
        let app = app_at(&vault);
        let route = CourseSource::Gpx { path: route_file(vault.path(), 3) };
        let state = app.state::<AppState>();
        let plan = sim_plan(&state, &route, false, 500.0, 2_000.0, None).unwrap();
        assert!((plan.course.total_m() - 1_500.0).abs() < 1e-6);
        // The other way (#491) the start and the finish are counted from the route's end: it goes north, so
        // 500 m from its end is 2.5 km north of its beginning, and the ride goes south from there.
        let back = sim_plan(&state, &route, true, 500.0, 2_000.0, None).unwrap();
        assert!((back.course.total_m() - 1_500.0).abs() < 1e-6);
        let north = |m: f64| 45.0 + m / 111_194.9;
        assert!((back.course.at(0.0, 0.0).lat - north(2_500.0)).abs() < 1e-7);
        assert!((back.course.at(1_500.0, 0.0).lat - north(1_000.0)).abs() < 1e-7);
        assert!((plan.course.at(0.0, 0.0).lat - north(500.0)).abs() < 1e-7);
        assert_eq!(plan.weight_g, None, "no profile, no bike");
        assert_eq!(plan.body.mass_kg, Body::new(None, None, None).mass_kg);

        let bike = {
            let conn = state.db.lock().unwrap();
            crate::db::rider::set(&conn, &crate::models::rider::RiderProfile { weight_kg: Some(72.5), height_cm: Some(180.0) }).unwrap();
            let input = crate::models::gear::GearInput {
                kind: crate::models::gear::GearKind::Bike,
                name: "Road".into(),
                brand: None,
                model: None,
                purchased_at: None,
                initial_distance_m: 0.0,
                distance_limit_m: None,
                weight_kg: Some(8.2),
                notes: None,
                default_for: vec![],
                rules: vec![],
            };
            crate::db::gear::insert(&conn, &input).unwrap().id
        };
        let plan = sim_plan(&state, &route, false, 0.0, 3_000.0, Some(&bike)).unwrap();
        assert_eq!(plan.weight_g, Some((72_500, 8_200)));
        assert_eq!(plan.body, Body::new(Some(72.5), Some(8.2), Some(1.8)));
        // The rider without a weighed bike: the rider's weight still goes,
        // with an average bike's, as the physics rides.
        assert_eq!(sim_plan(&state, &route, false, 0.0, 3_000.0, Some("no-such-bike")).unwrap().weight_g, Some((72_500, 9_000)));
        assert_eq!(sim_plan(&state, &route, false, 0.0, 3_000.0, None).unwrap().weight_g, Some((72_500, 9_000)));
        // A window off the course is refused in its own words.
        assert_eq!(sim_plan(&state, &route, false, 2_000.0, 500.0, None).unwrap_err().code, Some("course.window"));
    }

    #[test]
    fn a_course_is_handed_to_the_ride_and_its_difficulty_is_checked() {
        let vault = ScratchDir::new("training_start_course");
        let app = app_at(&vault);
        let handle = app.handle().clone();
        let route = || CourseSource::Gpx { path: route_file(vault.path(), 2) };
        // No session yet.
        assert_eq!(block_on(training_start_course(route(), false, 0.0, 2_000.0, None, handle.clone())).unwrap_err().code, Some("training.none"));
        assert_eq!(training_set_difficulty(101, handle.clone()).unwrap_err(), CommandError::coded("training.badDifficulty", "A difficulty of 101 % is out of range").param("pct", 101u32));
        assert_eq!(training_set_difficulty(80, handle.clone()).unwrap_err().code, Some("training.none"));
        assert_eq!(training_set_difficulty(100, handle.clone()).unwrap_err().code, Some("training.none"), "100 % is a difficulty");
        assert_eq!(training_clear_course(handle.clone()).unwrap_err().code, Some("training.none"));
        assert_eq!(training_set_gears(true, handle.clone()).unwrap_err().code, Some("training.none"));
        for by in [0, 25, -25] {
            assert_eq!(training_shift(by, handle.clone()).unwrap_err(), CommandError::coded("training.badShift", format!("A shift of {by} gears is out of range")).param("by", by));
        }
        assert_eq!(training_shift(24, handle.clone()).unwrap_err().code, Some("training.none"), "the table's span is a shift");
        assert_eq!(training_shift(-24, handle.clone()).unwrap_err().code, Some("training.none"));
        // No session: no track, and no error (#408).
        assert_eq!(block_on(training_sim_track(handle.clone())).unwrap(), None);

        let clock = StepClock::new();
        clock.stop_at.store(3_000, Ordering::SeqCst);
        start_session(&handle, Session::pairing(avanti(), None, None), clock.clone()).unwrap();
        block_on(training_begin(handle.clone())).unwrap();
        block_on(training_start_course(route(), false, 0.0, 2_000.0, None, handle.clone())).unwrap();
        training_set_difficulty(80, handle.clone()).unwrap();
        clock.stop_at.store(20_000, Ordering::SeqCst);
        let live = wait_for(&app, |l| l.sim.is_some_and(|s| s.difficulty == 80 && s.distance_m > 0.0));
        let sim = live.sim.unwrap();
        assert!((sim.distance_m + sim.distance_left_m - 2_000.0).abs() < 2.0, "{sim:?}");
        // The track of the stretch ridden (#408): from 0, its whole length, ends kept.
        let track = block_on(training_sim_track(handle.clone())).unwrap().expect("a track");
        assert_eq!(track.points.first().map(|p| p.distance_m), Some(0.0));
        assert!((track.total_m - 2_000.0).abs() < 2.0 && track.points.last().is_some_and(|p| (p.distance_m - track.total_m).abs() < 1e-6));
        assert_eq!((track.start_on_source_m, track.course_id, track.simulated), (0.0, sim.course_id, false));
        // And every height and grade of it, a point each 10 m.
        let profile = &track.profile;
        assert!(profile.distance_m.len() >= 200 && profile.distance_m.windows(2).all(|w| w[0] < w[1] && w[1] - w[0] < 10.01));
        assert_eq!((profile.elevation_m.len(), profile.grade_pct.len()), (profile.distance_m.len(), profile.distance_m.len()));
        assert!((f64::from(*profile.distance_m.last().unwrap()) - track.total_m).abs() < 0.1);
        let (first, last) = (&track.points[0], track.points.last().unwrap());
        assert_eq!((profile.elevation_m[0], profile.grade_pct[0]), (first.elevation_m as f32, first.grade_pct as f32));
        assert_eq!(profile.elevation_m.last(), Some(&(last.elevation_m as f32)));
        // Virtual gears (#384): on, shifted (a gear, measured or not), shown
        // and shifted by one; off.
        training_set_gears(true, handle.clone()).unwrap();
        training_shift(-3, handle.clone()).unwrap();
        let shown = wait_for(&app, |l| l.sim.and_then(|s| s.gears).is_some_and(|g| g.gear.is_some()));
        let gear = shown.sim.and_then(|s| s.gears).and_then(|g| g.gear).unwrap();
        training_shift(1, handle.clone()).unwrap();
        wait_for(&app, |l| l.sim.and_then(|s| s.gears).is_some_and(|g| g.gear == Some(gear + 1)));
        training_set_gears(false, handle.clone()).unwrap();
        wait_for(&app, |l| l.sim.is_some_and(|s| s.gears.is_none()));
        // The other way (#491): the ride begins at what was the route's end, 2 km north, and goes south.
        block_on(training_start_course(route(), true, 0.0, 1_500.0, None, handle.clone())).unwrap();
        let back = block_on(training_sim_track(handle.clone())).unwrap().expect("a track");
        assert!((back.points[0].lat - (45.0 + 2_000.0 / 111_194.9)).abs() < 1e-6, "{:?}", back.points[0]);
        assert!((back.total_m - 1_500.0).abs() < 1e-6);
        // Then on through a virtual world (#417): its track says so.
        ride_with_track(&app, "zwift", "Watopia");
        app.state::<AppState>().db.lock().unwrap().execute("UPDATE activity SET sport_type = 'virtual_ride', source_device = 'Zwift'", []).unwrap();
        block_on(training_start_course(CourseSource::Activity { id: "zwift".into() }, false, 0.0, 900.0, None, handle.clone())).unwrap();
        let virtual_track = block_on(training_sim_track(handle.clone())).unwrap().expect("a track");
        assert!(virtual_track.simulated && virtual_track.course_id != track.course_id);
        training_clear_course(handle.clone()).unwrap();
        wait_for(&app, |l| l.sim.is_none());
        // The course gone: no track.
        assert_eq!(block_on(training_sim_track(handle.clone())).unwrap(), None);
        clock.stop_at.store(u64::MAX, Ordering::SeqCst);
        block_on(training_discard(handle.clone())).unwrap();
        block_on(training_leave(handle)).unwrap();
    }

    /// The device plugins' commands (#385): a scan without device plugins
    /// finds nothing (and scans nothing); adding needs a device plugin and
    /// an address, and without a ride only chooses the device for the next
    /// one; forgetting works with or without a ride. None of it reaches a
    /// radio here: without a ride no link is started.
    #[test]
    fn device_plugins_devices_are_found_added_and_forgotten() {
        let vault = ScratchDir::new("training_device_plugins");
        let app = app_at(&vault);
        let handle = app.handle().clone();
        assert_eq!(block_on(training_scan_plugin_devices(None, handle.clone())).unwrap(), []);
        assert_eq!(training_chosen_plugin_devices(handle.clone()).unwrap(), []);
        assert_eq!(
            training_add_plugin_device("com.dev".into(), "AA".into(), None, handle.clone()).unwrap_err(),
            CommandError::coded("training.noDevicePlugin", "com.dev is not a device plugin the ride can use: turn it on, or check its permissions").param("id", "com.dev")
        );
        {
            let state = app.state::<AppState>();
            let conn = state.db.lock().unwrap();
            crate::db::plugins::upsert_plugin(
                &conn,
                &crate::models::plugin::Plugin {
                    id: "com.dev".into(),
                    name: "Remote".into(),
                    version: "1.0.0".into(),
                    author: None,
                    description: None,
                    enabled: false,
                    signed: true,
                    manifest: r#"{"id":"com.dev","name":"Remote","version":"1.0.0","entry":"plugin.wasm","permissions":["ble:service=fe00","ride:input"]}"#.into(),
                    source: "plugins/com.dev".into(),
                    installed_at: String::new(),
                    updated_at: String::new(),
                },
            )
            .unwrap();
            crate::plugins::consent::set_enabled(&conn, "com.dev", true).unwrap();
            crate::plugins::devices::remember(&conn, "com.dev", Some("OLD"), Some("Old one")).unwrap();
        }
        for bad in [String::new(), "x".repeat(129)] {
            assert_eq!(training_add_plugin_device("com.dev".into(), bad, None, handle.clone()).unwrap_err().code, Some("training.badDevice"));
        }
        let remembered = || {
            let state = app.state::<AppState>();
            let conn = state.db.lock().unwrap();
            crate::plugins::devices::remembered(&conn, "com.dev").unwrap()
        };
        let chosen = |address: &str, name: &str| vec![ChosenPluginDevice { plugin_id: "com.dev".into(), plugin_name: "Remote".into(), address: address.into(), name: Some(name.into()), connect_on_launch: false, early: None }];
        assert_eq!(remembered().as_deref(), Some("OLD"), "a refused add remembers nothing");
        assert_eq!(training_chosen_plugin_devices(handle.clone()).unwrap(), chosen("OLD", "Old one"));
        let no_ride = training_add_plugin_device("com.dev".into(), "AA".into(), Some("Shifter R".into()), handle.clone());
        // No ride: the device is chosen for the next one, and no link started.
        #[cfg(radios)]
        {
            no_ride.unwrap();
            assert_eq!(training_chosen_plugin_devices(handle.clone()).unwrap(), chosen("AA", "Shifter R"));
            // Another one, found without a name: it has none, not the first one's.
            training_add_plugin_device("com.dev".into(), "A2".into(), None, handle.clone()).unwrap();
            assert_eq!(training_chosen_plugin_devices(handle.clone()).unwrap()[0].name, None);
            training_add_plugin_device("com.dev".into(), "AA".into(), Some("Shifter R".into()), handle.clone()).unwrap();
        }
        #[cfg(not(radios))]
        {
            assert_eq!(no_ride.unwrap_err().code, Some("training.unsupported"));
            assert_eq!(remembered().as_deref(), Some("OLD"), "nothing chosen where nothing can be used");
            assert_eq!(block_on(training_scan_plugin_devices(Some(3), handle.clone())).unwrap_err().code, Some("training.unsupported"));
        }
        // A plugin turned off joins no ride, so its device is not shown as chosen; it is kept for when the plugin is back.
        let turn = |on: bool| crate::plugins::consent::set_enabled(&app.state::<AppState>().db.lock().unwrap(), "com.dev", on).unwrap();
        turn(false);
        assert_eq!(training_chosen_plugin_devices(handle.clone()).unwrap(), []);
        assert!(remembered().is_some());
        turn(true);
        assert_eq!(training_chosen_plugin_devices(handle.clone()).unwrap().len(), 1);
        // The ride's host asks the vault whether a device's plugin may run on.
        let manifest = device_plugin(&handle, "com.dev").unwrap().manifest;
        {
            let (state, training) = (app.state::<AppState>(), app.state::<TrainingState>());
            use crate::plugins::devices::Allowed;
            let mut host = AppHost { app: &handle, state: state.inner(), training: training.inner(), flight: None, awake: None, over: false };
            assert_eq!(host.plugin_still_allowed("com.dev", &manifest), Allowed::Yes);
            assert_eq!(host.plugin_still_allowed("com.dev", "an older manifest"), Allowed::No);
            assert_eq!(host.plugin_still_allowed("com.gone", &manifest), Allowed::No);
            // The vault busy: unknown, without waiting.
            let held = state.db.lock().unwrap();
            assert_eq!(host.plugin_still_allowed("com.dev", &manifest), Allowed::Unknown);
            drop(held);
        }

        // What is chosen joins a ride as that pairs: with no ride it is linked to nothing, added by hand or
        // as remembered. (One link for the whole test, which the ride below does start.)
        #[cfg(radios)]
        let linked = std::cell::RefCell::new(Vec::new());
        #[cfg(radios)]
        let link = |_: &crate::plugins::devices::DevicePlugin, address: &str| -> DeviceRadioBox {
            linked.borrow_mut().push(address.to_string());
            Box::new(crate::trainer::plugin_device::tests::FakeRadio::new().0)
        };
        #[cfg(radios)]
        {
            assert_eq!(remembered().as_deref(), Some("AA"));
            let plugin = device_plugin(&handle, "com.dev").unwrap();
            assert_eq!(add_device(&handle, &plugin, "AA", link).unwrap_err().code, Some("training.none"));
            add_remembered_devices(&handle, link);
            assert_eq!(*linked.borrow(), [""; 0], "no ride, no link started");
        }
        // Forgotten without a ride, and with one (its devices leave it).
        training_forget_plugin_device("com.dev".into(), handle.clone()).unwrap();
        assert_eq!(remembered(), None);
        // Its plugin is there still, with nothing chosen for it.
        assert_eq!(training_chosen_plugin_devices(handle.clone()).unwrap(), []);
        // With a ride and its device in it: the device leaves the ride.
        let clock = StepClock::new();
        start_session(&handle, Session::pairing(avanti(), None, None), clock.clone()).unwrap();
        {
            use crate::trainer::plugin_device::tests::{plugin, probe, FakeRadio};
            let (radio, air) = FakeRadio::new();
            let mut p = plugin("com.dev", probe(), true);
            p.manifest = manifest.clone();
            // Chosen in a ride: the device joins it over the link started for it, and is remembered.
            #[cfg(radios)]
            choose_device(&handle, &p, "BB", Some("Shifter L"), |_, address| { assert_eq!(address, "BB"); Box::new(radio) }).unwrap();
            #[cfg(not(radios))]
            tell(&handle, Order::AddDevice(Box::new(crate::trainer::plugin_device::PluginDevice::start(&p, "AA", Box::new(radio))))).unwrap();
            clock.stop_at.store(u64::MAX, Ordering::SeqCst);
            wait_for(&app, |l| l.devices.len() == 1);
            #[cfg(radios)]
            assert_eq!(training_chosen_plugin_devices(handle.clone()).unwrap(), chosen("BB", "Shifter L"));
            training_forget_plugin_device("com.dev".into(), handle.clone()).unwrap();
            wait_for(&app, |l| l.devices.is_empty());
            // Let go off the ride's loop: waited for, up to 5 s.
            assert!((0..1000).any(|_| air.lock().unwrap().dropped || { std::thread::sleep(Duration::from_millis(5)); false }));
            // Chosen ahead, as a pairing ride finds it: it joins the ride over a link to its own address;
            // a plugin with nothing chosen is given no link.
            #[cfg(radios)]
            {
                crate::plugins::devices::remember(&app.state::<AppState>().db.lock().unwrap(), "com.dev", Some("AHEAD"), Some("Shifter R")).unwrap();
                add_remembered_devices(&handle, link);
                wait_for(&app, |l| l.devices.len() == 1);
                assert_eq!(*linked.borrow(), ["AHEAD"]);
                training_forget_plugin_device("com.dev".into(), handle.clone()).unwrap();
                wait_for(&app, |l| l.devices.is_empty());
                add_remembered_devices(&handle, link);
                assert_eq!(linked.borrow().len(), 1);
            }
        }
        clock.stop_at.store(u64::MAX, Ordering::SeqCst);
        block_on(training_leave(handle.clone())).unwrap();
        // The ride gone and its orders with it: forgetting still works.
        *app.state::<TrainingState>().orders.lock().unwrap() = Some(std::sync::mpsc::channel().0);
        // And a device chosen as the ride ends is refused nothing: it is chosen for the next one.
        #[cfg(radios)]
        {
            let plugin = device_plugin(&handle, "com.dev").unwrap();
            choose_device(&handle, &plugin, "CC", None, |_, _| Box::new(crate::trainer::plugin_device::tests::FakeRadio::new().0)).unwrap();
            assert_eq!(remembered().as_deref(), Some("CC"));
        }
        training_forget_plugin_device("com.dev".into(), handle).unwrap();
    }

    #[test]
    fn a_workout_from_the_folder_is_handed_to_the_ride() {
        let vault = ScratchDir::new("training_workouts");
        let app = app_at(&vault);
        let handle = app.handle().clone();
        let folder = vault.path().join("workouts");
        std::fs::create_dir_all(&folder).unwrap();
        let steady = r#"<workout_file><name>Steady</name><workout><SteadyState Duration="600" Power="0.8"/></workout></workout_file>"#;
        std::fs::write(folder.join("steady.zwo"), steady).unwrap();

        let none = block_on(training_workouts(handle.clone())).unwrap();
        assert_eq!(none, WorkoutList { dir: None, missing: false, workouts: Vec::new() });
        let start = |path: &str, ftp| block_on(start_workout(&handle, path.into(), ftp));
        assert_eq!(start("steady.zwo", Some(250.0)).unwrap_err().code, Some("training.noWorkoutsDir"));
        let missing = vault.path().join("missing").to_string_lossy().into_owned();
        let not_a_folder = training_set_workouts_dir(missing.clone(), app.state()).unwrap_err();
        assert_eq!(not_a_folder, CommandError::coded("training.notAFolder", format!("{missing} is not a folder")).param("path", missing));
        assert_eq!(training_set_workouts_dir(".".into(), app.state()).unwrap_err().code, Some("training.notAFolder"), "relative");

        // Picked, then gone.
        let gone = vault.path().join("gone");
        std::fs::create_dir_all(&gone).unwrap();
        training_set_workouts_dir(gone.to_string_lossy().into_owned(), app.state()).unwrap();
        std::fs::remove_dir(&gone).unwrap();
        assert!(block_on(training_workouts(handle.clone())).unwrap().missing);

        training_set_workouts_dir(folder.to_string_lossy().into_owned(), app.state()).unwrap();
        let listed = block_on(training_workouts(handle.clone())).unwrap();
        assert_eq!(listed.dir.as_deref(), Some(folder.to_string_lossy().as_ref()));
        assert!(!listed.missing);
        assert_eq!(listed.workouts.iter().map(|w| (w.name.as_str(), w.duration_s)).collect::<Vec<_>>(), vec![("Steady", 600)]);
        let no_ftp = block_on(training_start_workout("steady.zwo".into(), handle.clone())).unwrap_err();
        assert_eq!(no_ftp.code, Some("training.noFtpForWorkout"), "no ride with an FTP yet");
        assert_eq!(start("steady.zwo", Some(250.0)).unwrap_err().code, Some("training.none"), "no session");
        assert_eq!(start("../nowhere.zwo", Some(250.0)).unwrap_err().code, Some("training.noSuchWorkout"));

        let clock = StepClock::new();
        clock.stop_at.store(3_000, Ordering::SeqCst);
        start_session(&handle, Session::pairing(avanti(), None, None), clock.clone()).unwrap();
        start("steady.zwo", Some(250.4)).unwrap();
        let pairing = wait_for(&app, |l| l.workout.is_some());
        assert_eq!(pairing.erg.map(|e| e.target_w), Some(200), "0.8 × 250 W, ready from the start");
        assert_eq!(pairing.workout.map(|w| (w.name, w.total_s)), Some(("Steady".to_string(), 600)));
        clock.stop_at.store(u64::MAX, Ordering::SeqCst);
        block_on(training_leave(handle)).unwrap();
    }

    type MockApp = tauri::App<tauri::test::MockRuntime>;
    type MockWebview = tauri::WebviewWindow<tauri::test::MockRuntime>;

    /// An app on `vault` serving `handler`'s commands, and its window.
    fn ipc_app<H>(vault: &ScratchDir, handler: H) -> (MockApp, MockWebview)
    where
        H: Fn(tauri::ipc::Invoke<tauri::test::MockRuntime>) -> bool + Send + Sync + 'static,
    {
        use tauri::test::{mock_builder, mock_context, noop_assets};
        let app = mock_builder().invoke_handler(handler).build(mock_context(noop_assets())).unwrap();
        let mut state = crate::test_support::app_state_on(crate::db::test_db());
        state.vault_path = vault.to_path_buf();
        app.manage(state);
        app.manage(TrainingState::default());
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
        (app, webview)
    }

    /// `cmd` called the way the screen calls it.
    fn invoke(
        webview: &MockWebview,
        cmd: &str,
        body: serde_json::Value,
    ) -> Result<tauri::ipc::InvokeResponseBody, serde_json::Value> {
        // The app's own origin off Windows: tauri ≥ 2.11 checks the ACL
        // for a command from any origin it does not take as local,
        // `http://tauri.localhost` (Windows') among them.
        invoke_from(webview, "tauri://localhost", cmd, body)
    }

    fn invoke_from(
        webview: &MockWebview,
        origin: &str,
        cmd: &str,
        body: serde_json::Value,
    ) -> Result<tauri::ipc::InvokeResponseBody, serde_json::Value> {
        tauri::test::get_ipc_response(
            webview,
            tauri::webview::InvokeRequest {
                cmd: cmd.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: origin.parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
    }

    /// The async workout commands, called the way the screen calls them.
    #[test]
    fn the_workout_commands_answer_over_ipc() {
        let vault = ScratchDir::new("training_ipc");
        let (_app, webview) = ipc_app(&vault, tauri::generate_handler![training_workouts, training_start_workout]);
        let call = |cmd: &str, body: serde_json::Value| invoke(&webview, cmd, body);
        let list = call("training_workouts", serde_json::json!({})).unwrap().deserialize::<serde_json::Value>().unwrap();
        assert_eq!(list, serde_json::json!({ "dir": null, "missing": false, "workouts": [] }));
        let refused = call("training_start_workout", serde_json::json!({ "path": "a.zwo" })).unwrap_err();
        assert!(refused.to_string().contains("training.noWorkoutsDir"), "{refused}");
        // A page from elsewhere is not let in (#316: tauri ≥ 2.11).
        let foreign = invoke_from(&webview, "https://evil.example", "training_workouts", serde_json::json!({})).unwrap_err();
        assert!(foreign.to_string().contains("not allowed"), "{foreign}");
    }

    /// The course commands, called the way the screen calls them: the
    /// source is `{"kind": "activity" | "gpx", …}`.
    #[test]
    fn the_course_commands_answer_over_ipc() {
        let vault = ScratchDir::new("training_course_ipc");
        let (_app, webview) = ipc_app(&vault, tauri::generate_handler![training_course, training_start_course]);
        let route = route_file(vault.path(), 1);
        let preview = invoke(&webview, "training_course", serde_json::json!({ "source": { "kind": "gpx", "path": route }, "reversed": false }))
            .unwrap()
            .deserialize::<serde_json::Value>()
            .unwrap();
        assert_eq!(preview["name"], "Planned route");
        assert_eq!(preview["has_elevation"], false);
        assert!(preview["points"][0]["grade_pct"].is_number());
        let none = invoke(&webview, "training_course", serde_json::json!({ "source": { "kind": "activity", "id": "x" }, "reversed": true })).unwrap_err();
        assert!(none.to_string().contains("course.noTrack"), "{none}");
        let body = serde_json::json!({ "source": { "kind": "gpx", "path": route }, "reversed": true, "startM": 0.0, "finishM": 900.0, "gearId": null });
        let no_ride = invoke(&webview, "training_start_course", body).unwrap_err();
        assert!(no_ride.to_string().contains("training.none"), "{no_ride}");
    }

    fn found(role: SensorRole, radio: crate::models::training::Radio, address: &str) -> FoundDevice {
        FoundDevice { role, radio, address: address.into(), name: None, other_side: None, lone_side: false }
    }

    #[test]
    fn both_radios_finds_merge_by_role_and_bluetooth_fails_only_alone() {
        use crate::models::training::Radio::{Ant, Ble};
        let ble = vec![found(SensorRole::Trainer, Ble, "B1"), found(SensorRole::Strap, Ble, "B2")];
        let ant = vec![found(SensorRole::Trainer, Ant, "ant:17:1"), found(SensorRole::Pedals, Ant, "ant:11:2")];
        let merged = merge_found(Ok(ble.clone()), Ok(ant.clone()), false).unwrap();
        let addresses: Vec<&str> = merged.devices.iter().map(|f| f.address.as_str()).collect();
        assert_eq!(addresses, vec!["B1", "ant:17:1", "ant:11:2", "B2"], "by role, Bluetooth first within one");
        assert_eq!(merged.stick, None);
        let denied = link_failure(LinkFailure::PermissionDenied);
        assert_eq!(merge_found(Err(denied.clone()), Ok(Vec::new()), false), Err(denied.clone()), "nothing else found: the reason stands");
        assert_eq!(merge_found(Err(denied), Ok(ant.clone()), false).unwrap().devices.len(), 2, "the stick's finds stand");
        // The session holds the stick: it did not search, and says why.
        let held = merge_found(Ok(ble.clone()), Ok(Vec::new()), true).unwrap();
        assert_eq!((held.devices, held.stick, held.stick_in_session), (ble.clone(), None, true));
        assert!(!merged.stick_in_session);
        let busy = merge_found(Ok(ble), Err(StickProblem::InUse), false).unwrap();
        assert_eq!((busy.devices.len(), busy.stick), (2, Some(StickProblem::InUse)), "the stick says why it found nothing");
    }

    fn strings(v: &[&str]) -> Vec<String> {
        v.iter().map(|a| a.to_string()).collect()
    }

    #[test]
    fn a_device_joining_is_a_strap_or_one_pair_of_pedals() {
        assert_eq!(joining(SensorRole::Strap, strings(&["AA", " "])).unwrap(), strings(&["AA"]));
        assert_eq!(joining(SensorRole::Pedals, strings(&["L", "R"])).unwrap(), strings(&["L", "R"]));
        let longest = "x".repeat(128);
        assert_eq!(joining(SensorRole::Pedals, vec![longest.clone()]).unwrap(), vec![longest.clone()]);
        assert_eq!(joining(SensorRole::Trainer, strings(&["AA"])).unwrap_err().code, Some("training.trainerFixed"));
        let too_long = format!("{longest}x");
        for (role, bad) in [
            (SensorRole::Strap, strings(&[])),
            (SensorRole::Strap, strings(&[" "])),
            (SensorRole::Strap, strings(&["AA", "BB"])),
            (SensorRole::Pedals, strings(&["L", "L"])),
            (SensorRole::Pedals, strings(&["A", "B", "C"])),
            (SensorRole::Pedals, vec![too_long.clone()]),
        ] {
            assert_eq!(joining(role, bad.clone()).unwrap_err().code, Some("training.badDevice"), "{role:?} {bad:?}");
        }
    }

    /// The stick is the session's once: a device for it is refused after,
    /// one over Bluetooth is not, and a refused one gives it back.
    #[test]
    fn the_stick_is_taken_once_and_given_back() {
        use SensorRole::{Pedals, Strap, Trainer};
        let training = TrainingState::default();
        assert_eq!(reserve(&training, Strap, false).unwrap_err().code, Some("training.none"));
        assert!(!stick_held(&training));
        release_stick(&training, Strap, None);
        let epoch = Instant::now();
        *training.opened.lock().unwrap() = Some(Opened { epoch, stick: Vec::new() });
        assert_eq!(reserve(&training, Strap, false).unwrap(), epoch);
        assert!(!stick_held(&training), "Bluetooth does not take the stick");
        assert_eq!(reserve(&training, Strap, true).unwrap(), epoch);
        assert!(stick_held(&training));
        assert_eq!(reserve(&training, Pedals, true).unwrap_err().code, Some("training.stickHeld"));
        assert_eq!(reserve(&training, Pedals, false).unwrap(), epoch, "Bluetooth still joins");
        release_stick(&training, Pedals, None);
        assert!(stick_held(&training), "the pedals were not on it");
        release_stick(&training, Strap, Some(epoch + Duration::from_secs(1)));
        assert!(stick_held(&training), "another session's refusal is not this one's");
        release_stick(&training, Strap, Some(epoch));
        assert!(!stick_held(&training));
        // A trainer on the stick holds it for good.
        *training.opened.lock().unwrap() = Some(Opened { epoch, stick: vec![Trainer, Pedals] });
        release_stick(&training, Pedals, None);
        assert!(stick_held(&training));
    }

    /// A link that says its name once connected.
    struct Named {
        identity: crate::trainer::link::Identity,
        said: bool,
    }
    impl Named {
        fn boxed(name: String) -> Box<dyn SensorLink> {
            use crate::trainer::link::{Identity, Transport};
            Box::new(Named { identity: Identity { name: Some(name), ..Identity::new(Transport::Ble) }, said: false })
        }
    }
    impl SensorLink for Named {
        fn identity(&self) -> Option<&crate::trainer::link::Identity> {
            Some(&self.identity)
        }
        fn poll(&mut self, now: Duration) -> Vec<crate::trainer::link::LinkEvent> {
            use crate::trainer::link::LinkEvent;
            if std::mem::replace(&mut self.said, true) {
                return Vec::new();
            }
            vec![LinkEvent::Connected { at: now }, LinkEvent::Identified { at: now, identity: self.identity.clone() }]
        }
    }

    #[test]
    fn a_joining_device_goes_on_the_stick_where_planned() {
        use crate::trainer::ant::machine::Wanted;
        let ble_calls = std::cell::RefCell::new(Vec::new());
        let ble = |address: String| {
            ble_calls.borrow_mut().push(address.clone());
            Named::boxed(format!("ble {address}"))
        };
        let strap = sensor_link(strings(&["AA"]), (vec![None], Vec::new()), |_| panic!("no stick"), ble);
        assert_eq!(strap.identity().and_then(|i| i.name.clone()).as_deref(), Some("ble AA"));
        // A pair, its left on the stick: the stick asked once, the right over
        // Bluetooth, the two summed into one.
        let wanted = vec![Wanted { role: SensorRole::Pedals, number: 5 }];
        let mut asked = Vec::new();
        let on_stick = |w: Vec<Wanted>| {
            asked.push(w);
            vec![Named::boxed("stick 0".into())]
        };
        let ble = |address: String| {
            ble_calls.borrow_mut().push(address.clone());
            Named::boxed(format!("ble {address}"))
        };
        let mut pair = sensor_link(strings(&["ant:11:5", "R"]), (vec![Some(0), None], wanted.clone()), on_stick, ble);
        assert_eq!(asked, vec![wanted]);
        assert_eq!(*ble_calls.borrow(), strings(&["AA", "R"]));
        assert!(pair.identity().is_none(), "a pair, not its left alone: it names itself once both are heard");
        let events = pair.poll(Duration::from_secs(1));
        assert!(events.iter().any(|e| matches!(e, crate::trainer::link::LinkEvent::Connected { .. })), "{events:?}");
        // A channel the stick did not give: over Bluetooth after all.
        let none = |_: Vec<Wanted>| Vec::new();
        let ble = |address: String| Named::boxed(format!("ble {address}"));
        let lone = sensor_link(strings(&["ant:120:7"]), (vec![Some(0)], vec![Wanted { role: SensorRole::Strap, number: 7 }]), none, ble);
        assert_eq!(lone.identity().and_then(|i| i.name.clone()).as_deref(), Some("ble ant:120:7"));
    }

    /// The epochs the fake radios were given.
    static GIVEN: Mutex<Vec<Instant>> = Mutex::new(Vec::new());

    fn fake_radios(role: SensorRole, addresses: Vec<String>, plan: AntPlan, _: Option<[u8; 8]>, epoch: Instant) -> Box<dyn SensorLink> {
        GIVEN.lock().unwrap().push(epoch);
        Named::boxed(format!("{role:?} {} {}", addresses.join("+"), plan.1.len()))
    }

    /// A strap joins the open session, its link counting from the
    /// session's epoch; the session's end forgets what it was connected
    /// with.
    #[test]
    fn a_strap_joins_the_open_session_from_its_epoch() {
        let vault = ScratchDir::new("training_add_sensor");
        let app = app_at(&vault);
        let handle = app.handle().clone();
        let strap = || strings(&["AA"]);
        let none = block_on(add_sensor(&handle, SensorRole::Strap, strap(), None, fake_radios)).unwrap_err();
        assert_eq!(none.code, Some("training.none"));
        let clock = StepClock::new();
        clock.stop_at.store(u64::MAX, Ordering::SeqCst);
        start_session(&handle, Session::pairing(avanti(), None, None), clock.clone()).unwrap();
        let epoch = Instant::now();
        *app.state::<TrainingState>().opened.lock().unwrap() = Some(Opened { epoch, stick: Vec::new() });
        block_on(add_sensor(&handle, SensorRole::Strap, strap(), None, fake_radios)).unwrap();
        assert_eq!(*GIVEN.lock().unwrap(), vec![epoch]);
        let live = wait_for(&app, |l| l.links.iter().any(|k| k.role == SensorRole::Strap && k.state == crate::models::training::LinkState::Connected));
        let strap_row = live.links.iter().find(|k| k.role == SensorRole::Strap).unwrap();
        assert_eq!(strap_row.name.as_deref(), Some("Strap AA 0"), "over Bluetooth");
        let again = block_on(add_sensor(&handle, SensorRole::Strap, strings(&["BB"]), None, fake_radios)).unwrap_err();
        assert_eq!(again.code, Some("training.roleTaken"));
        // Over ANT+: no key, no stick; with one, a strap refused gives the
        // stick back, and pedals on it take it.
        let ant = || strings(&["ant:120:7"]);
        let no_key = block_on(add_sensor(&handle, SensorRole::Strap, ant(), None, fake_radios)).unwrap_err();
        assert_eq!(no_key.code, Some("training.noAntKey"));
        let taken = block_on(add_sensor(&handle, SensorRole::Strap, ant(), Some([1; 8]), fake_radios)).unwrap_err();
        assert_eq!(taken.code, Some("training.roleTaken"));
        assert!(!stick_held(&app.state::<TrainingState>()), "the refused strap gave the stick back");
        block_on(add_sensor(&handle, SensorRole::Pedals, strings(&["ant:11:5", "BLE-R"]), Some([1; 8]), fake_radios)).unwrap();
        assert!(stick_held(&app.state::<TrainingState>()));
        let pedals = wait_for(&app, |l| l.links.iter().any(|k| k.role == SensorRole::Pedals && k.name.is_some()));
        let row = pedals.links.iter().find(|k| k.role == SensorRole::Pedals).unwrap();
        assert_eq!(row.name.as_deref(), Some("Pedals ant:11:5+BLE-R 1"), "the left on the stick");
        let trainer = block_on(training_add_sensor(SensorRole::Trainer, strap(), handle.clone())).unwrap_err();
        assert_eq!(trainer.code, Some("training.trainerFixed"));
        // Where the radios are not, a device that may join finds none to join by.
        #[cfg(not(radios))]
        assert_eq!(block_on(training_add_sensor(SensorRole::Strap, strap(), handle.clone())).unwrap_err().code, Some("training.unsupported"));
        assert!(stick_held(&app.state::<TrainingState>()), "a trainer refused leaves the stick as it was");
        let held = block_on(add_sensor(&handle, SensorRole::Strap, ant(), Some([1; 8]), fake_radios)).unwrap_err();
        assert_eq!(held.code, Some("training.stickHeld"));
        let over_ble = block_on(add_sensor(&handle, SensorRole::Strap, strings(&["BB"]), Some([1; 8]), fake_radios)).unwrap_err();
        assert_eq!(over_ble.code, Some("training.roleTaken"));
        assert!(stick_held(&app.state::<TrainingState>()), "a refusal over Bluetooth leaves the stick taken");
        // The strap removed, another joins; the pedals removed, the stick is
        // free.
        block_on(training_remove_sensor(SensorRole::Strap, handle.clone())).unwrap();
        assert!(stick_held(&app.state::<TrainingState>()), "the pedals are on it");
        block_on(add_sensor(&handle, SensorRole::Strap, strings(&["BB"]), None, fake_radios)).unwrap();
        block_on(training_remove_sensor(SensorRole::Pedals, handle.clone())).unwrap();
        assert!(!stick_held(&app.state::<TrainingState>()));
        let refused = block_on(training_remove_sensor(SensorRole::Trainer, handle.clone())).unwrap_err();
        assert_eq!(refused.code, Some("training.trainerFixed"));
        block_on(training_leave(handle.clone())).unwrap();
        assert_eq!(*app.state::<TrainingState>().opened.lock().unwrap(), None, "forgotten with the session");
    }

    #[test]
    fn an_ant_key_typed_in_must_be_the_key_and_can_be_forgotten() {
        let vault = ScratchDir::new("training_ant_key");
        let app = app_at(&vault);
        let status = training_ant_key(app.state()).unwrap();
        assert_eq!((status.built_in, status.page.as_str()), (ant_key::built_in(), ant_key::KEY_PAGE));
        assert_eq!(status.agreement, ant_key::AGREEMENT_PAGE);
        assert_eq!(status.known, status.built_in, "nothing typed in");
        let wrong = training_set_ant_key(Some("0123456789abcdef".into()), app.state()).unwrap_err();
        assert_eq!(wrong, CommandError::coded("training.badAntKey", "That is not the ANT+ network key"));
        assert_eq!(training_ant_key(app.state()).unwrap().known, status.built_in, "a wrong one is not kept");
        // The right one is not in the sources: a stand-in and its hash take
        // its place, kept as plain hex…
        let state = app.state::<AppState>();
        let stand_in = hex::encode(<sha2::Sha256 as sha2::Digest>::digest([0x01, 0x23, 0x45, 0x67, 0x89, 0xAB, 0xCD, 0xEF]));
        set_ant_key(&state, Some("01 23 45 67 89 AB CD EF".into()), &stand_in).unwrap();
        let kept = crate::db::settings::get_setting(&state.db.lock().unwrap(), ant_key::SETTING).unwrap();
        assert_eq!(kept.as_deref(), Some("0123456789abcdef"));
        // …and read back through the real check: not the key, nothing.
        assert_eq!(ant_key(&state).unwrap(), ant_key::network_key(None), "a kept key that is not the key counts for nothing");
        training_set_ant_key(None, app.state()).unwrap();
        assert_eq!(crate::db::settings::get_setting(&state.db.lock().unwrap(), ant_key::SETTING).unwrap(), None);
    }

    #[test]
    fn devices_picked_over_ant_get_a_channel_each_on_the_stick() {
        use crate::trainer::ant::machine::Wanted;
        let picked = [(SensorRole::Trainer, "ant:17:14830"), (SensorRole::Pedals, "B-PEDAL"), (SensorRole::Strap, "ant:120:7")];
        let (channels, wanted) = ant_plan(&picked, true).unwrap();
        assert_eq!(channels, vec![Some(0), None, Some(1)]);
        assert_eq!(wanted, vec![Wanted { role: SensorRole::Trainer, number: 14830 }, Wanted { role: SensorRole::Strap, number: 7 }]);
        assert_eq!(ant_plan(&[(SensorRole::Trainer, "B")], false).unwrap(), (vec![None], Vec::new()), "all Bluetooth: no key needed");
        let no_key = ant_plan(&picked, false).unwrap_err();
        assert_eq!(no_key, CommandError::coded("training.noAntKey", "No ANT+ network key yet: enter it on the training screen"));
    }

    #[test]
    fn a_trainer_must_be_named_and_blank_sensors_are_none() {
        let no_trainer = targets("  ".into(), vec!["P".into()], None).unwrap_err();
        assert_eq!(no_trainer, CommandError::coded("training.noTrainer", "Pick a trainer to ride with"));
        let picked = targets("T".into(), vec![" ".into()], Some("H".into())).unwrap();
        assert_eq!(picked, ("T".into(), vec![], Some("H".into())));
        let pair = targets("T".into(), vec!["L".into(), "R".into()], Some(" ".into())).unwrap();
        assert_eq!(pair, ("T".into(), vec!["L".into(), "R".into()], None));
        let three = targets("T".into(), vec!["A".into(), "B".into(), "C".into()], None).unwrap_err();
        assert_eq!(three, CommandError::coded("training.tooManyPedals", "Pick one pair of pedals"));
        let twice = CommandError::coded("training.sameDevice", "One device was picked twice");
        assert_eq!(targets("T".into(), vec!["A".into(), "A".into()], None).unwrap_err(), twice);
        assert_eq!(targets("T".into(), vec!["T".into()], None).unwrap_err(), twice, "the trainer as pedals");
        assert_eq!(targets("T".into(), vec![], Some("T".into())).unwrap_err(), twice, "the trainer as the strap");
    }

    /// While a ride runs, nothing ends the process under it, and the vault
    /// says the ride holds it; a quit finishes the ride first.
    #[test]
    fn a_ride_under_way_holds_off_restarts_and_finishes_before_a_quit() {
        let vault = ScratchDir::new("training_guards");
        let app = app_at(&vault);
        let handle = app.handle().clone();
        let quit = Arc::new(AtomicBool::new(false));
        let quitter = || {
            let quit = quit.clone();
            move || quit.store(true, Ordering::SeqCst)
        };
        // No ride: nothing to wait for.
        ensure_no_ride(&handle).unwrap();
        assert!(!finish_before_exit(&handle, quitter()));
        // Without the training state at all (an app that never had one).
        let bare = mock_app_at(&vault);
        ensure_no_ride(bare.handle()).unwrap();
        assert!(!finish_before_exit(bare.handle(), quitter()));

        let clock = StepClock::new();
        clock.stop_at.store(3_000, Ordering::SeqCst);
        start_session(&handle, Session::pairing(avanti(), None, None), clock.clone()).unwrap();
        wait_for(&app, |_| true);
        ensure_no_ride(&handle).unwrap(); // pairing is no ride yet
        assert!(!finish_before_exit(&handle, quitter()), "pairing: quit at once");

        block_on(training_begin(handle.clone())).unwrap();
        wait_for(&app, |l| l.phase == TrainingPhase::Riding);
        let ride = Some("training.rideUnderWay");
        assert_eq!(ensure_no_ride(&handle).unwrap_err().code, ride);
        assert_eq!(crate::commands::settings::restart_app(handle.clone()).unwrap_err().code, ride);
        assert_eq!(block_on(crate::commands::settings::install_update(handle.clone())).unwrap_err().code, ride);
        let scopes = crate::crypto::EncryptionScopes { activities: true, database: false, photos: false };
        let encrypt = block_on(crate::commands::settings::enable_encryption("pw".into(), scopes, handle.clone()));
        assert_eq!(encrypt.unwrap_err().code, ride, "the vault names the ride that holds it");

        clock.stop_at.store(u64::MAX, Ordering::SeqCst);
        // A ride with seconds in it (an empty one is not imported): the
        // clock runs before the quit, however slow the machine.
        wait_for(&app, |l| l.ride_s >= 3);
        assert!(!hold_exit(&handle, Some(tauri::RESTART_EXIT_CODE), quitter()), "a restart cannot be held");
        assert!(hold_exit(&handle, Some(0), quitter()), "the quit waits for the ride");
        assert!(!finish_before_exit(&handle, quitter()), "asked again: quit at once");
        let deadline = Instant::now() + Duration::from_secs(20);
        while !quit.load(Ordering::SeqCst) {
            assert!(Instant::now() < deadline, "never quit");
            std::thread::yield_now();
        }
        assert!(journal::pending(&vault).is_empty(), "the ride was finished, not left");
        let n: i64 = app.state::<AppState>().db.lock().unwrap().query_row("SELECT COUNT(*) FROM activity", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
        assert!(!app.state::<TrainingState>().quitting.load(Ordering::SeqCst), "the next quit waits again");
        // The app quits here; in the test the session is left.
        ensure_no_ride(&handle).unwrap();
        block_on(training_leave(handle)).unwrap();
    }

    /// A ride whose thread is gone cannot be finished: the quit goes at once.
    #[test]
    fn a_quit_whose_ride_thread_is_gone_goes_at_once() {
        let vault = ScratchDir::new("training_gone");
        let app = app_at(&vault);
        let training = app.state::<TrainingState>();
        let (tx, rx) = channel();
        drop(rx);
        *training.orders.lock().unwrap() = Some(tx);
        *training.live.lock().unwrap() = Some(TrainingLive {
            phase: TrainingPhase::Riding,
            ride_s: 0,
            lap_s: 0,
            lap: 1,
            watts: None,
            power_from: None,
            trainer_watts: None,
            cadence_rpm: None,
            heart_rate: None,
            speed_kmh: None,
            distance_m: 0.0,
            avg_watts: None,
            peak_w: [None; 5],
            profile: None,
            links: vec![],
            warnings: vec![],
            slept_s: 0,
            erg: None,
            erg_unsupported: false,
            release_unconfirmed: false,
            sim: None,
            devices: vec![],
            power_match: None,
            workout: None,
        });
        assert!(!finish_before_exit(app.handle(), || {}));
    }

    /// A sealed journal says why it waits: the vault is locked, or it was
    /// sealed under another vault's key.
    #[test]
    fn a_sealed_left_over_ride_says_why_it_cannot_open() {
        let vault = ScratchDir::new("training_sealed");
        let app = app_at(&vault);
        left_over_ride(&vault, START, Some([5; 32]), 10);
        let one = || block_on(training_pending(app.handle().clone())).unwrap().remove(0);
        let elsewhere = one();
        assert!(elsewhere.sealed_elsewhere && !elsewhere.locked, "a plain vault: sealed elsewhere");
        crate::crypto::write_vault_lock(&vault, &lock(true)).unwrap();
        let locked = one();
        assert!(locked.locked && !locked.sealed_elsewhere, "the vault is locked");
    }

    /// Devices are let go of at the exit and at no other event, and with
    /// none held there is nothing to wait for. (On Linux the links connect
    /// no more from here on in this process: no test connects a radio.)
    #[test]
    fn devices_are_let_go_of_at_the_exit_only() {
        let started = Instant::now();
        let_go_of_devices_at(false);
        #[cfg(radios)]
        assert!(!crate::trainer::ble::driver::quitting(), "another event lets go of nothing");
        let_go_of_devices_at(true);
        #[cfg(radios)]
        assert_eq!(crate::trainer::ble::driver::quitting(), cfg!(target_os = "linux"));
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    /// What a connect refuses, it refuses before any radio is started.
    #[cfg(radios)]
    #[test]
    fn a_connect_is_refused_before_any_radio_starts() {
        // The CI's run without the radios must not be this build: were
        // build.rs deaf to the switch, that run would pass on these tests.
        assert_ne!(std::env::var("SYZIFY_RADIOS").as_deref(), Ok("0"), "build.rs did not hear SYZIFY_RADIOS");
        let vault = ScratchDir::new("training_refused_early");
        let app = app_at(&vault);
        let connect = |trainer: &str, strap: Option<&str>| training_connect(trainer.into(), vec![], strap.map(Into::into), app.handle().clone());
        assert_eq!(connect("", None).unwrap_err().code, Some("training.noTrainer"));
        // A device on the stick, and no key for its network in this build
        // or the settings.
        let keyless = ant_key(&app.state::<AppState>()).unwrap().is_none();
        for (trainer, strap) in keyless.then_some([("ant:11:1", None), ("AA", Some("ant:120:2"))]).into_iter().flatten() {
            assert_eq!(connect(trainer, strap).unwrap_err().code, Some("training.noAntKey"));
        }
        assert!(app.state::<TrainingState>().orders.lock().unwrap().is_none(), "no session was started");
    }

    /// Where the radios are not (Windows) there is nothing to scan or connect.
    #[cfg(not(radios))]
    #[test]
    fn other_systems_have_no_training() {
        let vault = ScratchDir::new("training_elsewhere");
        let app = app_at(&vault);
        assert_eq!(block_on(training_scan(None, app.handle().clone())).unwrap_err(), unsupported());
        let connect = training_connect("T".into(), vec![], None, app.handle().clone());
        assert_eq!(connect.unwrap_err(), unsupported());
        let nameless = training_connect("".into(), vec![], None, app.handle().clone());
        assert_eq!(nameless.unwrap_err().code, Some("training.noTrainer"));
        // The async scan answers over IPC too.
        let (_ipc, webview) = ipc_app(&vault, tauri::generate_handler![training_scan]);
        let refused = invoke(&webview, "training_scan", serde_json::json!({})).unwrap_err();
        assert!(refused.to_string().contains("training.unsupported"), "{refused}");
    }
}
