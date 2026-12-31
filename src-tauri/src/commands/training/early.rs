//! A device plugin's saved device, connected ahead of a ride (#559): when the
//! app starts, or when the rider asks. A trainer that bridges such a device
//! itself would otherwise take it first. The whole `PluginDevice` (the radio
//! link, the plugin's instance and its state) is handed to the ride as it
//! pairs, so the device is connected once. A ride that ends lets its devices
//! go: this one is connected again at the next start, or when asked.
//!
//! A `PluginDevice` that is dropped waits for its plugin to stop, up to a
//! second (see `plugins::device`): none is dropped here under a lock, on a
//! command's thread or on the async runtime's. `let_go` does it on a thread
//! of its own, as the ride does.

use super::{AppHandle, AppState, CommandError, DeviceRadioBox, Manager, Order, Runtime, TrainingState};
use crate::models::training::{PluginDeviceLive, PluginDeviceStatus};
use crate::plugins::devices::{self, Allowed, DevicePlugin};
use crate::trainer::plugin_device::PluginDevice;
use std::collections::HashMap;
use std::sync::mpsc::Sender;
use std::time::Duration;

#[derive(Default)]
pub(super) struct EarlyDevices {
    /// The links that live, by plugin.
    links: HashMap<String, PluginDevice>,
    /// What a link that ended (it failed, was refused, its plugin stopped)
    /// last showed, by plugin, with its device's address: its card says
    /// why, and nothing is held or polled for it any more.
    over: HashMap<String, (String, PluginDeviceLive)>,
    /// A worker polls the links.
    polling: bool,
}

impl EarlyDevices {
    /// What the card of the plugin `id` shows of its device at `address`.
    pub(super) fn live(&self, id: &str, address: &str) -> Option<PluginDeviceLive> {
        match self.links.get(id) {
            Some(device) => (device.address == address).then(|| device.live()),
            None => self.over.get(id).filter(|(of, _)| of == address).map(|(_, live)| live.clone()),
        }
    }

    /// The plugin `id` has no device connected ahead any more.
    pub(super) fn remove(&mut self, id: &str) {
        self.over.remove(id);
        let_go(self.links.remove(id));
    }

    /// Nothing is connected ahead any more.
    pub(super) fn clear(&mut self) {
        self.over.clear();
        let_go(self.links.drain().map(|(_, device)| device));
    }

    /// `plugin`'s link to `address` for a ride to take over, if there is
    /// one worth it: to that very device, started by this very plugin (an
    /// update is another one), and alive. One that is not is let go.
    pub(super) fn take(&mut self, plugin: &DevicePlugin, address: &str) -> Option<PluginDevice> {
        self.over.remove(&plugin.id);
        let device = self.links.remove(&plugin.id)?;
        if device.address == address && device.manifest == plugin.manifest && alive(&device) {
            return Some(device);
        }
        let_go(Some(device));
        None
    }

    /// The plugin whose live link holds the device at `address`: a device
    /// has one owner.
    fn holder(&self, address: &str) -> Option<&str> {
        self.links.iter().find(|(_, device)| device.address == address && alive(device)).map(|(id, _)| id.as_str())
    }

    /// `device` is its plugin's link from now on, in place of the one it
    /// had. Returns whether a worker must be started: there is one at most,
    /// even if a device is added while the last one is handed to a ride.
    fn insert(&mut self, device: PluginDevice) -> bool {
        self.over.remove(&device.plugin_id);
        let_go(self.links.insert(device.plugin_id.clone(), device));
        !std::mem::replace(&mut self.polling, true)
    }

