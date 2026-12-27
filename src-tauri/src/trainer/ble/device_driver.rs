//! Runs a device plugin's [`DeviceMachine`] against btleplug and serves it
//! as a [`DeviceRadio`] (where the trainers' driver runs: macOS, Linux).
//!
//! Thin, as the trainers' driver: radio events become [`Input`]s, the
//! machine's [`Action`]s are carried out, and nothing is decided here. It
//! shares the process's adapter and the one scan coordinator with every
//! other link, so its scans and its stops are its own.
//!
//! - **A characteristic is its service and its UUID.** btleplug finds one
//!   by both, so a write or a subscription goes to the declared service's.
//!   A notification carries only the UUID: its service is the one this link
//!   subscribed to with that UUID (it subscribes only within the declared
//!   services, the machine having asked).
//! - **Subscriptions and writes go in order, and every write ends.** Each
//!   connection has one queue: the machine's subscriptions and writes are
//!   handed to it as they come, in the loop, and it carries them out one
//!   after the other (a subscription before the write that follows, a
//!   handshake's steps, a message in parts), each bounded. A write with
//!   response may never complete (btleplug 0.11 drops ATT errors), so past
//!   the bound it is told as failed; the plugin always hears `written`.
//! - **What a connection spawned ends with it**: its queue, and the task
//!   forwarding its notifications — never one of an older connection,
//!   whose discovery may finish late.
//! - **A device replaced** in the ride: the old link's bounded disconnect
//!   may cut a new connect to the same address; the new link then finds
//!   the device again by scanning.
//! - **Discovery reports every service** the device has, for the fitness
//!   rule; the plugin is told only of its own.
//! - **btleplug's traps** as the trainers' driver keeps them: never a
//!   timeout around `connect()`, a fresh handle for every connect, a bounded
//!   disconnect. A disconnect from btleplug names the device, not the
//!   connection: a late one can still cut a new connect, as for trainers,
//!   and the machine then finds the device again by scanning.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Instant;

use btleplug::api::{Central, CentralEvent, CentralState, CharPropFlags, Peripheral as _, WriteType};
use btleplug::platform::{Adapter, Peripheral, PeripheralId};
use futures::StreamExt;
use tokio::sync::mpsc;
use uuid::Uuid;

use super::device_machine::{Action, Conn, DeviceAdvert, DeviceMachine, Found, Input, PluginDevice as FoundDevice, PluginFinder, RadioState, Status};
use super::driver::{adapter, advertiser, connected, failure, hold, quitting, release, scan_for, BOUNDED, HELD_EVERY, NEXT_LINK, TICK};
use crate::trainer::link::LinkFailure;
use crate::plugins::device::{DeviceEvent, Write};
use crate::trainer::plugin_device::DeviceRadio;

/// What the link shares with its owner: the machine's status and battery.
type Shown = Arc<StdMutex<(Status, Option<u8>)>>;

/// A device plugin's device over BLE. Dropping it ends the link, and lets
/// the device go.
pub struct DeviceLink {
    events: mpsc::UnboundedReceiver<DeviceEvent>,
    writes: mpsc::UnboundedSender<Write>,
    shown: Shown,
}

impl DeviceLink {
    /// Starts linking the device at `address` for a plugin declaring
    /// `services` (full UUIDs) on the app's async runtime.
    pub fn start(address: String, services: Vec<u128>, epoch: Instant) -> DeviceLink {
        let (events_tx, events) = mpsc::unbounded_channel();
        let (writes, writes_rx) = mpsc::unbounded_channel();
        let shown: Shown = Arc::new(StdMutex::new((Status::Waiting, None)));
        tauri::async_runtime::spawn(run(DeviceMachine::new(address.clone(), services, epoch.elapsed()), address, epoch, writes_rx, events_tx, shown.clone()));
        DeviceLink { events, writes, shown }
    }
}

impl DeviceRadio for DeviceLink {
    fn poll(&mut self) -> Vec<DeviceEvent> {
        std::iter::from_fn(|| self.events.try_recv().ok()).collect()
    }

