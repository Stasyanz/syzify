//! A device plugin's Bluetooth device as a state machine with no I/O of its
//! own (ADR 0005, #385), like the trainers' [`super::machine`]: the driver
//! feeds it what the radio said and carries out what it asks; the plugin
//! hears [`DeviceEvent`]s; every decision is tested without a radio.
//!
//! - **One device, picked by the user.** It is found by its address among
//!   the advertisements of the plugin's declared services, matched by the
//!   full 128-bit UUID (a 16-bit spelling of a vendor UUID is no match).
//! - **Never a fitness device.** One that offers Fitness Machine, Cycling
//!   Power, Heart Rate, Cycling Speed and Cadence or Running Speed and
//!   Cadence — in its advertisement, or among the services discovered once
//!   connected (a trainer may keep FTMS out of its advertisement) — is
//!   refused before the plugin hears of it, and let go. A trainer the
//!   session rides over ANT+ still offers FTMS over BLE.
//! - **The plugin sees the declared services only**: their characteristics'
//!   UUIDs and properties; no name, no address. The host subscribes to what
//!   notifies or indicates there, and writes only there.
//! - **The battery is the host's**: read from the Battery service when the
//!   device has one, and shown on its card; the plugin never sees it.
//! - **A characteristic is its service and its UUID**: the same UUID under
//!   another service is another characteristic, never the plugin's.
//! - **The radio switched off** loses the device, and switched on again
//!   finds it again.
//! - **btleplug's traps** as the trainers' machine keeps them: a lost device
//!   is found again by scanning; never a second connect while one is
//!   pending; a disconnect during a connect ends that connect. Each connect
//!   has a number, and what an older one reports is ignored.

use std::time::Duration;

use super::gatt;
use crate::models::plugin::{canonical_ble_uuid, validate_ble_service};
use crate::plugins::device::{Characteristic, DeviceEvent, Write};

/// Discovery is retried this many times on a connection before it is let go.
const DISCOVERY_TRIES: u32 = 3;
/// Subscriptions failing on this many connections in a row end the link.
const SUBSCRIBE_TRIES: u32 = 3;
/// The plugin's `tick`.
const TICK_EVERY: Duration = Duration::from_secs(1);

/// The Battery service and its level.
const BATTERY_SERVICE: u16 = 0x180F;
const BATTERY_LEVEL: u16 = 0x2A19;

/// The services that make a device a fitness device: never a plugin's.
const FITNESS: [u16; 5] = [gatt::FITNESS_MACHINE, gatt::CYCLING_POWER, gatt::HEART_RATE, 0x1816, 0x1814];
/// Their measurements and the trainer's control point: a second line, for a
/// device that hides one of them under a service of its own.
const FITNESS_CHARACTERISTICS: [u16; 6] = [0x2A37, 0x2A63, 0x2AD2, 0x2AD9, 0x2A5B, 0x2A53];

/// Numbers one connect.
pub type Conn = u64;

/// A UUID's canonical spelling (lowercase, dashed).
pub fn uuid_string(uuid: u128) -> String {
    let h = format!("{uuid:032x}");
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

/// A UUID from any spelling `canonical_ble_uuid` takes.
pub fn uuid_value(raw: &str) -> Option<u128> {
    u128::from_str_radix(&canonical_ble_uuid(raw)?.replace('-', ""), 16).ok()
}

/// Whether these services make a device a fitness device.
pub fn offers_fitness(services: &[u128]) -> bool {
    FITNESS.iter().any(|&s| services.contains(&gatt::full_uuid(s)))
}

/// Whether what a device turned out to have makes it a fitness device: a
/// fitness service among its services or its characteristics' services, or
/// a fitness characteristic anywhere.
pub fn has_fitness(services: &[u128], characteristics: &[Found]) -> bool {
    let all: Vec<u128> = services.iter().copied().chain(characteristics.iter().map(|c| c.service)).collect();
    offers_fitness(&all) || characteristics.iter().any(|c| FITNESS_CHARACTERISTICS.iter().any(|&f| c.uuid == gatt::full_uuid(f)))
}

/// An advertisement, its services in full.
/// Why a device's link failed, as it is said (the card turns them into codes).
pub const SUBSCRIBE_FAILING: &str = "subscribing to the device keeps failing";
pub const BLUETOOTH_UNAVAILABLE: &str = "Bluetooth is unavailable";
pub const LINK_GONE: &str = "the link is gone";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceAdvert {
    pub address: String,
    pub name: Option<String>,
    pub services: Vec<u128>,
}

/// A characteristic found on discovery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub service: u128,
    pub uuid: u128,
    pub read: bool,
    pub write: bool,
    pub write_without_response: bool,
    pub notify: bool,
    pub indicate: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RadioState {
    On,
    Off,
    Unknown,
}

/// What the radio said.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Input {
    Radio(RadioState),
    Advertised(DeviceAdvert),
    Connected { conn: Conn },
    ConnectFailed { conn: Conn },
    Disconnected { address: String },
    /// Every service of the device, and every characteristic found.
    Discovered { conn: Conn, services: Vec<u128>, characteristics: Vec<Found> },
    DiscoveryFailed { conn: Conn },
    SubscribeFailed { conn: Conn, service: u128, characteristic: u128 },
    Notified { conn: Conn, service: u128, characteristic: u128, value: Vec<u8> },
    /// A write carried out (with or without response), or failed.
    Written { conn: Conn, service: u128, characteristic: u128, ok: bool },
    Read { conn: Conn, service: u128, characteristic: u128, value: Vec<u8> },
    Tick,
    /// No adapter, or no way to hear it: the link cannot run.
    Unavailable,
}

