//! A device plugin's device during a ride (ADR 0005, #385): its radio, the
//! plugin running for it, and what passes between them.
//!
//! - **The radio** ([`DeviceRadio`]) is the device's state machine run
//!   against Bluetooth: the macOS driver, a fake in tests. It hands over
//!   the plugin's events and takes the plugin's writes.
//! - **The plugin** runs on its own thread ([`DeviceRun`]); its answers are
//!   carried out here: writes go to the radio, inputs to the ride (only
//!   with `ride:input`), the state to the device's card.
//! - **Stopped is final for the ride.** A plugin that stopped (its budget, a
//!   trap, malformed answers) lets go of the device at once: the radio is
//!   dropped, and the card says why.

use std::sync::mpsc::{channel, Receiver, TryRecvError};

use super::ble::device_machine::Status;
use crate::models::training::{DeviceProblem, PluginDeviceLive, PluginDeviceStatus};
use crate::plugins::device::{DeviceEvent, DeviceOutput, DeviceRun, DeviceState, Input, Write};

/// The radio side of a plugin's device.
pub trait DeviceRadio: Send {
    /// The plugin's events since the last call, in order.
    fn poll(&mut self) -> Vec<DeviceEvent>;
    /// A write the plugin asked for (refused back as an event when it
    /// cannot go).
    fn write(&mut self, write: Write);
    fn status(&self) -> Status;
    /// The battery, read by the host.
    fn battery(&self) -> Option<u8>;
}

/// One device of a device plugin, for the length of a session.
pub struct PluginDevice {
    pub plugin_id: String,
    plugin_name: String,
    pub address: String,
    /// The plugin's manifest when the device joined: a plugin no longer
    /// allowed with it (off, updated, uninstalled) has its device let go.
    pub manifest: String,
    radio: Option<Box<dyn DeviceRadio>>,
    run: Option<DeviceRun>,
    outputs: Receiver<DeviceOutput>,
    /// The plugin's own word on the device.
    state: Option<DeviceState>,
    stopped: Option<String>,
    /// The plugin may send inputs to the ride (`ride:input`).
    can_input: bool,
    /// Its last input found no gears to shift.
    not_shifting: bool,
}

impl PluginDevice {
    /// The device at `address`, for the plugin `plugin_id` whose module is
    /// `wasm`, over `radio`.
    ///
    /// The caller's part (ADR 0005): the plugin is enabled and has passed
    /// `consent::check`; its stored manifest is re-checked with
    /// `validate_devices`; the radio's services come from its `BleService`
    /// permissions; `can_input` is whether it holds `ride:input`; and it is
    /// removed from the ride (`Order::RemoveDevices`) when it is turned off,
    /// updated or uninstalled.
    pub fn start(plugin: &crate::plugins::devices::DevicePlugin, address: &str, radio: Box<dyn DeviceRadio>) -> PluginDevice {
        let (tx, outputs) = channel();
        PluginDevice {
            plugin_id: plugin.id.clone(),
            plugin_name: plugin.name.clone(),
            address: address.to_string(),
            manifest: plugin.manifest.clone(),
            radio: Some(radio),
            run: Some(DeviceRun::start(&plugin.wasm, tx)),
            outputs,
            state: None,
            stopped: None,
            can_input: plugin.can_input,
            not_shifting: false,
        }
    }

    /// One tick: the radio's events to the plugin, the plugin's answers
    /// carried out. Returns the inputs it sent the ride.
    pub fn poll(&mut self) -> Vec<Input> {
        let (Some(radio), Some(run)) = (self.radio.as_mut(), self.run.as_ref()) else { return Vec::new() };
        for event in radio.poll() {
            run.send(event);
        }
        let mut inputs = Vec::new();
        loop {
            match self.outputs.try_recv() {
                Ok(DeviceOutput::Answer { answer, .. }) => {
                    for write in answer.writes {
                        radio.write(write);
                    }
                    if self.can_input {
                        inputs.extend(answer.inputs);
                    }
                    if answer.state.is_some() {
                        self.state = answer.state;
                    }
                }
                Ok(DeviceOutput::Stopped(why)) => return self.stop_with(why),
                Err(TryRecvError::Empty) => return inputs,
                // The plugin's thread is gone without a word: stopped too.
                Err(TryRecvError::Disconnected) => return self.stop_with("stopped responding".into()),
            }
        }
    }