    fn write(&mut self, write: Write) {
        let _ = self.writes.send(write);
    }

    fn status(&self) -> Status {
        self.shown.lock().map(|s| s.0.clone()).unwrap_or(Status::Failed(super::device_machine::LINK_GONE.into()))
    }

    fn battery(&self) -> Option<u8> {
        self.shown.lock().ok().and_then(|s| s.1)
    }
}

/// The radio a ride gives a device plugin's device: a link started now.
pub fn link(plugin: &crate::plugins::devices::DevicePlugin, address: &str) -> Box<dyn DeviceRadio> {
    Box::new(DeviceLink::start(address.to_string(), plugin.services.clone(), Instant::now()))
}

/// Scans for the device plugins' services for `window` and lists the
/// devices `finder` takes (never a fitness device). Shares the scan with
/// any running link.
pub async fn find_plugin_devices(window: std::time::Duration, mut finder: PluginFinder) -> Result<Vec<FoundDevice>, LinkFailure> {
    let central = adapter().await?;
    let mut events = central.events().await.map_err(failure)?;
    let link = NEXT_LINK.fetch_add(1, Ordering::Relaxed);
    let services = finder.services();
    scan_for(&central, |s| s.start(link, services)).await;
    let deadline = tokio::time::Instant::now() + window;
    while let Ok(Some(event)) = tokio::time::timeout_at(deadline, events.next()).await {
        if let Some(id) = advertiser(&event) {
            if let Some(ad) = advert(&central, id).await {
                finder.saw(&ad);
            }
        }
    }
    scan_for(&central, |s| s.stop(link)).await;
    Ok(finder.into_found(&[]))
}

fn radio_state(state: CentralState) -> RadioState {
    match state {
        CentralState::PoweredOn => RadioState::On,
        CentralState::PoweredOff => RadioState::Off,
        CentralState::Unknown => RadioState::Unknown,
    }
}

/// What a peripheral advertises, its services in full.
async fn advert(central: &Adapter, id: &PeripheralId) -> Option<DeviceAdvert> {
    let p = central.peripheral(id).await.ok()?;
    let props = p.properties().await.ok().flatten()?;
    Some(DeviceAdvert { address: id.to_string(), name: props.local_name, services: props.services.into_iter().map(|u| u.as_u128()).collect() })
}

async fn run(
    mut machine: DeviceMachine,
    address: String,
    epoch: Instant,
    mut writes: mpsc::UnboundedReceiver<Write>,
    events: mpsc::UnboundedSender<DeviceEvent>,
    shown: Shown,
) {
    let at = || epoch.elapsed();
    let show = |m: &mut DeviceMachine| {
        for e in m.take_events() {
            let _ = events.send(e);
        }
        if let Ok(mut s) = shown.lock() {
            *s = (m.status(), m.battery());
        }
    };
    // No adapter, or no way to hear it: the card says so, and the link ends.
    let central = adapter().await.ok();
    let central_events = match &central {
        Some(c) => c.events().await.ok(),
        None => None,
    };
    let (Some(central), Some(mut central_events)) = (central, central_events) else {
        machine.handle(at(), Input::Unavailable);
        show(&mut machine);
        return;
    };
    let (inputs_tx, mut inputs) = mpsc::unbounded_channel();
    let link = NEXT_LINK.fetch_add(1, Ordering::Relaxed);
    let mut radio = Radio {
        central,
        link,
        ids: HashMap::new(),
        peripheral: None,
        conn: 0,
        inputs: inputs_tx,
        subscribed: Arc::default(),
        queue: None,
        forwarder: Arc::default(),
        current: Arc::default(),
    };
    let state = radio.central.adapter_state().await.map(radio_state).unwrap_or(RadioState::Unknown);
    let first = machine.handle(at(), Input::Radio(state));
    radio.run(first).await;
    show(&mut machine);
    let mut tick = tokio::time::interval(TICK);
    let mut ask_held = tokio::time::interval(HELD_EVERY);
    ask_held.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let actions = tokio::select! {
            // The device the system still holds connected does not
            // advertise (see the trainers' driver, `held`).
            _ = ask_held.tick(), if !machine.needs_disconnect() => {
                let mut actions = Vec::new();
                for id in connected(&radio.central, Some(&address)).await {
                    if let Ok(Some(ad)) = tokio::time::timeout(BOUNDED, advert(&radio.central, &id)).await {
                        radio.ids.insert(ad.address.clone(), id);
                        actions.extend(machine.handle(at(), Input::Advertised(ad)));
                    }
                }
                actions
            },
            Some(event) = central_events.next() => match radio.input_from(event).await {
                Some(input) => machine.handle(at(), input),
                None => Vec::new(),
            },
            Some(input) = inputs.recv() => machine.handle(at(), input),
            write = writes.recv() => match write {
                Some(w) => machine.write(w),
                // The owner let go: so does the link.
                None => break,
            },
            _ = tick.tick() => machine.handle(at(), Input::Tick),
        };
        radio.run(actions).await;
        show(&mut machine);
    }
    let link = radio.link;
    scan_for(&radio.central, |s| s.stop(link)).await;
    if machine.needs_disconnect() {
        radio.disconnect().await;
    }
    radio.current.store(0, Ordering::SeqCst);
    radio.end_connection();
}