/// What the driver should do, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    StartScan { services: Vec<u128> },
    StopScan,
    Connect { address: String, conn: Conn },
    Disconnect,
    Discover,
    Subscribe { service: u128, characteristic: u128 },
    Read { service: u128, characteristic: u128 },
    Write { service: u128, characteristic: u128, bytes: Vec<u8>, with_response: bool },
}

/// What the device's card says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Status {
    /// The radio is not on yet.
    Waiting,
    Searching,
    Connecting,
    Ready,
    /// A fitness device: not the plugin's, let go.
    Refused,
    Failed(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum State {
    Waiting,
    Scanning,
    Connecting { conn: Conn },
    Discovering { conn: Conn, tries: u32 },
    Ready { conn: Conn },
    Refused,
    Failed(String),
}

pub struct DeviceMachine {
    /// The device, by the address the user picked it at.
    address: String,
    /// The plugin's declared services, in full.
    services: Vec<u128>,
    state: State,
    next_conn: Conn,
    /// The characteristics of the declared services on this connection.
    offered: Vec<Found>,
    subscribe_failures: u32,
    battery: Option<u8>,
    last_tick: Duration,
    events: Vec<DeviceEvent>,
}

impl DeviceMachine {
    /// The device at `address`, for a plugin declaring `services` (full
    /// UUIDs). The reserved services are checked again here, as access is
    /// granted (ADR 0005): one is dropped, whatever let it through.
    pub fn new(address: String, mut services: Vec<u128>, at: Duration) -> DeviceMachine {
        services.retain(|&s| validate_ble_service(&uuid_string(s)).is_ok());
        DeviceMachine {
            address,
            services,
            state: State::Waiting,
            next_conn: 0,
            offered: Vec::new(),
            subscribe_failures: 0,
            battery: None,
            last_tick: at,
            events: Vec::new(),
        }
    }

    /// Events for the plugin since the last call.
    pub fn take_events(&mut self) -> Vec<DeviceEvent> {
        std::mem::take(&mut self.events)
    }

    pub fn status(&self) -> Status {
        match &self.state {
            State::Waiting => Status::Waiting,
            State::Scanning => Status::Searching,
            State::Connecting { .. } | State::Discovering { .. } => Status::Connecting,
            State::Ready { .. } => Status::Ready,
            State::Refused => Status::Refused,
            State::Failed(why) => Status::Failed(why.clone()),
        }
    }

    /// The battery, read by the host.
    pub fn battery(&self) -> Option<u8> {
        self.battery
    }

    /// Whether a connection is up or under way: worth a disconnect when the
    /// link ends (a connect not yet done may still complete later).
    pub fn needs_disconnect(&self) -> bool {
        matches!(self.state, State::Connecting { .. } | State::Discovering { .. } | State::Ready { .. })
    }

    fn conn(&self) -> Option<Conn> {
        match self.state {
            State::Connecting { conn } | State::Discovering { conn, .. } | State::Ready { conn } => Some(conn),
            _ => None,
        }
    }

    fn scan(&self) -> Action {
        Action::StartScan { services: self.services.clone() }
    }

    fn ended(&self) -> bool {
        matches!(self.state, State::Refused | State::Failed(_))
    }

    pub fn handle(&mut self, at: Duration, input: Input) -> Vec<Action> {
        if self.ended() {
            return Vec::new();
        }
        let current = self.conn();
        let ours = |conn: Conn| current == Some(conn);
        let ready = matches!(self.state, State::Ready { .. });
        match input {
            // Switched off: lost, waiting for it to come back on. A connect
            // under way, or a connection, is let go (a pending connect must
            // not complete later on its own).
            Input::Radio(RadioState::Off) => {
                let up = self.needs_disconnect();
                self.lose();
                self.state = State::Waiting;
                if up { vec![Action::Disconnect] } else { Vec::new() }
            }
            Input::Radio(RadioState::On) if self.state == State::Waiting => {
                self.state = State::Scanning;
                vec![self.scan()]
            }
            Input::Radio(_) => Vec::new(),
            Input::Advertised(ad) => self.advertised(ad),
            Input::Connected { conn } if self.state == (State::Connecting { conn }) => {
                self.state = State::Discovering { conn, tries: 1 };
                vec![Action::Discover]
            }
            Input::ConnectFailed { conn } if self.state == (State::Connecting { conn }) => {
                self.state = State::Scanning;
                vec![self.scan()]
            }
            Input::Connected { .. } | Input::ConnectFailed { .. } => Vec::new(),
            Input::Disconnected { address } => self.disconnected(&address),
            Input::Discovered { conn, services, characteristics } if ours(conn) => self.discovered(&services, characteristics),
            Input::DiscoveryFailed { conn } if ours(conn) => match self.state {
                State::Discovering { tries, .. } if tries < DISCOVERY_TRIES => {
                    self.state = State::Discovering { conn, tries: tries + 1 };
                    vec![Action::Discover]
                }
                _ => self.drop_connection(),
            },
            Input::SubscribeFailed { conn, .. } if ready && ours(conn) => {
                self.subscribe_failures += 1;
                if self.subscribe_failures >= SUBSCRIBE_TRIES {
                    self.fail(SUBSCRIBE_FAILING);
                    vec![Action::Disconnect]
                } else {
                    self.drop_connection()
                }
            }
            Input::Notified { conn, service, characteristic, value } if ready && ours(conn) => {
                // Only what the plugin's services offer reaches it; one that
                // does shows the subscriptions hold.
                if self.offered.iter().any(|c| c.service == service && c.uuid == characteristic && (c.notify || c.indicate)) {
                    self.subscribe_failures = 0;
                    self.events.push(DeviceEvent::Notification { characteristic: uuid_string(characteristic), bytes: value });
                }
                Vec::new()
            }
            Input::Written { conn, service, characteristic, ok } if ready && ours(conn) => {
                if self.services.contains(&service) {
                    self.events.push(DeviceEvent::Written { characteristic: uuid_string(characteristic), ok });
                }
                Vec::new()
            }
            Input::Read { conn, service, characteristic, value } if ready && ours(conn) => {
                if (service, characteristic) == (gatt::full_uuid(BATTERY_SERVICE), gatt::full_uuid(BATTERY_LEVEL)) {
                    self.battery = value.first().map(|&b| b.min(100));
                }
                Vec::new()
            }
            Input::Discovered { .. }
            | Input::DiscoveryFailed { .. }
            | Input::SubscribeFailed { .. }
            | Input::Notified { .. }
            | Input::Written { .. }
            | Input::Read { .. } => Vec::new(),
            Input::Unavailable => {
                self.fail(BLUETOOTH_UNAVAILABLE);
                Vec::new()
            }
            Input::Tick => {
                if ready && at.saturating_sub(self.last_tick) >= TICK_EVERY {
                    self.last_tick = at;
                    self.events.push(DeviceEvent::Tick);
                }
                Vec::new()
            }
        }
    }

    /// A write the plugin asked for (checked by the runtime already): only
    /// to a characteristic of its services that takes a write, while ready.
    /// Otherwise refused back to the plugin, as `written` with `ok: false`.
    pub fn write(&mut self, write: Write) -> Vec<Action> {
        let target = uuid_value(&write.characteristic);
        let writable = |c: &Found| Some(c.uuid) == target && if write.with_response { c.write } else { c.write_without_response || c.write };
        let found = self.offered.iter().find(|c| writable(c)).map(|c| (c.service, c.uuid));
        match found.filter(|_| matches!(self.state, State::Ready { .. })) {
            Some((service, characteristic)) => {
                vec![Action::Write { service, characteristic, bytes: write.bytes, with_response: write.with_response }]
            }
            None => {
                self.events.push(DeviceEvent::Refused { characteristic: write.characteristic, ok: false });
                Vec::new()
            }
        }
    }

    fn fail(&mut self, why: &str) {
        eprintln!("device link failed: {why}");
        self.lose();
        self.state = State::Failed(why.to_string());
    }

    fn advertised(&mut self, ad: DeviceAdvert) -> Vec<Action> {
        if self.state != State::Scanning || ad.address != self.address {
            return Vec::new();
        }
        // A fitness device is never connected for a plugin.
        if offers_fitness(&ad.services) {
            self.state = State::Refused;
            return vec![Action::StopScan];
        }
        self.next_conn += 1;
        let conn = self.next_conn;
        self.state = State::Connecting { conn };
        vec![Action::StopScan, Action::Connect { address: ad.address, conn }]
    }

    /// The connection is gone: the plugin hears it once, and it is found
    /// again by scanning.
    fn lose(&mut self) {
        if matches!(self.state, State::Ready { .. }) {
            self.events.push(DeviceEvent::Disconnected);
        }
        self.offered.clear();
        self.state = State::Scanning;
    }

    fn disconnected(&mut self, address: &str) -> Vec<Action> {
        if address != self.address || !matches!(self.state, State::Connecting { .. } | State::Discovering { .. } | State::Ready { .. }) {
            return Vec::new();
        }
        // A disconnect during a connect ends that connect (trap 3).
        self.lose();
        vec![self.scan()]
    }

    fn drop_connection(&mut self) -> Vec<Action> {
        self.lose();
        vec![Action::Disconnect, self.scan()]
    }

    fn discovered(&mut self, services: &[u128], characteristics: Vec<Found>) -> Vec<Action> {
        let State::Discovering { conn, .. } = self.state else { return Vec::new() };
        // A trainer may keep FTMS out of its advertisement: checked again on
        // everything the device turned out to have, before the plugin hears.
        if has_fitness(services, &characteristics) {
            self.state = State::Refused;
            return vec![Action::Disconnect];
        }
        let battery = characteristics.iter().any(|c| c.service == gatt::full_uuid(BATTERY_SERVICE) && c.uuid == gatt::full_uuid(BATTERY_LEVEL));
        self.offered = characteristics.into_iter().filter(|c| self.services.contains(&c.service)).collect();
        self.state = State::Ready { conn };
        let mut actions: Vec<Action> = self
            .offered
            .iter()
            .filter(|c| c.notify || c.indicate)
            .map(|c| Action::Subscribe { service: c.service, characteristic: c.uuid })
            .collect();
        if battery {
            actions.push(Action::Read { service: gatt::full_uuid(BATTERY_SERVICE), characteristic: gatt::full_uuid(BATTERY_LEVEL) });
        }
        let characteristics = self
            .offered
            .iter()
            .map(|c| Characteristic {
                uuid: uuid_string(c.uuid),
                read: c.read,
                write: c.write,
                write_without_response: c.write_without_response,
                notify: c.notify,
                indicate: c.indicate,
            })
            .collect();
        self.events.push(DeviceEvent::Connected { characteristics });
        actions
    }
}

/// A device a plugin could take, as the pairing screen lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginDevice {
    pub plugin_id: String,
    pub address: String,
    pub name: Option<String>,
}