    /// The plugin stopped: the device is let go at once.
    fn stop_with(&mut self, why: String) -> Vec<Input> {
        eprintln!("device plugin {} stopped: {why}", self.plugin_id);
        self.stopped = Some(why);
        self.radio = None;
        self.run = None;
        Vec::new()
    }

    /// Whether its last input found gears to shift.
    pub fn shifted(&mut self, shifted: bool) {
        self.not_shifting = !shifted;
    }

    /// What its card shows.
    pub fn live(&self) -> PluginDeviceLive {
        let (status, problem) = match (&self.stopped, self.radio.as_ref().map(|r| r.status())) {
            (Some(why), _) => (PluginDeviceStatus::Stopped, Some(problem_of(why))),
            (None, Some(Status::Waiting | Status::Searching)) => (PluginDeviceStatus::Searching, None),
            (None, Some(Status::Connecting)) => (PluginDeviceStatus::Connecting, None),
            (None, Some(Status::Ready)) => (PluginDeviceStatus::Ready, None),
            (None, Some(Status::Refused)) => (PluginDeviceStatus::Refused, None),
            (None, Some(Status::Failed(why))) => (PluginDeviceStatus::Failed, Some(problem_of(&why))),
            (None, None) => (PluginDeviceStatus::Stopped, None),
        };
        let plugin = self.state.as_ref();
        PluginDeviceLive {
            plugin_id: self.plugin_id.clone(),
            plugin_name: self.plugin_name.clone(),
            status,
            problem,
            label: plugin.and_then(|s| s.label.clone()),
            plugin_error: plugin.is_some_and(|s| s.status == crate::plugins::device::Status::Error),
            battery_pct: self.radio.as_ref().and_then(|r| r.battery()).or(plugin.and_then(|s| s.battery_pct)),
            not_shifting: self.not_shifting,
        }
    }
}