/// What a connection's queue carries out, in order.
enum Op {
    Subscribe { service: u128, characteristic: u128 },
    Write { service: u128, characteristic: u128, bytes: Vec<u8>, with_response: bool },
}

/// The slot of a connection's notification forwarder.
type Forwarder = Arc<StdMutex<Option<tokio::task::AbortHandle>>>;

struct Radio {
    central: Adapter,
    link: u64,
    ids: HashMap<String, PeripheralId>,
    peripheral: Option<Peripheral>,
    conn: Conn,
    inputs: mpsc::UnboundedSender<Input>,
    /// What this connection subscribed to, as (service, characteristic):
    /// a notification's service is found here.
    subscribed: Arc<StdMutex<Vec<(u128, u128)>>>,
    /// This connection's queue of subscriptions and writes, in order.
    queue: Option<mpsc::UnboundedSender<Op>>,
    /// The task forwarding this connection's notifications.
    forwarder: Forwarder,
    /// The current connection (0: none): a discovery finishing late installs
    /// no forwarder for an older one.
    current: Arc<AtomicU64>,
}

impl Radio {
    async fn input_from(&mut self, event: CentralEvent) -> Option<Input> {
        if let Some(id) = advertiser(&event) {
            let ad = advert(&self.central, id).await?;
            self.ids.insert(ad.address.clone(), id.clone());
            return Some(Input::Advertised(ad));
        }
        match event {
            CentralEvent::StateUpdate(state) => Some(Input::Radio(radio_state(state))),
            CentralEvent::DeviceDisconnected(id) => Some(Input::Disconnected { address: id.to_string() }),
            _ => None,
        }
    }

    async fn run(&mut self, actions: Vec<Action>) {
        let mut on_peripheral = Vec::new();
        for action in actions {
            match action {
                // Into the connection's queue here, in the order asked.
                // No connection to subscribe on: the machine finds the
                // device again anyway.
                Action::Subscribe { service, characteristic } => drop(self.enqueue(Op::Subscribe { service, characteristic })),
                Action::Write { service, characteristic, bytes, with_response } => {
                    if !self.enqueue(Op::Write { service, characteristic, bytes, with_response }) {
                        let _ = self.inputs.send(Input::Written { conn: self.conn, service, characteristic, ok: false });
                    }
                }
                Action::StartScan { services } => {
                    let link = self.link;
                    scan_for(&self.central, |s| s.start(link, services)).await;
                }
                Action::StopScan => {
                    let link = self.link;
                    scan_for(&self.central, |s| s.stop(link)).await;
                }
                Action::Connect { address, conn } => self.connect(address, conn).await,
                Action::Disconnect => self.disconnect().await,
                other => on_peripheral.push(other),
            }
        }
        let Some(p) = self.peripheral.clone().filter(|_| !on_peripheral.is_empty()) else { return };
        let (conn, inputs, subscribed) = (self.conn, self.inputs.clone(), self.subscribed.clone());
        let (forwarder, current) = (self.forwarder.clone(), self.current.clone());
        // In order: subscriptions before the writes that follow; a read or
        // a write never holds up what follows.
        tokio::spawn(async move {
            for action in on_peripheral {
                match action {
                    Action::Discover => discover(&p, conn, &inputs, &subscribed, &forwarder, &current).await,
                    Action::Read { service, characteristic } => {
                        if let Some(c) = find(&p, service, characteristic) {
                            let (p, inputs) = (p.clone(), inputs.clone());
                            tokio::spawn(async move {
                                if let Ok(Ok(value)) = tokio::time::timeout(BOUNDED, p.read(&c)).await {
                                    let _ = inputs.send(Input::Read { conn, service, characteristic, value });
                                }
                            });
                        }
                    }
                    Action::Subscribe { .. }
                    | Action::Write { .. }
                    | Action::StartScan { .. }
                    | Action::StopScan
                    | Action::Connect { .. }
                    | Action::Disconnect => {}
                }
            }
        });
    }