/// What a scan found for the device plugins: each advertising device that
/// offers one of a plugin's services (in full) and no fitness service,
/// once per plugin, with its latest name; devices in `taken` (the session's
/// own) are left out.
#[derive(Debug, Default)]
pub struct PluginFinder {
    plugins: Vec<(String, Vec<u128>)>,
    found: Vec<PluginDevice>,
    fitness: Vec<String>,
}

impl PluginFinder {
    pub fn new(plugins: Vec<(String, Vec<u128>)>) -> PluginFinder {
        PluginFinder { plugins, found: Vec::new(), fitness: Vec::new() }
    }

    /// The services to scan for: every plugin's.
    pub fn services(&self) -> Vec<u128> {
        let mut s: Vec<u128> = self.plugins.iter().flat_map(|(_, s)| s.iter().copied()).collect();
        s.sort_unstable();
        s.dedup();
        s
    }

    pub fn saw(&mut self, ad: &DeviceAdvert) {
        // A device seen once offering fitness is one for good, whatever a
        // later advertisement leaves out.
        if offers_fitness(&ad.services) && !self.fitness.contains(&ad.address) {
            self.fitness.push(ad.address.clone());
        }
        for (plugin_id, services) in &self.plugins {
            if !services.iter().any(|s| ad.services.contains(s)) {
                continue;
            }
            match self.found.iter_mut().find(|f| f.plugin_id == *plugin_id && f.address == ad.address) {
                Some(known) => {
                    if ad.name.is_some() {
                        known.name = ad.name.clone();
                    }
                }
                None => self.found.push(PluginDevice { plugin_id: plugin_id.clone(), address: ad.address.clone(), name: ad.name.clone() }),
            }
        }
    }