    /// One turn of the worker; false once nothing is left to poll. With
    /// `check`, the links whose plugin may run no more, or which the rider
    /// no longer wants connected at the start, are let go first.
    fn poll(&mut self, state: &AppState, check: bool) -> bool {
        // A vault that is busy is not waited for, with notifications to drain:
        // asked again at the next check. What it could not tell lets go of
        // nothing either (as `Allowed::Unknown`).
        if check {
            if let Ok(db) = state.db.try_lock() {
                let_go(self.links.extract_if(|id, device| {
                    devices::still_allowed(&db, &state.vault_path, id, &device.manifest) == Allowed::No
                        || devices::launch_device(&db, id).is_ok_and(|chosen| chosen.as_deref() != Some(device.address.as_str()))
                }).map(|(_, device)| device));
            }
        }
        for device in self.links.values_mut() {
            // The handshake goes on and the card has what to show. What the
            // device sends the ride is dropped: there is no ride.
            let _ = device.poll();
        }
        self.put_aside();
        self.polling = !self.links.is_empty();
        self.polling
    }

    /// The links that are over are let go, and what each last showed is
    /// kept for its card. (Not in `poll` itself: a test has a device's poll
    /// panic there, and what the coverage counts of a function after a
    /// panic passed through it is off by one.)
    fn put_aside(&mut self) {
        for (id, device) in self.links.extract_if(|_, device| !alive(device)).collect::<Vec<_>>() {
            self.over.insert(id, (device.address.clone(), device.live()));
            let_go(Some(device));
        }
    }
}

/// Whether the link is still worth having: one that failed, was refused or
/// whose plugin stopped stays so. It is not handed to a ride, and asking
/// again starts another in its place.
fn alive(device: &PluginDevice) -> bool {
    matches!(device.live().status, PluginDeviceStatus::Searching | PluginDeviceStatus::Connecting | PluginDeviceStatus::Ready)
}

/// Devices no longer wanted: their plugins stop (each up to a second) on a
/// thread of their own, whoever let them go and under whatever lock.
pub(super) fn let_go(gone: impl IntoIterator<Item = PluginDevice>) {
    let gone: Vec<PluginDevice> = gone.into_iter().collect();
    if !gone.is_empty() {
        std::thread::spawn(move || drop(gone));
    }
}

fn taken() -> CommandError {
    CommandError::coded("training.deviceTaken", "Another plugin is connected to this device")
}

/// Whether there is room for a link of `plugin` to `address`: not under a
/// session, which links its own devices, and not when the plugin holds that
/// device already. Another plugin holding it is an error.
fn room(orders: &Option<Sender<Order>>, early: &EarlyDevices, plugin: &DevicePlugin, address: &str) -> Result<bool, CommandError> {
    match (orders, early.holder(address)) {
        (Some(_), _) => Ok(false),
        (None, None) => Ok(true),
        (None, Some(holder)) if holder == plugin.id => Ok(false),
        (None, Some(_)) => Err(taken()),
    }
}

/// Connects `plugin`'s device at `address` over the radio `link` starts, and
/// keeps it polled until a ride takes it or it is let go. Nothing is started
/// where there is no room for it (`room`), which is no error but for a
/// device another plugin holds.
///
/// The link is started outside the locks (a panic there must not end
/// training for good; the callers hold none either), so the room is asked
/// about twice: before it, not to start a link for nothing, and after it
/// under the session's lock, so that none is left behind a session that
/// began meanwhile. Two calls at once for one device are settled the same
/// way: the second finds the first's link and lets its own go.
pub(super) fn connect<R: Runtime>(
    app: &AppHandle<R>,
    plugin: &DevicePlugin,
    address: &str,
    link: impl FnOnce(&DevicePlugin, &str) -> DeviceRadioBox,
) -> Result<(), CommandError> {
    let training = app.state::<TrainingState>();
    if !room(&*training.orders.lock().map_err(|e| e.to_string())?, &training.early(), plugin, address)? {
        return Ok(());
    }
    let device = PluginDevice::start(plugin, address, link(plugin, address));
    // Only read: a lock that a panic left behind answers as well.
    let orders = training.orders.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut early = training.early();
    match room(&orders, &early, plugin, address) {
        Ok(true) => {
            if early.insert(device) {
                work(app.clone());
            }
            Ok(())
        }
        // No room any more (a session began meanwhile, the device was taken): the link just started is let go.
        other => {
            let_go(Some(device));
            other.map(|_| ())
        }
    }
}