    /// Hand an op to the connection's queue; false with none (no connection,
    /// or it went).
    fn enqueue(&self, op: Op) -> bool {
        self.queue.as_ref().is_some_and(|q| q.send(op).is_ok())
    }

    /// What the last connection spawned ends: its queue, its forwarder, its
    /// subscriptions. The next connection gets a list of its own: an old
    /// queue's late failure removes from the old list only, never the same
    /// pair the new connection subscribed to.
    fn end_connection(&mut self) {
        self.queue = None;
        if let Some(f) = self.forwarder.lock().ok().and_then(|mut f| f.take()) {
            f.abort();
        }
        self.subscribed = Arc::default();
    }

    /// A fresh handle every time, and no timeout around the connect.
    async fn connect(&mut self, address: String, conn: Conn) {
        // The new connection is current before the old one's leftovers end:
        // a discovery of the old one finishing now installs nothing.
        self.current.store(conn, Ordering::SeqCst);
        self.end_connection();
        self.conn = conn;
        let peripheral = match self.ids.get(&address) {
            // The app is quitting: what it let go of is not taken again.
            _ if quitting() => None,
            Some(id) => self.central.peripheral(id).await.ok(),
            None => None,
        };
        match peripheral {
            Some(p) => {
                self.peripheral = Some(p.clone());
                hold(&p);
                self.queue = Some(queue(p.clone(), conn, self.inputs.clone(), self.subscribed.clone(), self.current.clone()));
                let inputs = self.inputs.clone();
                tokio::spawn(async move {
                    let input = match p.connect().await {
                        Ok(()) => Input::Connected { conn },
                        Err(_) => Input::ConnectFailed { conn },
                    };
                    let _ = inputs.send(input);
                });
            }
            None => drop(self.inputs.send(Input::ConnectFailed { conn })),
        }
    }

    /// Bounded: on a handle btleplug already forgot, disconnect never
    /// returns.
    async fn disconnect(&mut self) {
        // No connection is current from now: nothing of this one goes on.
        self.current.store(0, Ordering::SeqCst);
        self.end_connection();
        if let Some(p) = self.peripheral.take() {
            release(&p);
            let _ = tokio::time::timeout(BOUNDED, p.disconnect()).await;
        }
    }
}