    /// The devices found, by plugin then name; never a fitness device, nor
    /// one in `taken`.
    pub fn into_found(self, taken: &[String]) -> Vec<PluginDevice> {
        let mut found: Vec<PluginDevice> =
            self.found.into_iter().filter(|f| !self.fitness.contains(&f.address) && !taken.contains(&f.address)).collect();
        found.sort_by(|a, b| (&a.plugin_id, a.name.is_none(), &a.name, &a.address).cmp(&(&b.plugin_id, b.name.is_none(), &b.name, &b.address)));
        found
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A made-up remote's service and its characteristics (no vendor's).
    const SERVICE: u128 = 0x0000_fe00_0000_1000_8000_0080_5f9b_34fb;
    const BUTTONS: u128 = 0x1234_5678_0001_4000_8000_00aa_bbcc_dd01;
    const COMMAND: u128 = 0x1234_5678_0002_4000_8000_00aa_bbcc_dd01;
    const OTHER: u128 = 0x1234_5678_0003_4000_8000_00aa_bbcc_dd01;
    const VENDOR_SERVICE: u128 = 0x1234_5678_0000_4000_8000_00aa_bbcc_dd01;
    /// The same 16 bits as SERVICE, another full UUID.
    const LOOKALIKE: u128 = SERVICE ^ 1;

    fn s(secs: f32) -> Duration {
        Duration::from_secs_f32(secs)
    }

    fn ad(address: &str, services: &[u128]) -> DeviceAdvert {
        DeviceAdvert { address: address.into(), name: Some("Remote".into()), services: services.to_vec() }
    }

    fn ch(service: u128, uuid: u128, write: bool, wwr: bool, notify: bool) -> Found {
        Found { service, uuid, read: false, write, write_without_response: wwr, notify, indicate: false }
    }

    fn chars() -> Vec<Found> {
        vec![
            ch(SERVICE, BUTTONS, false, false, true),
            ch(SERVICE, COMMAND, true, true, false),
            Found { indicate: true, ..ch(SERVICE, OTHER, false, false, false) },
            ch(VENDOR_SERVICE, OTHER + 1, true, false, true),
            // The same UUIDs under services that are not the plugin's.
            ch(LOOKALIKE, OTHER + 2, true, true, true),
            ch(VENDOR_SERVICE, BUTTONS, true, true, true),
            ch(gatt::full_uuid(BATTERY_SERVICE), gatt::full_uuid(BATTERY_LEVEL), false, false, true),
        ]
    }

    fn all_services() -> Vec<u128> {
        vec![SERVICE, VENDOR_SERVICE, LOOKALIKE, gatt::full_uuid(BATTERY_SERVICE), gatt::full_uuid(0x1800)]
    }

    fn machine() -> DeviceMachine {
        DeviceMachine::new("A".into(), vec![SERVICE], s(0.0))
    }