/// The code for a reason a device failed or stopped. The reasons are the
/// host's own constants; a plugin's words (after "malformed answers: ") stay
/// in the log, never on the card.
fn problem_of(why: &str) -> DeviceProblem {
    use crate::plugins::device::{MALFORMED, NOT_LOADED, STOPPED_RESPONDING};
    use super::ble::device_machine::{BLUETOOTH_UNAVAILABLE, LINK_GONE, SUBSCRIBE_FAILING};
    match why {
        STOPPED_RESPONDING => DeviceProblem::StoppedResponding,
        NOT_LOADED => DeviceProblem::NotLoaded,
        BLUETOOTH_UNAVAILABLE => DeviceProblem::BluetoothUnavailable,
        SUBSCRIBE_FAILING => DeviceProblem::SubscribeFailing,
        LINK_GONE => DeviceProblem::LinkGone,
        _ if why.starts_with(MALFORMED) => DeviceProblem::Malformed,
        _ => DeviceProblem::Other,
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::trainer::ble::device_machine::BLUETOOTH_UNAVAILABLE;
    use crate::plugins::device::Characteristic;
    use std::path::Path;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    pub const CH: &str = "0000fe01-0000-1000-8000-00805f9b34fb";

    /// What a fake radio holds: events to hand over, writes taken, its
    /// status and battery, and whether it was dropped (the device let go).
    pub struct Air {
        pub events: Vec<DeviceEvent>,
        pub writes: Vec<Write>,
        pub status: Status,
        pub battery: Option<u8>,
        pub dropped: bool,
        /// Letting go takes a while (a link disconnecting).
        pub slow_drop: bool,
        /// Asked for its events, it panics.
        pub broken: bool,
    }

    pub struct FakeRadio(pub Arc<Mutex<Air>>);

    impl FakeRadio {
        pub fn new() -> (FakeRadio, Arc<Mutex<Air>>) {
            let air = Arc::new(Mutex::new(Air { events: Vec::new(), writes: Vec::new(), status: Status::Searching, battery: None, dropped: false, slow_drop: false, broken: false }));
            (FakeRadio(air.clone()), air)
        }
    }

    impl DeviceRadio for FakeRadio {
        fn poll(&mut self) -> Vec<DeviceEvent> {
            assert!(!self.0.lock().unwrap().broken, "the radio broke");
            std::mem::take(&mut self.0.lock().unwrap().events)
        }
        fn write(&mut self, write: Write) {
            self.0.lock().unwrap().writes.push(write);
        }
        fn status(&self) -> Status {
            self.0.lock().unwrap().status.clone()
        }
        fn battery(&self) -> Option<u8> {
            self.0.lock().unwrap().battery
        }
    }

    impl Drop for FakeRadio {
        fn drop(&mut self) {
            if self.0.lock().unwrap().slow_drop {
                std::thread::sleep(Duration::from_millis(200));
            }
            self.0.lock().unwrap().dropped = true;
        }
    }

    /// The probe as a device plugin.
    pub fn plugin(id: &str, wasm: &Path, can_input: bool) -> crate::plugins::devices::DevicePlugin {
        crate::plugins::devices::DevicePlugin {
            id: id.into(),
            name: "Probe".into(),
            services: vec![],
            can_input,
            wasm: wasm.to_path_buf(),
            manifest: format!("{id} manifest"),
        }
    }

    pub fn probe() -> &'static Path {
        let wasm = concat!(env!("CARGO_MANIFEST_DIR"), "/../examples/plugins/device-probe/plugin.wasm");
        assert!(Path::new(wasm).exists(), "missing {wasm}; build examples/plugins/device-probe");
        Path::new(wasm)
    }

    pub fn connected() -> DeviceEvent {
        DeviceEvent::Connected {
            characteristics: vec![Characteristic { uuid: CH.into(), read: false, write: true, write_without_response: false, notify: true, indicate: false }],
        }
    }

    pub fn press(bytes: &[u8]) -> DeviceEvent {
        DeviceEvent::Notification { characteristic: CH.into(), bytes: bytes.to_vec() }
    }

    /// Polls until `done` or 30 s; the inputs seen meanwhile. (Long: a plugin's module loads slowly while many
    /// tests load theirs, under coverage above all.)
    fn poll_until(d: &mut PluginDevice, done: impl Fn(&PluginDevice, &[Input]) -> bool) -> Vec<Input> {
        let (at, mut inputs) = (Instant::now(), d.poll());
        while !done(d, &inputs) && at.elapsed() < Duration::from_secs(30) {
            std::thread::sleep(Duration::from_millis(5));
            inputs.extend(d.poll());
        }
        inputs
    }

    fn device(can_input: bool) -> (PluginDevice, Arc<Mutex<Air>>) {
        let (radio, air) = FakeRadio::new();
        air.lock().unwrap().events.push(connected());
        let mut d = PluginDevice::start(&plugin("com.p", probe(), can_input), "AA", Box::new(radio));
        poll_until(&mut d, |d, _| d.live().label.is_some());
        assert_eq!(d.live().label.as_deref(), Some("1 characteristics"));
        (d, air)
    }

    #[test]
    fn the_radio_s_events_reach_the_plugin_and_its_answers_are_carried_out() {
        let (mut d, air) = device(true);
        assert_eq!((d.plugin_id.as_str(), d.address.as_str(), d.manifest.as_str()), ("com.p", "AA", "com.p manifest"));
        // Its write goes to the radio.
        air.lock().unwrap().events.push(press(&[1, 7]));
        poll_until(&mut d, |_, _| !air.lock().unwrap().writes.is_empty());
        assert_eq!(air.lock().unwrap().writes, [Write { characteristic: CH.into(), bytes: vec![1, 7], with_response: true }]);
        // A press is an input to the ride.
        air.lock().unwrap().events.push(press(&[2, 1]));
        assert_eq!(poll_until(&mut d, |_, i| !i.is_empty()), [Input::Shift(1)]);
        // Its error state, and a battery it tells (the host's comes first).
        air.lock().unwrap().events.push(press(&[15]));
        poll_until(&mut d, |d, _| d.live().plugin_error);
        // An answer without a state keeps the one it had.
        air.lock().unwrap().events.push(press(&[1, 8]));
        poll_until(&mut d, |_, _| air.lock().unwrap().writes.len() == 2);
        assert!(d.live().plugin_error && d.live().label.as_deref() == Some("handshake refused"));
        air.lock().unwrap().events.push(press(&[11]));
        poll_until(&mut d, |d, _| d.live().battery_pct.is_some());
        assert_eq!(d.live().battery_pct, Some(100));
        air.lock().unwrap().battery = Some(42);
        assert_eq!(d.live().battery_pct, Some(42));
        d.shifted(false);
        assert!(d.live().not_shifting);
        d.shifted(true);
        assert!(!d.live().not_shifting);
    }

    #[test]
    fn without_ride_input_a_press_shifts_nothing() {
        // The same presses with and without the permission: the inputs
        // come back with it only.
        for can_input in [true, false] {
            let (mut d, air) = device(can_input);
            air.lock().unwrap().events.push(press(&[2, 1]));
            air.lock().unwrap().events.push(DeviceEvent::Tick);
            let inputs = poll_until(&mut d, |d, _| d.live().label.as_deref() == Some("heard 3"));
            assert_eq!(d.live().label.as_deref(), Some("heard 3"), "both heard");
            assert_eq!(inputs, if can_input { vec![Input::Shift(1)] } else { vec![] }, "can_input {can_input}");
        }
    }

    #[test]
    fn a_plugin_that_stops_lets_the_device_go() {
        let (mut d, air) = device(true);
        air.lock().unwrap().events.push(press(&[3]));
        poll_until(&mut d, |d, _| d.live().status == PluginDeviceStatus::Stopped);
        let live = d.live();
        assert_eq!((live.status, live.problem), (PluginDeviceStatus::Stopped, Some(DeviceProblem::StoppedResponding)));
        assert!(air.lock().unwrap().dropped, "the radio let go");
        assert!(d.poll().is_empty(), "nothing more");
        // One whose module does not load stops at once, said so.
        let (radio, air) = FakeRadio::new();
        let mut gone = PluginDevice::start(&plugin("com.q", Path::new("/nonexistent.wasm"), true), "BB", Box::new(radio));
        poll_until(&mut gone, |d, _| d.live().status == PluginDeviceStatus::Stopped);
        assert_eq!(gone.live().problem, Some(DeviceProblem::NotLoaded));
        assert!(air.lock().unwrap().dropped);
    }

    #[test]
    fn the_card_follows_the_radio() {
        let (d, air) = device(true);
        let status = |s: Status| {
            air.lock().unwrap().status = s;
            let live = d.live();
            (live.status, live.problem)
        };
        assert_eq!(status(Status::Waiting), (PluginDeviceStatus::Searching, None));
        assert_eq!(status(Status::Searching), (PluginDeviceStatus::Searching, None));
        assert_eq!(status(Status::Connecting), (PluginDeviceStatus::Connecting, None));
        assert_eq!(status(Status::Ready), (PluginDeviceStatus::Ready, None));
        assert_eq!(status(Status::Refused), (PluginDeviceStatus::Refused, None));
        assert_eq!(status(Status::Failed("radio".into())), (PluginDeviceStatus::Failed, Some(DeviceProblem::Other)));
        assert_eq!(
            status(Status::Failed(BLUETOOTH_UNAVAILABLE.into())),
            (PluginDeviceStatus::Failed, Some(DeviceProblem::BluetoothUnavailable))
        );
        assert_eq!(d.live().plugin_name, "Probe");
    }

    /// Each reason is a code; a plugin's words never reach the card.
    #[test]
    fn reasons_are_codes() {
        assert_eq!(problem_of("stopped responding"), DeviceProblem::StoppedResponding);
        assert_eq!(problem_of("the plugin could not be loaded"), DeviceProblem::NotLoaded);
        assert_eq!(problem_of(r#"malformed answers: not a status: "<b>pay me</b>""#), DeviceProblem::Malformed);
        assert_eq!(problem_of("Bluetooth is unavailable"), DeviceProblem::BluetoothUnavailable);
        assert_eq!(problem_of("subscribing to the device keeps failing"), DeviceProblem::SubscribeFailing);
        assert_eq!(problem_of("the link is gone"), DeviceProblem::LinkGone);
        assert_eq!(problem_of("anything else"), DeviceProblem::Other);
        assert_eq!(problem_of("stopped responding, said a plugin"), DeviceProblem::Other, "the whole reason, not a prefix");
    }

    /// The plugin's thread gone without a word is a stopped plugin too.
    #[test]
    fn a_plugin_gone_silent_is_stopped() {
        let (radio, air) = FakeRadio::new();
        let (tx, outputs) = channel();
        drop(tx);
        let mut d = PluginDevice {
            plugin_id: "com.r".into(),
            plugin_name: "R".into(),
            address: "CC".into(),
            manifest: String::new(),
            radio: Some(Box::new(radio)),
            run: Some(DeviceRun::start(probe(), channel().0)),
            outputs,
            state: None,
            stopped: None,
            can_input: true,
            not_shifting: false,
        };
        assert!(d.poll().is_empty());
        assert_eq!(d.live().problem, Some(DeviceProblem::StoppedResponding));
        assert!(air.lock().unwrap().dropped);
        // With neither, it is stopped, said by nobody.
        d.stopped = None;
        assert_eq!(d.live().status, PluginDeviceStatus::Stopped);
    }
}