/// A connection's queue: one subscription or write after the other, each
/// bounded, each told; it ends when the connection drops its sender. What it
/// still holds once its connection is no longer current is not carried out:
/// the same peripheral may be connected again by then, and the plugin starts
/// over on `connected`.
fn queue(
    p: Peripheral,
    conn: Conn,
    inputs: mpsc::UnboundedSender<Input>,
    subscribed: Arc<StdMutex<Vec<(u128, u128)>>>,
    current: Arc<AtomicU64>,
) -> mpsc::UnboundedSender<Op> {
    let (tx, mut rx) = mpsc::unbounded_channel::<Op>();
    tokio::spawn(async move {
        while let Some(op) = rx.recv().await {
            if current.load(Ordering::SeqCst) != conn {
                continue;
            }
            let told = match op {
                Op::Subscribe { service, characteristic } => {
                    // Known before it is asked for: a notification may come
                    // at once.
                    if let Ok(mut s) = subscribed.lock() {
                        s.push((service, characteristic));
                    }
                    let done = match find(&p, service, characteristic) {
                        Some(c) => matches!(tokio::time::timeout(BOUNDED, p.subscribe(&c)).await, Ok(Ok(()))),
                        None => false,
                    };
                    if done {
                        continue;
                    }
                    if let Ok(mut s) = subscribed.lock() {
                        s.retain(|&x| x != (service, characteristic));
                    }
                    Input::SubscribeFailed { conn, service, characteristic }
                }
                Op::Write { service, characteristic, bytes, with_response } => {
                    let kind = if with_response { WriteType::WithResponse } else { WriteType::WithoutResponse };
                    let ok = match find(&p, service, characteristic) {
                        Some(c) => matches!(tokio::time::timeout(BOUNDED, p.write(&c, &bytes, kind)).await, Ok(Ok(()))),
                        None => false,
                    };
                    Input::Written { conn, service, characteristic, ok }
                }
            };
            if inputs.send(told).is_err() {
                return;
            }
        }
    });
    tx
}

/// Discovers every service, then forwards this connection's notifications
/// (the forwarder kept, to end with the connection).
async fn discover(
    p: &Peripheral,
    conn: Conn,
    inputs: &mpsc::UnboundedSender<Input>,
    subscribed: &Arc<StdMutex<Vec<(u128, u128)>>>,
    forwarder: &Forwarder,
    current: &Arc<AtomicU64>,
) {
    if p.discover_services().await.is_err() {
        let _ = inputs.send(Input::DiscoveryFailed { conn });
        return;
    }
    let Ok(mut stream) = p.notifications().await else {
        let _ = inputs.send(Input::DiscoveryFailed { conn });
        return;
    };
    let (forward, subscribed) = (inputs.clone(), subscribed.clone());
    let task = tokio::spawn(async move {
        while let Some(n) = stream.next().await {
            let characteristic = n.uuid.as_u128();
            let service = subscribed.lock().ok().and_then(|s| s.iter().find(|(_, c)| *c == characteristic).map(|(s, _)| *s));
            if let Some(service) = service {
                if forward.send(Input::Notified { conn, service, characteristic, value: n.value }).is_err() {
                    return;
                }
            }
        }
    });
    // Only for the connection still current, checked under the slot's lock,
    // as its end takes it: an older one's forwarder never stays.
    match forwarder.lock() {
        Ok(mut slot) if current.load(Ordering::SeqCst) == conn => {
            if let Some(old) = slot.replace(task.abort_handle()) {
                old.abort();
            }
        }
        _ => {
            task.abort();
            return;
        }
    }
    let services = p.services();
    let characteristics = services
        .iter()
        .flat_map(|s| s.characteristics.iter())
        .map(|c| Found {
            service: c.service_uuid.as_u128(),
            uuid: c.uuid.as_u128(),
            read: c.properties.contains(CharPropFlags::READ),
            write: c.properties.contains(CharPropFlags::WRITE),
            write_without_response: c.properties.contains(CharPropFlags::WRITE_WITHOUT_RESPONSE),
            notify: c.properties.contains(CharPropFlags::NOTIFY),
            indicate: c.properties.contains(CharPropFlags::INDICATE),
        })
        .collect();
    let services = services.iter().map(|s| s.uuid.as_u128()).collect();
    let _ = inputs.send(Input::Discovered { conn, services, characteristics });
}

/// A characteristic by its service and its UUID.
fn find(p: &Peripheral, service: u128, characteristic: u128) -> Option<btleplug::api::Characteristic> {
    let (service, uuid) = (Uuid::from_u128(service), Uuid::from_u128(characteristic));
    p.characteristics().into_iter().find(|c| c.uuid == uuid && c.service_uuid == service)
}