    fn scan() -> Action {
        Action::StartScan { services: vec![SERVICE] }
    }

    /// Radio on, the advertisement, connected: discovering, conn 1.
    fn connecting() -> DeviceMachine {
        let mut m = machine();
        assert_eq!(m.handle(s(0.0), Input::Radio(RadioState::On)), [scan()]);
        assert_eq!(m.handle(s(0.1), Input::Advertised(ad("A", &[SERVICE]))), [Action::StopScan, Action::Connect { address: "A".into(), conn: 1 }]);
        assert!(m.needs_disconnect(), "a connect under way may still complete");
        assert_eq!(m.handle(s(0.2), Input::Connected { conn: 1 }), [Action::Discover]);
        m
    }

    fn ready() -> DeviceMachine {
        let mut m = connecting();
        m.handle(s(0.3), Input::Discovered { conn: 1, services: all_services(), characteristics: chars() });
        m.take_events();
        m
    }

    fn reconnect(m: &mut DeviceMachine, conn: Conn) {
        m.handle(s(1.1), Input::Advertised(ad("A", &[SERVICE])));
        m.handle(s(1.2), Input::Connected { conn });
        m.handle(s(1.3), Input::Discovered { conn, services: vec![SERVICE], characteristics: chars() });
        m.take_events();
    }

    #[test]
    fn uuids_have_one_spelling_and_fitness_is_known() {
        assert_eq!(uuid_string(gatt::full_uuid(0x180d)), "0000180d-0000-1000-8000-00805f9b34fb");
        assert_eq!(uuid_value("0x180D"), Some(gatt::full_uuid(0x180d)));
        assert_eq!(uuid_value(&uuid_string(BUTTONS)), Some(BUTTONS));
        assert_eq!(uuid_value("nope"), None);
        // The fitness services, written out apart from the constant.
        for f in [0x1826u16, 0x1818, 0x180d, 0x1816, 0x1814] {
            assert!(offers_fitness(&[SERVICE, gatt::full_uuid(f)]), "{f:#x}");
        }
        assert_eq!(FITNESS.len(), 5);
        for c in [0x2a37u16, 0x2a63, 0x2ad2, 0x2ad9, 0x2a5b, 0x2a53] {
            assert!(has_fitness(&[SERVICE], &[ch(VENDOR_SERVICE, gatt::full_uuid(c), false, false, true)]), "{c:#x}");
        }
        assert_eq!(FITNESS_CHARACTERISTICS.len(), 6);
        assert!(!offers_fitness(&[SERVICE, gatt::full_uuid(BATTERY_SERVICE), gatt::full_uuid(0x180a)]));
        assert!(!has_fitness(&all_services(), &chars()));
    }

    #[test]
    fn the_plugin_hears_its_services_and_nothing_that_tells_the_device() {
        let mut m = connecting();
        assert_eq!(m.status(), Status::Connecting);
        let actions = m.handle(s(0.3), Input::Discovered { conn: 1, services: all_services(), characteristics: chars() });
        assert_eq!(
            actions,
            [
                Action::Subscribe { service: SERVICE, characteristic: BUTTONS },
                Action::Subscribe { service: SERVICE, characteristic: OTHER },
                Action::Read { service: gatt::full_uuid(BATTERY_SERVICE), characteristic: gatt::full_uuid(BATTERY_LEVEL) },
            ],
            "the declared service's notifying and indicating ones — not its lookalike's, nor the same UUID elsewhere — and the host's battery"
        );
        assert_eq!(m.status(), Status::Ready);
        let events = m.take_events();
        let DeviceEvent::Connected { characteristics } = &events[0] else { panic!("{events:?}") };
        let uuids: Vec<&str> = characteristics.iter().map(|c| c.uuid.as_str()).collect();
        assert_eq!(uuids, [uuid_string(BUTTONS), uuid_string(COMMAND), uuid_string(OTHER)], "the declared service only, in full");
        assert!(characteristics[1].write && characteristics[1].write_without_response && !characteristics[1].notify);
        assert!(characteristics[2].indicate);

        // The battery is the host's, from the Battery service only.
        let battery = |service| Input::Read { conn: 1, service, characteristic: gatt::full_uuid(BATTERY_LEVEL), value: vec![150] };
        m.handle(s(1.0), battery(VENDOR_SERVICE));
        assert_eq!(m.battery(), None);
        m.handle(s(1.0), battery(gatt::full_uuid(BATTERY_SERVICE)));
        assert_eq!(m.battery(), Some(100));
        assert!(m.take_events().is_empty());
        // A device with no battery service gets no read.
        let mut plain = connecting();
        let actions = plain.handle(s(0.3), Input::Discovered { conn: 1, services: vec![SERVICE], characteristics: chars()[..3].to_vec() });
        assert!(!actions.iter().any(|a| matches!(a, Action::Read { .. })));
    }