/// A worker's hold on its place. One that ends by a panic (a device's poll)
/// would leave `polling` set, and no worker would ever start again: the
/// links it had are let go, the one that panicked among them, and the place
/// is free for the next.
struct Working<R: Runtime>(AppHandle<R>);

impl<R: Runtime> Drop for Working<R> {
    fn drop(&mut self) {
        if std::thread::panicking() {
            let training = self.0.state::<TrainingState>();
            let mut early = training.early();
            early.clear();
            early.polling = false;
        }
    }
}

/// The worker: polls the links twenty times a second, and has them checked
/// once a second, until none is left.
fn work<R: Runtime>(app: AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        let working = Working(app);
        let app = &working.0;
        let mut ticks = 0;
        loop {
            if !app.state::<TrainingState>().early().poll(&app.state::<AppState>(), ticks == 0) {
                return;
            }
            ticks = (ticks + 1) % 20;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    });
}

/// The app has started and its vault is open: every device opted in is
/// connected, each over the radio `link` starts. Without an opt-in Bluetooth
/// is not touched, and a plugin goes through the same checks as for a ride.
pub(crate) fn at_launch<R: Runtime>(app: &AppHandle<R>, link: impl Fn(&DevicePlugin, &str) -> DeviceRadioBox) {
    // Read first, and the links started with the vault let go (as `device_on_launch` does).
    let wanted: Vec<(DevicePlugin, String)> = {
        let state = app.state::<AppState>();
        let Ok(db) = state.db.lock() else { return };
        let opted = |plugin: DevicePlugin| devices::launch_device(&db, &plugin.id).ok().flatten().map(|address| (plugin, address));
        devices::list(&db, &state.vault_path).unwrap_or_default().into_iter().filter_map(opted).collect()
    };
    for (plugin, address) in wanted {
        if let Err(e) = connect(app, &plugin, &address, &link) {
            eprintln!("device plugin {}: its device not connected at the start: {}", plugin.id, e.message);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        add_remembered_devices, device_on_launch, training_add_plugin_device, training_chosen_plugin_devices, training_device_on_launch,
        training_forget_plugin_device,
    };
    use super::*;
    use crate::plugins::device::DeviceEvent;
    use crate::test_support::{mock_app_at, ScratchDir};
    use crate::trainer::ble::device_machine::Status;
    use crate::trainer::plugin_device::tests::{connected, plugin, press, probe, Air, FakeRadio};
    use std::sync::{Arc, Mutex};
    use std::time::Instant;

    const ID: &str = "com.remote";
    const OTHER: &str = "com.other";
    type App = tauri::App<tauri::test::MockRuntime>;

    /// The probe installed as the device plugin `id`, turned on, with the device at `address` saved for it.
    fn install(app: &App, vault: &std::path::Path, id: &str, version: &str, address: &str) {
        let folder = vault.join("plugins").join(id);
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::copy(probe(), folder.join("plugin.wasm")).unwrap();
        let state = app.state::<AppState>();
        let db = state.db.lock().unwrap();
        crate::db::plugins::upsert_plugin(&db, &crate::models::plugin::Plugin {
            id: id.into(), name: "Remote".into(), version: version.into(), author: None,
            description: None, enabled: false, signed: true, source: format!("plugins/{id}"),
            manifest: format!(r#"{{"id":"{id}","name":"Remote","version":"{version}","entry":"plugin.wasm","permissions":["ble:service=fe00","ride:input"]}}"#),
            installed_at: String::new(), updated_at: String::new(),
        }).unwrap();
        crate::plugins::consent::set_enabled(&db, id, true).unwrap();
        devices::remember(&db, id, Some(address), None).unwrap();
    }

    fn setup(vault: &std::path::Path) -> App {
        let app = mock_app_at(vault);
        app.manage(TrainingState::default());
        install(&app, vault, ID, "1", "AA");
        app
    }

    /// One of these tests at a time: each starts plugins, and a module loads slowly while many load at once
    /// (the tests of `plugin_device` wait for theirs meanwhile).
    fn alone() -> std::sync::MutexGuard<'static, ()> {
        static ONE: Mutex<()> = Mutex::new(());
        ONE.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn until(mut predicate: impl FnMut() -> bool) {
        let start = Instant::now();
        while !predicate() {
            // Long: a plugin's module loads slowly while many tests load theirs, under coverage above all.
            assert!(start.elapsed() < Duration::from_secs(30), "device timeout");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// The device was let go: on a thread of its own, so not at once.
    fn gone(air: &Arc<Mutex<Air>>) {
        until(|| air.lock().unwrap().dropped);
    }

    fn held(air: &Arc<Mutex<Air>>) -> bool {
        !air.lock().unwrap().dropped
    }

    /// A fake radio for `link`, handed out once.
    fn once() -> (std::cell::RefCell<Option<FakeRadio>>, Arc<Mutex<Air>>) {
        let (radio, air) = FakeRadio::new();
        (std::cell::RefCell::new(Some(radio)), air)
    }

    /// The plugin `id`'s device opted in and connected over a fake radio.
    fn start(app: &App, id: &str, address: &str) -> Arc<Mutex<Air>> {
        let (slot, air) = once();
        device_on_launch(app.handle(), id, address, true, |_, _| Box::new(slot.borrow_mut().take().unwrap())).unwrap();
        assert!(slot.borrow().is_none(), "a link was started");
        air
    }

    fn card(app: &App) -> crate::models::training::ChosenPluginDevice {
        training_chosen_plugin_devices(app.handle().clone()).unwrap().into_iter().find(|c| c.plugin_id == ID).unwrap()
    }

    #[test]
    fn only_the_chosen_device_starts_and_the_same_instance_joins_pairing() {
        let _alone = alone();
        let vault = ScratchDir::new("early_handoff");
        let app = setup(&vault);
        let h = app.handle();
        let state = app.state::<AppState>();
        at_launch(h, |_, _| panic!("no opt-in"));
        assert!(training_device_on_launch(ID.into(), "BB".into(), true, h.clone()).is_err(), "not the saved device");
        devices::set_on_launch(&state.db.lock().unwrap(), ID, Some("AA")).unwrap();
        let (slot, air) = once();
        air.lock().unwrap().events.extend([connected(), press(&[2, 1]), press(&[1, 7]), DeviceEvent::Tick]);
        at_launch(h, |_, address| {
            assert_eq!(address, "AA");
            Box::new(slot.borrow_mut().take().unwrap())
        });
        at_launch(h, |_, _| panic!("duplicate link"));
        until(|| card(&app).early.is_some_and(|d| d.label.as_deref() == Some("heard 4")));
        assert_eq!(air.lock().unwrap().writes.len(), 1);
        let (tx, rx) = std::sync::mpsc::channel();
        *app.state::<TrainingState>().orders.lock().unwrap() = Some(tx);
        add_remembered_devices(h, |_, _| panic!("pairing must reuse the BLE link"));
        let Ok(Order::AddDevice(mut device)) = rx.try_recv() else { panic!("no device") };
        assert!(held(&air));
        assert!(device.poll().is_empty(), "pre-ride shift discarded");
        assert!(card(&app).early.is_none());
        // Under a session nothing is connected ahead: the session links its own.
        at_launch(h, |_, _| panic!("a session is under way"));
        assert!(device_on_launch(h, ID, "AA", true, |_, _| panic!("a session is under way")).is_ok(), "the choice is kept all the same");
        assert!(card(&app).connect_on_launch);
        air.lock().unwrap().events.push(DeviceEvent::Tick);
        until(|| {
            let _ = device.poll();
            device.live().label.as_deref() == Some("heard 5")
        });
        drop(device);
        assert!(!held(&air));
    }

    #[test]
    fn release_on_opt_out_disable_and_forget() {
        let _alone = alone();
        let vault = ScratchDir::new("early_release");
        let app = setup(&vault);
        let h = app.handle();
        let state = app.state::<AppState>();
        let air = start(&app, ID, "AA");
        let links = || app.state::<TrainingState>().early().links.len();
        training_device_on_launch(ID.into(), "AA".into(), false, h.clone()).unwrap();
        assert_eq!(links(), 0, "at once, not when the worker looks");
        gone(&air);
        assert!(!card(&app).connect_on_launch);
        assert!(card(&app).early.is_none());
        let air = start(&app, ID, "AA");
        crate::plugins::consent::set_enabled(&state.db.lock().unwrap(), ID, false).unwrap();
        gone(&air);
        at_launch(h, |_, _| panic!("disabled plugin"));
        crate::plugins::consent::set_enabled(&state.db.lock().unwrap(), ID, true).unwrap();
        let air = start(&app, ID, "AA");
        training_forget_plugin_device(ID.into(), h.clone()).unwrap();
        assert_eq!(links(), 0, "at once, not when the worker looks");
        gone(&air);
        assert!(!devices::on_launch(&state.db.lock().unwrap(), ID, "AA").unwrap());
    }

    #[test]
    fn letting_go_holds_up_neither_the_caller_nor_the_vault() {
        let _alone = alone();
        let vault = ScratchDir::new("early_let_go");
        let app = setup(&vault);
        let air = start(&app, ID, "AA");
        // The radio takes its time to let go, as a plugin does to stop.
        air.lock().unwrap().slow_drop = true;
        device_on_launch(app.handle(), ID, "AA", false, |_, _| panic!("turned off")).unwrap();
        assert!(held(&air), "the caller is not kept waiting for it");
        gone(&air);
    }

    #[test]
    fn asked_for_it_connects_at_once_and_what_failed_is_connected_anew() {
        let _alone = alone();
        let vault = ScratchDir::new("early_ask");
        let app = setup(&vault);
        let h = app.handle();
        let (slot, air) = once();
        device_on_launch(h, ID, "AA", true, |_, address| {
            assert_eq!(address, "AA");
            // The choice is in the vault before the link starts, and the vault is let go: the worker's first
            // check, which may come at once, finds the device opted in.
            assert!(devices::on_launch(&app.state::<AppState>().db.lock().unwrap(), ID, address).unwrap(), "chosen before the link starts");
            Box::new(slot.borrow_mut().take().unwrap())
        })
        .unwrap();
        assert!(card(&app).connect_on_launch);
        assert_eq!(card(&app).early.unwrap().status, PluginDeviceStatus::Searching);
        // Asked again while it holds: the link that is there stays, and no second one is started.
        device_on_launch(h, ID, "AA", true, |_, _| panic!("one link to a device")).unwrap();
        assert!(held(&air));
        // The link failed: it is let go by itself, and its card goes on saying why.
        air.lock().unwrap().status = Status::Failed("Bluetooth is off".into());
        gone(&air);
        assert_eq!(card(&app).early.unwrap().status, PluginDeviceStatus::Failed);
        until(|| !app.state::<TrainingState>().early().polling);
        // Turned off, the card says nothing of the old failure; turned on again, it is a new link.
        device_on_launch(h, ID, "AA", false, |_, _| panic!("turned off")).unwrap();
        assert!(card(&app).early.is_none());
        let again = start(&app, ID, "AA");
        assert_eq!(card(&app).early.unwrap().status, PluginDeviceStatus::Searching);
        // One that was refused is not what a ride takes over, were it still there.
        again.lock().unwrap().status = Status::Refused;
        let (tx, rx) = std::sync::mpsc::channel();
        *app.state::<TrainingState>().orders.lock().unwrap() = Some(tx);
        let (slot, fresh) = once();
        add_remembered_devices(h, |_, _| Box::new(slot.borrow_mut().take().unwrap()));
        gone(&again);
        let Ok(Order::AddDevice(device)) = rx.try_recv() else { panic!("no device") };
        assert!(held(&fresh), "the ride has a link of its own");
        assert!(card(&app).early.is_none(), "and the card is the ride's");
        drop(device);
    }

    #[test]
    fn a_second_plugin_s_device_is_polled_by_the_worker_that_is_there() {
        let _alone = alone();
        let vault = ScratchDir::new("early_two");
        let app = setup(&vault);
        let h = app.handle();
        install(&app, &vault, OTHER, "1", "CC");
        let training = app.state::<TrainingState>();
        let first = start(&app, ID, "AA");
        // A worker is there, and stays while it has a link: the second device comes while it polls, and is polled
        // all the same. (That no second worker starts is not seen from here.)
        assert!(training.early().polling);
        let second = start(&app, OTHER, "CC");
        assert_eq!(training.early().links.len(), 2);
        for air in [&first, &second] {
            air.lock().unwrap().events.extend([connected(), DeviceEvent::Tick]);
        }
        let heard = |id: &str, address: &str| training.early().live(id, address).is_some_and(|d| d.label.as_deref() == Some("heard 2"));
        until(|| heard(ID, "AA") && heard(OTHER, "CC"));
        // Each is let go by itself, and the worker ends with the last.
        device_on_launch(h, ID, "AA", false, |_, _| panic!("turned off")).unwrap();
        gone(&first);
        assert!(held(&second));
        device_on_launch(h, OTHER, "CC", false, |_, _| panic!("turned off")).unwrap();
        gone(&second);
        until(|| !training.early().polling);
    }

    #[test]
    fn the_link_follows_the_saved_choice() {
        let _alone = alone();
        let vault = ScratchDir::new("early_choice");
        let app = setup(&vault);
        let h = app.handle();
        let state = app.state::<AppState>();
        // The same device chosen again (found by a new search) keeps its link.
        let air = start(&app, ID, "AA");
        training_add_plugin_device(ID.into(), "AA".into(), Some("Named".into()), h.clone()).unwrap();
        assert!(held(&air));
        assert!(card(&app).early.is_some());
        // Another device chosen: the link to the old one goes with the opt-in.
        training_add_plugin_device(ID.into(), "BB".into(), None, h.clone()).unwrap();
        assert!(app.state::<TrainingState>().early().links.is_empty(), "at once, not when the worker looks");
        gone(&air);
        assert!(card(&app).early.is_none());
        assert!(!card(&app).connect_on_launch);
        // An opt-in that is gone from the vault by another way is noticed by the worker's check.
        devices::remember(&state.db.lock().unwrap(), ID, Some("AA"), None).unwrap();
        let air = start(&app, ID, "AA");
        let check = || app.state::<TrainingState>().early().poll(&state, true);
        assert!(check(), "allowed and opted in: it stays");
        assert!(held(&air));
        devices::set_on_launch(&state.db.lock().unwrap(), ID, None).unwrap();
        assert!(!check(), "nothing is left to poll");
        gone(&air);
        // A vault that is busy lets go of nothing. (Held from before the opt-in goes: the worker's own check
        // finds it busy too.)
        let air = start(&app, ID, "AA");
        let busy = state.db.lock().unwrap();
        devices::set_on_launch(&busy, ID, None).unwrap();
        assert!(check());
        assert!(held(&air));
        drop(busy);
        // No worker is left behind the test.
        app.state::<TrainingState>().early().clear();
        gone(&air);
    }

    #[test]
    fn a_ride_takes_over_only_its_plugin_s_live_link_to_that_device() {
        let _alone = alone();
        let mut early = EarlyDevices::default();
        let remote = plugin(ID, probe(), true);
        let link = |address: &str| {
            let (radio, air) = FakeRadio::new();
            (PluginDevice::start(&remote, address, Box::new(radio)), air)
        };
        let (device, air) = link("AA");
        assert!(early.insert(device), "the first link wants a worker");
        // The card of that plugin's device at that address, and no other's.
        assert!(early.live(ID, "AA").is_some());
        assert!(early.live(ID, "BB").is_none());
        assert!(early.live(OTHER, "AA").is_none());
        assert_eq!(early.holder("AA"), Some(ID));
        assert_eq!(early.holder("BB"), None);
        // A ride whose plugin was given another device since does not get this link.
        assert!(early.take(&remote, "BB").is_none());
        gone(&air);
        assert!(early.live(ID, "AA").is_none());
        // Nor one whose plugin was updated since: that is another plugin.
        let (device, air) = link("AA");
        assert!(!early.insert(device), "the worker is the one there is");
        let updated = DevicePlugin { manifest: "another manifest".into(), ..remote.clone() };
        assert!(early.take(&updated, "AA").is_none());
        gone(&air);
        // Nor a link that is over, though the worker has not yet put it aside; and such a one holds no device.
        let (device, air) = link("AA");
        early.insert(device);
        air.lock().unwrap().status = Status::Refused;
        assert_eq!(early.holder("AA"), None);
        assert!(early.take(&remote, "AA").is_none());
        gone(&air);
        // The very plugin, the very device: handed over as it is.
        let (device, air) = link("AA");
        early.insert(device);
        let handed = early.take(&remote, "AA").unwrap();
        assert!(held(&air));
        assert!(early.holder("AA").is_none());
        drop(handed);
        // A link put in a plugin's place lets the one before it go.
        let (first, one) = link("AA");
        let (second, two) = link("BB");
        early.insert(first);
        early.insert(second);
        gone(&one);
        assert!(held(&two));
        assert_eq!(early.holder("BB"), Some(ID));
        early.clear();
        gone(&two);
    }

    #[test]
    fn a_device_has_one_plugin_and_a_session_that_begins_meanwhile_keeps_none_ahead() {
        let _alone = alone();
        let vault = ScratchDir::new("early_owner");
        let app = setup(&vault);
        let h = app.handle();
        let state = app.state::<AppState>();
        install(&app, &vault, OTHER, "1", "AA");
        let air = start(&app, ID, "AA");
        // Another plugin given the same device: refused in words, and its choice not kept.
        let refused = device_on_launch(h, OTHER, "AA", true, |_, _| panic!("the device has an owner")).unwrap_err();
        assert_eq!(refused.code, Some("training.deviceTaken"));
        assert!(!devices::on_launch(&state.db.lock().unwrap(), OTHER, "AA").unwrap());
        // At the start too, were both opted in: the second is not connected, and the first stays.
        devices::set_on_launch(&state.db.lock().unwrap(), OTHER, Some("AA")).unwrap();
        at_launch(h, |_, _| panic!("the device has an owner"));
        assert!(held(&air));
        // A session opens while the other plugin's link to a device of its own is started: that link is let go,
        // which is no error, and nothing of that plugin is connected ahead.
        devices::remember(&state.db.lock().unwrap(), OTHER, Some("CC"), None).unwrap();
        let (slot, late) = once();
        let (tx, rx) = std::sync::mpsc::channel();
        device_on_launch(h, OTHER, "CC", true, |_, _| {
            *app.state::<TrainingState>().orders.lock().unwrap() = Some(tx.clone());
            Box::new(slot.borrow_mut().take().unwrap())
        })
        .unwrap();
        gone(&late);
        assert!(app.state::<TrainingState>().early().live(OTHER, "CC").is_none());
        // The session takes the first plugin's link. One it is not handed (its plugin was turned off a moment
        // ago, and the worker has not looked yet) does not stay connected behind it.
        crate::plugins::consent::set_enabled(&state.db.lock().unwrap(), ID, false).unwrap();
        let (slot, others) = once();
        add_remembered_devices(h, |plugin, _| {
            assert_eq!(plugin.id, OTHER, "the plugin turned off has no device in the ride");
            Box::new(slot.borrow_mut().take().unwrap())
        });
        assert!(app.state::<TrainingState>().early().links.is_empty(), "nothing is connected ahead under a session");
        gone(&air);
        let Ok(Order::AddDevice(device)) = rx.try_recv() else { panic!("no device") };
        assert!(held(&others));
        drop(device);
    }

    #[test]
    fn a_plugin_updated_before_the_ride_pairs_gets_a_link_of_its_own() {
        let _alone = alone();
        let vault = ScratchDir::new("early_update");
        let app = setup(&vault);
        let h = app.handle();
        let air = start(&app, ID, "AA");
        // Updated: the same device is saved for it, and what was connected ahead was the plugin before.
        install(&app, &vault, ID, "2", "AA");
        let (tx, rx) = std::sync::mpsc::channel();
        *app.state::<TrainingState>().orders.lock().unwrap() = Some(tx);
        let (slot, fresh) = once();
        add_remembered_devices(h, |_, _| Box::new(slot.borrow_mut().take().unwrap()));
        gone(&air);
        let Ok(Order::AddDevice(device)) = rx.try_recv() else { panic!("no device") };
        assert!(device.manifest.contains(r#""version":"2""#));
        assert!(held(&fresh));
        drop(device);
    }

    #[test]
    fn what_goes_wrong_with_one_link_ends_neither_training_nor_the_vault() {
        let _alone = alone();
        let vault = ScratchDir::new("early_broken");
        let app = setup(&vault);
        let h = app.handle();
        let state = app.state::<AppState>();
        let training = app.state::<TrainingState>();
        // The radio could not be started: neither the vault nor the session's lock is left unusable.
        let failed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| device_on_launch(h, ID, "AA", true, |_, _| panic!("no radio"))));
        assert!(failed.is_err());
        assert!(state.db.lock().is_ok());
        assert!(training.orders.lock().is_ok());
        // A device whose poll panics takes the worker with it, under the lock of the devices connected ahead. They
        // are let go, and the next one asked for is connected and polled as if nothing had happened.
        let air = start(&app, ID, "AA");
        air.lock().unwrap().broken = true;
        gone(&air);
        until(|| !training.early().polling);
        assert!(card(&app).early.is_none());
        let (slot, healthy) = once();
        healthy.lock().unwrap().events.extend([connected(), press(&[2, 1]), DeviceEvent::Tick]);
        device_on_launch(h, ID, "AA", true, |_, _| Box::new(slot.borrow_mut().take().unwrap())).unwrap();
        until(|| card(&app).early.is_some_and(|d| d.label.is_some()));
        training_forget_plugin_device(ID.into(), h.clone()).unwrap();
        gone(&healthy);
    }

    #[test]
    fn a_device_a_ride_did_not_take_is_let_go_off_the_caller_s_thread() {
        let _alone = alone();
        let vault = ScratchDir::new("early_undelivered");
        let app = setup(&vault);
        let air = start(&app, ID, "AA");
        air.lock().unwrap().slow_drop = true;
        // The session's thread is gone, its orders not yet withdrawn.
        *app.state::<TrainingState>().orders.lock().unwrap() = Some(std::sync::mpsc::channel().0);
        add_remembered_devices(app.handle(), |_, _| panic!("the link connected ahead is the one handed over"));
        assert!(held(&air), "the caller is not kept waiting for it");
        gone(&air);
    }
}