    #[test]
    fn a_fitness_device_is_refused_before_the_plugin_hears_of_it() {
        // In its advertisement.
        let mut m = machine();
        m.handle(s(0.0), Input::Radio(RadioState::On));
        assert_eq!(m.handle(s(0.1), Input::Advertised(ad("A", &[SERVICE, gatt::full_uuid(gatt::FITNESS_MACHINE)]))), [Action::StopScan]);
        assert_eq!(m.status(), Status::Refused);
        assert!(m.handle(s(0.2), Input::Advertised(ad("A", &[SERVICE]))).is_empty(), "refused for good");
        // Only discovery tells: by the services listed, by a characteristic's
        // service, or by a fitness characteristic under a service of its own.
        let ftms = gatt::full_uuid(gatt::FITNESS_MACHINE);
        let cases = [
            (vec![SERVICE, gatt::full_uuid(gatt::CYCLING_POWER)], chars()),
            // Fitness Machine Feature (2ACC) is no fitness characteristic:
            // only its service tells.
            (vec![SERVICE], vec![ch(SERVICE, BUTTONS, false, false, true), ch(ftms, gatt::full_uuid(0x2acc), false, false, false)]),
            (vec![SERVICE], vec![ch(SERVICE, BUTTONS, false, false, true), ch(VENDOR_SERVICE, gatt::full_uuid(0x2ad2), false, false, true)]),
        ];
        for (i, (services, characteristics)) in cases.into_iter().enumerate() {
            let mut m = connecting();
            assert_eq!(m.handle(s(0.3), Input::Discovered { conn: 1, services, characteristics }), [Action::Disconnect], "case {i}");
            assert_eq!(m.status(), Status::Refused);
            assert!(m.take_events().is_empty(), "never connected for the plugin");
            assert!(!m.needs_disconnect());
            assert!(m.write(Write { characteristic: uuid_string(COMMAND), bytes: vec![1], with_response: true }).is_empty());
        }
    }

    #[test]
    fn notifications_and_writes_stay_within_the_declared_services() {
        let mut m = ready();
        let note = |service, characteristic, value: u8| Input::Notified { conn: 1, service, characteristic, value: vec![value] };
        m.handle(s(1.0), note(SERVICE, BUTTONS, 1));
        m.handle(s(1.0), note(VENDOR_SERVICE, BUTTONS, 2));
        m.handle(s(1.0), note(LOOKALIKE, OTHER + 2, 3));
        m.handle(s(1.0), note(SERVICE, COMMAND, 4));
        m.handle(s(1.0), Input::Notified { conn: 2, service: SERVICE, characteristic: BUTTONS, value: vec![5] });
        assert_eq!(m.take_events(), [DeviceEvent::Notification { characteristic: uuid_string(BUTTONS), bytes: vec![1] }]);

        let w = |c: u128, with_response: bool| Write { characteristic: uuid_string(c), bytes: vec![9], with_response };
        let out = |c: u128, with_response: bool| Action::Write { service: SERVICE, characteristic: c, bytes: vec![9], with_response };
        assert_eq!(m.write(w(COMMAND, true)), [out(COMMAND, true)]);
        assert_eq!(m.write(w(COMMAND, false)), [out(COMMAND, false)]);
        // Not writable here, under another service only, or nowhere: refused.
        assert!(m.write(w(BUTTONS, true)).is_empty());
        assert!(m.write(w(OTHER + 1, true)).is_empty());
        assert!(m.write(w(OTHER + 2, false)).is_empty());
        assert!(m.write(Write { characteristic: "garbage".into(), bytes: vec![1], with_response: false }).is_empty());
        let refused: Vec<String> = m
            .take_events()
            .into_iter()
            .map(|e| if let DeviceEvent::Refused { characteristic, ok: false } = e { characteristic } else { panic!("{e:?}") })
            .collect();
        assert_eq!(refused, [uuid_string(BUTTONS), uuid_string(OTHER + 1), uuid_string(OTHER + 2), "garbage".into()]);
        // A write carried out, or failed, is told — the plugin's services' only.
        m.handle(s(1.1), Input::Written { conn: 1, service: SERVICE, characteristic: COMMAND, ok: false });
        m.handle(s(1.1), Input::Written { conn: 1, service: VENDOR_SERVICE, characteristic: COMMAND, ok: true });
        m.handle(s(1.1), Input::Written { conn: 9, service: SERVICE, characteristic: COMMAND, ok: true });
        assert_eq!(m.take_events(), [DeviceEvent::Written { characteristic: uuid_string(COMMAND), ok: false }]);
    }

    #[test]
    fn a_write_with_response_needs_a_characteristic_that_answers() {
        let mut m = connecting();
        let characteristics = vec![ch(SERVICE, COMMAND, false, true, false), ch(SERVICE, OTHER, true, false, false)];
        m.handle(s(0.3), Input::Discovered { conn: 1, services: vec![SERVICE], characteristics });
        m.take_events();
        let w = |c: u128, with_response| Write { characteristic: uuid_string(c), bytes: vec![1], with_response };
        assert!(m.write(w(COMMAND, true)).is_empty(), "no answer to wait for there");
        assert_eq!(m.write(w(COMMAND, false)).len(), 1);
        // One that answers takes a write without response too.
        assert_eq!(m.write(w(OTHER, false)).len(), 1);
        assert_eq!(m.write(w(OTHER, true)).len(), 1);
    }

    #[test]
    fn the_plugin_ticks_once_a_second_while_ready() {
        let mut m = connecting();
        m.handle(s(2.0), Input::Tick);
        assert!(m.take_events().is_empty(), "not before it is ready");
        let mut m = ready();
        m.handle(s(0.5), Input::Tick);
        m.handle(s(0.9), Input::Tick);
        m.handle(s(1.0), Input::Tick);
        m.handle(s(1.5), Input::Tick);
        m.handle(s(2.1), Input::Tick);
        assert_eq!(m.take_events(), [DeviceEvent::Tick, DeviceEvent::Tick]);
    }

    #[test]
    fn a_lost_device_is_found_again_by_scanning() {
        let mut m = ready();
        assert!(m.handle(s(2.0), Input::Disconnected { address: "B".into() }).is_empty(), "another device");
        assert_eq!(m.handle(s(2.0), Input::Disconnected { address: "A".into() }), [scan()]);
        assert_eq!(m.take_events(), [DeviceEvent::Disconnected]);
        assert_eq!(m.status(), Status::Searching);
        assert!(!m.needs_disconnect());
        // Not connected for the plugin: writes are refused.
        assert!(m.write(Write { characteristic: uuid_string(COMMAND), bytes: vec![1], with_response: true }).is_empty());
        m.take_events();
        // Back: a new connection, and the plugin hears connected again.
        assert_eq!(m.handle(s(3.0), Input::Advertised(ad("A", &[SERVICE]))), [Action::StopScan, Action::Connect { address: "A".into(), conn: 2 }]);
        assert!(m.handle(s(3.1), Input::Connected { conn: 1 }).is_empty(), "the old connection's word means nothing");
        m.handle(s(3.2), Input::Connected { conn: 2 });
        m.handle(s(3.3), Input::Discovered { conn: 1, services: all_services(), characteristics: chars() });
        assert!(m.take_events().is_empty(), "stale discovery");
        m.handle(s(3.4), Input::Discovered { conn: 2, services: all_services(), characteristics: chars() });
        assert!(matches!(m.take_events()[..], [DeviceEvent::Connected { .. }]));
        // A disconnect while connecting: that connect is over (trap 3).
        let mut c = connecting();
        assert_eq!(c.handle(s(1.0), Input::Disconnected { address: "A".into() }), [scan()]);
        assert!(c.take_events().is_empty(), "the plugin never heard it connected");
        // A connect that failed: scan again; a stale failure is nothing.
        let mut f = machine();
        f.handle(s(0.0), Input::Radio(RadioState::On));
        f.handle(s(0.1), Input::Advertised(ad("A", &[SERVICE])));
        assert!(f.handle(s(0.2), Input::ConnectFailed { conn: 7 }).is_empty());
        assert_eq!(f.handle(s(0.2), Input::ConnectFailed { conn: 1 }), [scan()]);
        assert!(f.handle(s(0.3), Input::Disconnected { address: "A".into() }).is_empty(), "searching: nobody's");
    }

    #[test]
    fn only_the_picked_device_is_connected_while_searching() {
        let mut m = machine();
        assert!(m.handle(s(0.0), Input::Advertised(ad("A", &[SERVICE]))).is_empty(), "radio not on yet");
        assert_eq!(m.status(), Status::Waiting);
        m.handle(s(0.0), Input::Radio(RadioState::Unknown));
        assert_eq!(m.status(), Status::Waiting);
        m.handle(s(0.0), Input::Radio(RadioState::On));
        assert!(m.handle(s(0.1), Input::Advertised(ad("B", &[SERVICE]))).is_empty());
        assert!(m.handle(s(0.1), Input::Radio(RadioState::On)).is_empty());
        m.handle(s(0.2), Input::Advertised(ad("A", &[SERVICE])));
        assert!(m.handle(s(0.3), Input::Advertised(ad("A", &[SERVICE]))).is_empty(), "connecting already: never a second connect");
    }

    #[test]
    fn discovery_and_subscriptions_are_tried_a_few_times() {
        let mut m = connecting();
        assert!(m.handle(s(0.3), Input::DiscoveryFailed { conn: 5 }).is_empty());
        assert_eq!(m.handle(s(0.3), Input::DiscoveryFailed { conn: 1 }), [Action::Discover]);
        assert_eq!(m.handle(s(0.4), Input::DiscoveryFailed { conn: 1 }), [Action::Discover]);
        assert_eq!(m.handle(s(0.5), Input::DiscoveryFailed { conn: 1 }), [Action::Disconnect, scan()]);

        let failed = |conn| Input::SubscribeFailed { conn, service: SERVICE, characteristic: BUTTONS };
        let mut m = ready();
        assert!(m.handle(s(1.0), failed(4)).is_empty());
        for attempt in 1..u64::from(SUBSCRIBE_TRIES) {
            assert_eq!(m.handle(s(1.0), failed(attempt)), [Action::Disconnect, scan()]);
            assert_eq!(m.take_events(), [DeviceEvent::Disconnected]);
            reconnect(&mut m, attempt + 1);
        }
        assert_eq!(m.handle(s(2.0), failed(u64::from(SUBSCRIBE_TRIES))), [Action::Disconnect]);
        assert_eq!(m.status(), Status::Failed("subscribing to the device keeps failing".into()));
        assert_eq!(m.take_events(), [DeviceEvent::Disconnected]);
        assert!(m.handle(s(3.0), Input::Radio(RadioState::On)).is_empty(), "failed for good");
        // Nothing is written once failed.
        assert!(m.write(Write { characteristic: uuid_string(COMMAND), bytes: vec![1], with_response: true }).is_empty());

        // In a row: a notification between failures starts the count again.
        let mut m = ready();
        m.handle(s(1.0), failed(1));
        reconnect(&mut m, 2);
        m.handle(s(1.0), failed(2));
        reconnect(&mut m, 3);
        m.handle(s(1.4), Input::Notified { conn: 3, service: SERVICE, characteristic: BUTTONS, value: vec![1] });
        assert_eq!(m.handle(s(1.5), failed(3)), [Action::Disconnect, scan()], "two in a row, then it worked: not three");
    }

    #[test]
    fn the_radio_switched_off_and_on_finds_the_device_again() {
        let mut m = ready();
        assert_eq!(m.handle(s(1.0), Input::Radio(RadioState::Off)), [Action::Disconnect]);
        assert_eq!(m.status(), Status::Waiting);
        assert_eq!(m.take_events(), [DeviceEvent::Disconnected]);
        assert!(m.write(Write { characteristic: uuid_string(COMMAND), bytes: vec![1], with_response: true }).is_empty());
        assert_eq!(m.handle(s(2.0), Input::Radio(RadioState::On)), [scan()]);
        reconnect(&mut m, 2);
        assert_eq!(m.status(), Status::Ready);
        let mut w = machine();
        assert!(w.handle(s(0.0), Input::Radio(RadioState::Off)).is_empty(), "nothing to let go");
        assert!(w.take_events().is_empty());
        assert_eq!(w.status(), Status::Waiting);
        // Off while connecting: that connect is let go too.
        let mut c = connecting();
        assert_eq!(c.handle(s(1.0), Input::Radio(RadioState::Off)), [Action::Disconnect]);
        assert!(c.take_events().is_empty(), "the plugin never heard it connected");
    }

    /// The reserved services are dropped as access is granted, whatever
    /// let them through: never a firmware update or a device's identity.
    #[test]
    fn reserved_services_are_never_the_plugin_s() {
        let dfu = gatt::full_uuid(0xfe59);
        let dis = gatt::full_uuid(0x180a);
        let oad = 0xf000ffc0_0451_4000_b000_000000000000_u128;
        let mut m = DeviceMachine::new("A".into(), vec![SERVICE, dfu, dis, oad], s(0.0));
        assert_eq!(m.handle(s(0.0), Input::Radio(RadioState::On)), [scan()], "it looks for its own only");
        m.handle(s(0.1), Input::Advertised(ad("A", &[SERVICE])));
        m.handle(s(0.2), Input::Connected { conn: 1 });
        let characteristics = vec![
            ch(SERVICE, BUTTONS, false, false, true),
            ch(dfu, OTHER, true, true, true),
            ch(dis, COMMAND, true, false, true),
            ch(oad, 0xf000ffc1_0451_4000_b000_000000000000, true, true, true),
        ];
        let actions = m.handle(s(0.3), Input::Discovered { conn: 1, services: vec![SERVICE, dfu, dis, oad], characteristics });
        assert_eq!(actions, [Action::Subscribe { service: SERVICE, characteristic: BUTTONS }]);
        let DeviceEvent::Connected { characteristics } = &m.take_events()[0] else { panic!() };
        assert_eq!(characteristics.len(), 1);
    }

    #[test]
    fn a_radio_that_cannot_run_is_said_so() {
        let mut m = machine();
        assert!(m.handle(s(0.0), Input::Unavailable).is_empty());
        assert_eq!(m.status(), Status::Failed("Bluetooth is unavailable".into()));
    }

    #[test]
    fn the_finder_lists_a_plugin_s_devices_never_a_fitness_one() {
        let other = 0x0000_fff0_0000_1000_8000_0080_5f9b_34fb_u128;
        let mut f = PluginFinder::new(vec![("com.b".into(), vec![SERVICE]), ("com.a".into(), vec![SERVICE, other])]);
        assert_eq!(f.services(), [SERVICE, other]);
        f.saw(&DeviceAdvert { address: "R1".into(), name: None, services: vec![SERVICE] });
        f.saw(&DeviceAdvert { address: "R1".into(), name: Some("Remote".into()), services: vec![SERVICE] });
        f.saw(&DeviceAdvert { address: "R1".into(), name: None, services: vec![SERVICE] });
        f.saw(&DeviceAdvert { address: "R2".into(), name: Some("Other".into()), services: vec![other] });
        // A trainer offering the plugin's service too, its FTMS seen once.
        f.saw(&DeviceAdvert { address: "T".into(), name: Some("Trainer".into()), services: vec![SERVICE, gatt::full_uuid(gatt::FITNESS_MACHINE)] });
        f.saw(&DeviceAdvert { address: "T".into(), name: Some("Trainer".into()), services: vec![SERVICE] });
        // Not one of the plugins' services in full.
        f.saw(&DeviceAdvert { address: "X".into(), name: Some("X".into()), services: vec![LOOKALIKE] });
        f.saw(&DeviceAdvert { address: "S".into(), name: Some("Session's".into()), services: vec![SERVICE] });
        let found = f.into_found(&["S".to_string()]);
        let seen: Vec<(&str, &str, Option<&str>)> = found.iter().map(|d| (d.plugin_id.as_str(), d.address.as_str(), d.name.as_deref())).collect();
        assert_eq!(seen, [("com.a", "R2", Some("Other")), ("com.a", "R1", Some("Remote")), ("com.b", "R1", Some("Remote"))]);
    }
}
