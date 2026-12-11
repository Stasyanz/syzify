//! Device plugins (ADR 0005, #385): a plugin that turns a Bluetooth
//! device's bytes into ride inputs, for the length of a ride.
//!
//! The host owns the radio (the next part); this module runs the plugin:
//! - **One instance for the ride.** It keeps its memory between events (a
//!   handshake lives there) within the 64 MiB cap, on a thread of its own,
//!   fed by a bounded queue: a slow plugin never blocks the radio, the
//!   session or another plugin.
//! - **A 250 ms budget per event**, Extism's epoch deadline. The deadline
//!   stops wasm, not a host function the plugin is inside, so inside
//!   `device_event` only `host_random` answers; every other host function
//!   fails the call at once.
//! - **Nothing runs outside the timer.** Extism instantiates the module on
//!   its first call, before the deadline's timer starts, so a module with a
//!   `start` section or a start-up export (`__wasm_call_ctors`,
//!   `_initialize`, `hs_init`) is not loaded: its start-up would run
//!   unbounded. [`FUEL`] is a second line.
//! - **The answer is checked before it is carried out**: its size before it
//!   is parsed, then each write, input and the state.
//! - **Gates**: at most 8 writes in flight and 20 a second; inputs one gear
//!   at a time, 150 ms apart, 3 a second.
//! - **Failures end it.** A call past its budget or its fuel, a trap (a
//!   panic, memory run out, a forbidden host function), or three malformed
//!   answers in a row: the instance is dropped and the device's owner told it
//!   stopped responding. Nothing of the ride depends on it.
//!
//! The contract with the radio (the next part):
//! - **`written` for every write carried out**, with or without response:
//!   the gate counts a write in flight until then.
//! - **A write the host does not carry out** (past a limit, to a
//!   characteristic not offered) is told to the plugin as `written` with
//!   `ok: false`, so a handshake waiting on it does not wait forever.
//! - **`stop` and `Drop` block** for up to [`STOP_WAIT`]. They are not for
//!   an async executor's thread; past the wait, the thread is let go, to
//!   end once its call's budget does.
//! - **A closed output channel** with no `Stopped` (the thread could not
//!   start) is a stopped plugin too.

// The radio drives this from the next part of #385; until then its tests do.
#![allow(dead_code)]

use std::collections::{HashSet, VecDeque};
use std::path::Path;
use std::sync::mpsc::Sender;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use extism::{CurrentPlugin, Error, Manifest as ExtismManifest, PluginBuilder, UserData, Val, Wasm};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::host::{with_host, HOST_FUNCTIONS};
use crate::models::plugin::canonical_ble_uuid;

/// One event's budget.
pub const CALL_BUDGET: Duration = Duration::from_millis(250);
/// Events waiting for the plugin.
pub const QUEUE_CAP: usize = 64;
/// An answer longer than this is not parsed.
pub const ANSWER_MAX_BYTES: usize = 16 * 1024;
pub const WRITES_PER_ANSWER: usize = 8;
pub const WRITE_MAX_BYTES: usize = 512;
pub const WRITES_PER_SECOND: usize = 20;
/// Writes sent and not answered (`written`) yet.
pub const WRITES_IN_FLIGHT: usize = 8;
pub const INPUTS_PER_ANSWER: usize = 4;
/// One press, one gear: inputs closer than this to the last are dropped…
pub const INPUT_GAP: Duration = Duration::from_millis(150);
/// …and no more than this many a second (a trainer follows a shift in 2–6 s).
pub const INPUTS_PER_SECOND: usize = 3;
pub const LABEL_MAX_CHARS: usize = 40;
/// Malformed answers in a row that end the plugin.
pub const MALFORMED_IN_A_ROW: u32 = 3;
/// The plugin's export.
pub const EXPORT: &str = "device_event";
/// The memory cap, in 64 KiB pages (64 MiB, as every plugin's).
const MAX_PAGES: u32 = 1024;
/// Instructions one call may run: a second line behind the 250 ms budget,
/// which stays the limit of an ordinary event. A tight loop runs out of it
/// in a second or a few; a bulk memory instruction costs one unit whatever
/// its size, so the fuel alone bounds nothing — the timer does, and a module
/// that would run code before the timer starts is not loaded at all.
pub const FUEL: u64 = 5_000_000_000;
/// How long `stop` waits for the thread before letting it go.
pub const STOP_WAIT: Duration = Duration::from_secs(1);
/// A refused write's characteristic, as told back, at most this long.
const REFUSED_MAX_CHARS: usize = 64;

/// A characteristic of a declared service, as the plugin sees it: no name,
/// no address, nothing that tells one device from another (ADR 0005 §3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Characteristic {
    pub uuid: String,
    pub read: bool,
    pub write: bool,
    pub write_without_response: bool,
    pub notify: bool,
    pub indicate: bool,
}

/// What the host tells the plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum DeviceEvent {
    Connected { characteristics: Vec<Characteristic> },
    Notification { characteristic: String, bytes: Vec<u8> },
    Written { characteristic: String, ok: bool },
    /// A write the host did not carry out, told as `written` with `ok:
    /// false`. Not the radio's: it frees nothing in flight.
    #[serde(rename = "written")]
    Refused { characteristic: String, ok: bool },
    Disconnected,
    /// Once a second, for the plugin's own timeouts.
    Tick,
}

/// A write the plugin asked for, checked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Write {
    /// Canonical 128-bit UUID.
    pub characteristic: String,
    pub bytes: Vec<u8>,
    pub with_response: bool,
}

/// A ride input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Input {
    /// One gear harder (1) or easier (−1).
    Shift(i8),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Connecting,
    Ready,
    Error,
}

/// What the device's card shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceState {
    pub status: Status,
    pub label: Option<String>,
    pub battery_pct: Option<u8>,
}

/// A checked answer, and what of it was dropped.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Answer {
    pub writes: Vec<Write>,
    pub inputs: Vec<Input>,
    pub state: Option<DeviceState>,
    /// Writes and inputs past a limit, or not the plugin's to make.
    pub dropped: u32,
    /// The characteristics of the writes not carried out, as asked (cut).
    pub refused: Vec<String>,
}

#[derive(Deserialize)]
struct RawAnswer {
    #[serde(default)]
    writes: Vec<RawWrite>,
    #[serde(default)]
    inputs: Vec<Value>,
    #[serde(default)]
    state: Option<RawState>,
}

#[derive(Deserialize)]
struct RawWrite {
    characteristic: String,
    bytes: Vec<u8>,
    #[serde(default)]
    with_response: bool,
}

#[derive(Deserialize)]
struct RawState {
    status: String,
    #[serde(default)]
    label: Option<String>,
    #[serde(default)]
    battery_pct: Option<f64>,
}

/// The characteristics the plugin may write: those of its connected device
/// that take a write, canonical.
pub fn writable(characteristics: &[Characteristic]) -> HashSet<String> {
    characteristics
        .iter()
        .filter(|c| c.write || c.write_without_response)
        .filter_map(|c| canonical_ble_uuid(&c.uuid))
        .collect()
}

/// Check an answer: its size before parsing, then each part against the
/// limits. Err for an answer that is not one (too long, not JSON, a status
/// that is none): a malformed answer.
pub fn check_answer(raw: &[u8], writable: &HashSet<String>) -> Result<Answer, String> {
    if raw.len() > ANSWER_MAX_BYTES {
        return Err(format!("an answer of {} bytes, past {ANSWER_MAX_BYTES}", raw.len()));
    }
    let raw: RawAnswer = serde_json::from_slice(raw).map_err(|e| format!("not an answer: {e}"))?;
    let mut answer = Answer::default();
    let total = raw.writes.len() + raw.inputs.len();
    // Only to a characteristic the device offered for writing, short enough,
    // eight at most; the others are told back refused.
    for (i, w) in raw.writes.into_iter().enumerate() {
        let ok = canonical_ble_uuid(&w.characteristic).filter(|c| writable.contains(c) && w.bytes.len() <= WRITE_MAX_BYTES);
        match ok.filter(|_| i < WRITES_PER_ANSWER) {
            Some(characteristic) => answer.writes.push(Write { characteristic, bytes: w.bytes, with_response: w.with_response }),
            None => answer.refused.push(w.characteristic.chars().take(REFUSED_MAX_CHARS).collect()),
        }
    }
    // One gear at a time; a kind the host does not know is dropped.
    answer.inputs = raw
        .inputs
        .iter()
        .take(INPUTS_PER_ANSWER)
        .filter_map(|i| i.get("shift").and_then(Value::as_i64))
        .filter(|by| by.abs() == 1)
        .map(|by| Input::Shift(by as i8))
        .collect();
    answer.dropped = (total - answer.writes.len() - answer.inputs.len()) as u32;
    if let Some(s) = raw.state {
        let status = match s.status.as_str() {
            "connecting" => Status::Connecting,
            "ready" => Status::Ready,
            "error" => Status::Error,
            other => return Err(format!("not a status: {:?}", other.chars().take(32).collect::<String>())),
        };
        let label = s
            .label
            .map(|l| l.chars().filter(|&c| !c.is_control() && !invisible(c)).take(LABEL_MAX_CHARS).collect::<String>())
            .filter(|l| !l.is_empty());
        let battery_pct = s.battery_pct.filter(|b| b.is_finite()).map(|b| b.round().clamp(0.0, 100.0) as u8);
        answer.state = Some(DeviceState { status, label, battery_pct });
    }
    Ok(answer)
}

/// A format character a label must not carry: zero-width ones, the
/// direction overrides that can make text read backwards, the soft hyphen.
fn invisible(c: char) -> bool {
    matches!(c, '\u{00AD}' | '\u{061C}' | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{206F}' | '\u{FEFF}')
}

/// The rate limits, on the host's clock.
#[derive(Debug, Default)]
pub struct Gates {
    in_flight: usize,
    writes: VecDeque<Duration>,
    inputs: VecDeque<Duration>,
}

impl Gates {
    /// Whether a write may go at `now`: fewer than 8 unanswered, fewer than
    /// 20 in the last second. A write let through counts.
    pub fn write(&mut self, now: Duration) -> bool {
        Gates::forget(&mut self.writes, now);
        if self.in_flight >= WRITES_IN_FLIGHT || self.writes.len() >= WRITES_PER_SECOND {
            return false;
        }
        self.in_flight += 1;
        self.writes.push_back(now);
        true
    }

    /// A write was answered.
    pub fn written(&mut self) {
        self.in_flight = self.in_flight.saturating_sub(1);
    }

    /// The device dropped: nothing is in flight any more.
    pub fn disconnected(&mut self) {
        self.in_flight = 0;
    }

    /// Whether an input may go at `now`: 150 ms after the last, fewer than 3
    /// in the last second.
    pub fn input(&mut self, now: Duration) -> bool {
        Gates::forget(&mut self.inputs, now);
        let too_soon = self.inputs.back().is_some_and(|&last| now.saturating_sub(last) < INPUT_GAP);
        if too_soon || self.inputs.len() >= INPUTS_PER_SECOND {
            return false;
        }
        self.inputs.push_back(now);
        true
    }

    fn forget(times: &mut VecDeque<Duration>, now: Duration) {
        while times.front().is_some_and(|&t| now.saturating_sub(t) >= Duration::from_secs(1)) {
            times.pop_front();
        }
    }

    /// Let through what the gates allow at `now`; the rest counts as dropped.
    pub fn apply(&mut self, mut answer: Answer, now: Duration) -> Answer {
        let (writes, inputs) = (std::mem::take(&mut answer.writes), std::mem::take(&mut answer.inputs));
        let total = (writes.len() + inputs.len()) as u32;
        let (kept, refused): (Vec<Write>, Vec<Write>) = writes.into_iter().partition(|_| self.write(now));
        answer.writes = kept;
        answer.refused.extend(refused.into_iter().map(|w| w.characteristic));
        answer.inputs = inputs.into_iter().filter(|_| self.input(now)).collect();
        answer.dropped += total - (answer.writes.len() + answer.inputs.len()) as u32;
        answer
    }
}

/// The events waiting for the plugin. Full, the oldest notification goes;
/// a tick waits at most once; connect, disconnect and `written` are never
/// dropped (at most 8 writes are in flight, so few of them can wait).
#[derive(Debug, Default)]
pub struct Queue {
    items: VecDeque<DeviceEvent>,
    /// Events dropped for room.
    pub overflow: u64,
}

impl Queue {
    pub fn push(&mut self, event: DeviceEvent) {
        if event == DeviceEvent::Tick && self.items.contains(&DeviceEvent::Tick) {
            return;
        }
        if self.items.len() >= QUEUE_CAP {
            let droppable = |e: &DeviceEvent| matches!(e, DeviceEvent::Notification { .. } | DeviceEvent::Tick);
            match self.items.iter().position(droppable) {
                Some(oldest) => {
                    self.items.remove(oldest);
                    self.overflow += 1;
                }
                None if droppable(&event) => {
                    self.overflow += 1;
                    return;
                }
                None => {}
            }
        }
        self.items.push_back(event);
    }

    pub fn pop(&mut self) -> Option<DeviceEvent> {
        self.items.pop_front()
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }
}

/// What the plugin's thread hands its owner.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeviceOutput {
    /// An answer, gated; `overflow` is the queue's count so far.
    Answer { answer: Answer, overflow: u64 },
    /// The plugin stopped: past its budget, a trap, or malformed answers.
    /// It is not run again; the device is to be let go.
    Stopped(String),
}

/// Every host function but `host_random` refuses inside a device event:
/// the epoch deadline cannot stop a host function, and a refused one fails
/// the call at once. All are registered, from the one table of shapes, so a
/// plugin that imports them for its ordinary exports still loads.
fn refused(_: &mut CurrentPlugin, _: &[Val], _: &mut [Val], _: UserData<()>) -> Result<(), Error> {
    Err(Error::msg("this host function is not available inside device_event"))
}

extism::host_fn!(device_random(_user_data: (); request: String) -> Vec<u8> {
    super::host::random_bytes(&request).map_err(Error::msg)
});

/// Exports a runtime calls on instantiation, before any call's timer: a
/// device plugin must not have them.
const START_UP_EXPORTS: [&str; 3] = ["__wasm_call_ctors", "_initialize", "hs_init"];

/// Read an unsigned LEB128 at `*at`, moving past it.
fn leb(bytes: &[u8], at: &mut usize) -> Option<u32> {
    let mut value = 0u64;
    for shift in (0..35).step_by(7) {
        let b = *bytes.get(*at)?;
        *at += 1;
        value |= u64::from(b & 0x7f) << shift;
        if b & 0x80 == 0 {
            return u32::try_from(value).ok();
        }
    }
    None
}

/// Whether a binary module runs code of its own when it is instantiated: a
/// start section, or a start-up export. Extism instantiates a module on its
/// first call, before the call's timer starts, and the fuel does not bound
/// everything (a bulk `memory.fill` costs one unit whatever its size): such
/// code would run unbounded. Err for what is not a binary module.
fn runs_at_start_up(bytes: &[u8]) -> Result<bool, String> {
    if bytes.get(..8) != Some(b"\0asm\x01\0\0\0") {
        return Err("not a binary wasm module".into());
    }
    let bad = || "a malformed wasm module".to_string();
    let mut at = 8;
    while at < bytes.len() {
        let id = bytes[at];
        at += 1;
        let size = leb(bytes, &mut at).ok_or_else(bad)? as usize;
        let end = at.checked_add(size).filter(|&e| e <= bytes.len()).ok_or_else(bad)?;
        match id {
            8 => return Ok(true),
            7 => {
                let mut p = at;
                for _ in 0..leb(bytes, &mut p).ok_or_else(bad)? {
                    let len = leb(bytes, &mut p).ok_or_else(bad)? as usize;
                    let name = bytes.get(p..p + len).ok_or_else(bad)?;
                    p += len + 1;
                    leb(bytes, &mut p).ok_or_else(bad)?;
                    if START_UP_EXPORTS.iter().any(|s| s.as_bytes() == name) {
                        return Ok(true);
                    }
                }
            }
            _ => {}
        }
        at = end;
    }
    Ok(false)
}

/// Load the plugin for device events: its own instance, the budget, the
/// fuel, the memory cap, no WASI, `host_random` and the refusals — and only
/// a module that runs nothing before its first call's timer.
fn load(wasm: &Path) -> Result<extism::Plugin, String> {
    let reject = |why: String| {
        eprintln!("device plugin load error: {why}");
        "the plugin could not be loaded".to_string()
    };
    let bytes = std::fs::read(wasm).map_err(|e| reject(e.to_string()))?;
    if runs_at_start_up(&bytes).map_err(&reject)? {
        return Err(reject("it runs code at start-up (a start section or a constructor export)".into()));
    }
    // The very bytes checked, not the file read again.
    let manifest = ExtismManifest::new([Wasm::data(bytes)]).with_timeout(CALL_BUDGET).with_memory_max(MAX_PAGES);
    let mut builder = PluginBuilder::new(manifest).with_wasi(false).with_fuel_limit(FUEL);
    for (name, ..) in HOST_FUNCTIONS {
        builder = match name {
            "host_random" => with_host(builder, name, UserData::new(()), device_random),
            _ => with_host(builder, name, UserData::new(()), refused),
        };
    }
    builder.build().map_err(|e| reject(e.to_string()))
}

#[derive(Default)]
struct Inbox {
    queue: Queue,
    stop: bool,
}

/// Set when the plugin's thread ends, however it ends (a panic too).
type Done = Arc<(Mutex<bool>, Condvar)>;

struct OnEnd(Done);

impl Drop for OnEnd {
    fn drop(&mut self) {
        *self.0 .0.lock().unwrap_or_else(|e| e.into_inner()) = true;
        self.0 .1.notify_all();
    }
}

/// A device plugin running for one device: send it events, read its
/// outputs from the channel given at start.
pub struct DeviceRun {
    inbox: Arc<(Mutex<Inbox>, Condvar)>,
    done: Done,
    thread: Option<JoinHandle<()>>,
}

impl DeviceRun {
    /// Start the plugin at `wasm` on its own thread. A plugin that does not
    /// load, or a thread that does not start or panics, is `Stopped`.
    pub fn start(wasm: &Path, out: Sender<DeviceOutput>) -> DeviceRun {
        let inbox: Arc<(Mutex<Inbox>, Condvar)> = Arc::default();
        let done: Done = Arc::default();
        let (wasm, theirs) = (wasm.to_path_buf(), inbox.clone());
        let builder = std::thread::Builder::new().name("device-plugin".into());
        let thread = spawn(builder, OnEnd(done.clone()), out, move |out| run(&wasm, &theirs, out));
        DeviceRun { inbox, done, thread }
    }

    /// Whether the plugin's thread has ended.
    pub fn ended(&self) -> bool {
        *self.done.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn send(&self, event: DeviceEvent) {
        let (inbox, ready) = &*self.inbox;
        lock(inbox).queue.push(event);
        ready.notify_one();
    }

    /// Stop the plugin; an event under way finishes within its budget.
    pub fn stop(mut self) {
        self.halt();
    }

    /// Ask the thread to stop, and wait for it at most [`STOP_WAIT`]: past
    /// that it is let go, to end on its own once its fuel or budget runs out.
    fn halt(&mut self) {
        self.halt_within(STOP_WAIT);
    }

    fn halt_within(&mut self, wait: Duration) {
        let (inbox, ready) = &*self.inbox;
        lock(inbox).stop = true;
        ready.notify_one();
        let (flag, ended) = &*self.done;
        let flag = flag.lock().unwrap_or_else(|e| e.into_inner());
        let (flag, _) = ended.wait_timeout_while(flag, wait, |done| !*done).unwrap_or_else(|e| e.into_inner());
        let joinable = *flag;
        drop(flag);
        match self.thread.take() {
            Some(t) if joinable => drop(t.join()),
            Some(_) => eprintln!("device plugin: let go of a thread that did not stop in {wait:?}"),
            None => {}
        }
    }
}

impl Drop for DeviceRun {
    fn drop(&mut self) {
        self.halt();
    }
}

/// Run `body` on a thread from `builder`; `end` is set however it ends. A
/// panic, or a thread that would not start, is told as `Stopped`.
fn spawn<F>(builder: std::thread::Builder, end: OnEnd, out: Sender<DeviceOutput>, body: F) -> Option<JoinHandle<()>>
where
    F: FnOnce(&Sender<DeviceOutput>) + Send + 'static,
{
    let told = out.clone();
    let stopped = || DeviceOutput::Stopped("stopped responding".into());
    builder
        .spawn(move || {
            let _end = end;
            let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| body(&out)));
            ran.unwrap_or_else(|_| drop(out.send(stopped())));
        })
        .map_err(|e| eprintln!("device plugin thread: {e}"))
        .map_err(|()| drop(told.send(stopped())))
        .ok()
}

fn lock(inbox: &Mutex<Inbox>) -> MutexGuard<'_, Inbox> {
    inbox.lock().unwrap_or_else(|e| e.into_inner())
}

/// The plugin's thread: one event at a time until stopped or failed.
fn run(wasm: &Path, inbox: &(Mutex<Inbox>, Condvar), out: &Sender<DeviceOutput>) {
    let mut plugin = match load(wasm) {
        Ok(p) => p,
        Err(e) => {
            let _ = out.send(DeviceOutput::Stopped(e));
            return;
        }
    };
    let start = Instant::now();
    let (mut gates, mut can_write, mut malformed) = (Gates::default(), HashSet::new(), 0);
    loop {
        let (event, overflow) = {
            let (lock_, ready) = inbox;
            let mut inbox = lock(lock_);
            loop {
                if inbox.stop {
                    return;
                }
                if let Some(e) = inbox.queue.pop() {
                    break (e, inbox.queue.overflow);
                }
                inbox = ready.wait(inbox).unwrap_or_else(|e| e.into_inner());
            }
        };
        match &event {
            DeviceEvent::Connected { characteristics } => can_write = writable(characteristics),
            DeviceEvent::Written { .. } => gates.written(),
            DeviceEvent::Disconnected => {
                gates.disconnected();
                can_write.clear();
            }
            _ => {}
        }
        let input = serde_json::to_string(&event).unwrap_or_default();
        // The answer is checked where the plugin left it: its size first,
        // before anything is copied.
        let checked = match plugin.call::<&str, &[u8]>(EXPORT, &input) {
            Ok(raw) => check_answer(raw, &can_write),
            Err(e) => {
                eprintln!("device plugin stopped: {e:?}");
                let _ = out.send(DeviceOutput::Stopped("stopped responding".into()));
                return;
            }
        };
        match checked {
            Ok(answer) => {
                malformed = 0;
                let answer = gates.apply(answer, start.elapsed());
                // Writes not carried out are told back, after this answer —
                // but not those of an answer to a refusal: a plugin answering
                // every refusal with another must not spin.
                let told_back = !matches!(event, DeviceEvent::Refused { .. });
                let refused: Vec<DeviceEvent> = answer
                    .refused
                    .iter()
                    .filter(|_| told_back)
                    .take(WRITES_PER_ANSWER)
                    .map(|c| DeviceEvent::Refused { characteristic: c.clone(), ok: false })
                    .collect();
                if out.send(DeviceOutput::Answer { answer, overflow }).is_err() {
                    return;
                }
                let mut inbox = lock(&inbox.0);
                refused.into_iter().for_each(|e| inbox.queue.push(e));
            }
            Err(e) => {
                malformed += 1;
                if malformed >= MALFORMED_IN_A_ROW {
                    let _ = out.send(DeviceOutput::Stopped(format!("malformed answers: {e}")));
                    return;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{channel, Receiver};

    const CH: &str = "0000fe01-0000-1000-8000-00805f9b34fb";

    fn ch(uuid: &str, write: bool) -> Characteristic {
        Characteristic { uuid: uuid.into(), read: true, write, write_without_response: false, notify: true, indicate: false }
    }

    fn can_write() -> HashSet<String> {
        writable(&[ch(CH, true)])
    }

    fn answer(json: &str) -> Result<Answer, String> {
        check_answer(json.as_bytes(), &can_write())
    }

    #[test]
    fn only_characteristics_that_take_a_write_are_writable() {
        let wwr = Characteristic { write_without_response: true, ..ch("FE02", false) };
        let set = writable(&[ch("fe01", true), wwr, ch("fe03", false), ch("not a uuid", true)]);
        let mut got: Vec<_> = set.into_iter().collect();
        got.sort();
        assert_eq!(got, [CH.to_string(), "0000fe02-0000-1000-8000-00805f9b34fb".to_string()]);
    }

    #[test]
    fn an_answer_is_checked_before_and_after_it_is_parsed() {
        assert!(check_answer(&vec![b' '; ANSWER_MAX_BYTES + 1], &can_write()).unwrap_err().contains("past"));
        assert!(answer("not json").unwrap_err().contains("not an answer"));
        assert!(answer(r#"{"state":{"status":"dancing"}}"#).unwrap_err().contains("not a status"));
        assert_eq!(answer("{}").unwrap(), Answer::default());

        // Writes: to a writable characteristic in any spelling, short enough,
        // eight at most; the rest dropped.
        let a = answer(&format!(
            r#"{{"writes":[{{"characteristic":"FE01","bytes":[1,2],"with_response":true}},
                {{"characteristic":"0000beef-0000-1000-8000-00805f9b34fb","bytes":[3]}},
                {{"characteristic":"{CH}","bytes":{}}}]}}"#,
            serde_json::to_string(&vec![0u8; WRITE_MAX_BYTES + 1]).unwrap()
        ))
        .unwrap();
        assert_eq!(a.writes, [Write { characteristic: CH.into(), bytes: vec![1, 2], with_response: true }]);
        assert_eq!(a.dropped, 2);
        let many = format!(r#"{{"writes":[{}]}}"#, vec![format!(r#"{{"characteristic":"{CH}","bytes":[0]}}"#); 10].join(","));
        let a = answer(&many).unwrap();
        assert_eq!((a.writes.len(), a.dropped), (WRITES_PER_ANSWER, 2));

        // Inputs: one gear either way, four at most; other kinds dropped.
        let a = answer(r#"{"inputs":[{"shift":1},{"shift":-1},{"shift":2},{"lap":true},{"shift":1},{"shift":1}]}"#).unwrap();
        assert_eq!(a.inputs, [Input::Shift(1), Input::Shift(-1)]);
        assert_eq!(a.dropped, 4);
        assert_eq!(answer(r#"{"inputs":[{"shift":0}]}"#).unwrap().dropped, 1, "no gear is no shift");
        // Invisible format characters (a direction override, zero widths) go.
        let a = answer("{\"state\":{\"status\":\"ready\",\"label\":\"ab\\u202ecd\\u200b\\u2066e\\ufeff\\u00ad\"}}").unwrap();
        assert_eq!(a.state.unwrap().label.as_deref(), Some("abcde"));

        // The state: plain text, 40 characters, a battery in 0–100.
        let a = answer(&format!(r#"{{"state":{{"status":"ready","label":"a\u0007b\nc{}","battery_pct":150}}}}"#, "z".repeat(100))).unwrap();
        let state = a.state.unwrap();
        assert_eq!(state.label.as_deref().map(str::len), Some(LABEL_MAX_CHARS));
        assert!(state.label.unwrap().starts_with("abcz"));
        assert_eq!(state.battery_pct, Some(100));
        let a = answer(r#"{"state":{"status":"error","label":"\u0007","battery_pct":-5}}"#).unwrap().state.unwrap();
        assert_eq!(a, DeviceState { status: Status::Error, label: None, battery_pct: Some(0) });
        let a = answer(r#"{"state":{"status":"connecting"}}"#).unwrap().state.unwrap();
        assert_eq!(a, DeviceState { status: Status::Connecting, label: None, battery_pct: None });
    }

    fn ms(m: u64) -> Duration {
        Duration::from_millis(m)
    }

    #[test]
    fn writes_wait_for_their_answers_and_keep_to_twenty_a_second() {
        let mut g = Gates::default();
        assert!((0..WRITES_IN_FLIGHT).all(|i| g.write(ms(i as u64))));
        assert!(!g.write(ms(10)), "eight unanswered");
        g.written();
        assert!(g.write(ms(11)));
        g.disconnected();
        assert!((0..WRITES_IN_FLIGHT).all(|_| g.write(ms(12))), "a drop forgets what was in flight");
        // Twenty a second, answered or not.
        let mut g = Gates::default();
        for i in 0..WRITES_PER_SECOND {
            assert!(g.write(ms(i as u64)));
            g.written();
        }
        assert!(!g.write(ms(500)));
        assert!(g.write(ms(1_000)), "a second later");
        g.written();
        g.written();
        g.written();
    }

    #[test]
    fn one_press_is_one_gear() {
        let mut g = Gates::default();
        assert!(g.input(ms(0)));
        assert!(!g.input(ms(149)), "150 ms apart");
        assert!(g.input(ms(150)));
        assert!(g.input(ms(300)));
        assert!(!g.input(ms(600)), "three a second");
        assert!(g.input(ms(1_000)));
        // Gated answers count what they drop.
        let mut g = Gates::default();
        let a = Answer { inputs: vec![Input::Shift(1); 3], dropped: 1, ..Answer::default() };
        let a = g.apply(a, ms(0));
        assert_eq!((a.inputs.len(), a.dropped), (1, 3));
        let w = Write { characteristic: CH.into(), bytes: vec![1], with_response: false };
        let a = g.apply(Answer { writes: vec![w; 9], ..Answer::default() }, ms(0));
        assert_eq!((a.writes.len(), a.dropped), (WRITES_IN_FLIGHT, 1));
    }

    fn note(b: u8) -> DeviceEvent {
        DeviceEvent::Notification { characteristic: CH.into(), bytes: vec![b] }
    }

    #[test]
    fn the_queue_drops_old_notifications_and_keeps_the_device_s_comings_and_goings() {
        let mut q = Queue::default();
        q.push(DeviceEvent::Tick);
        q.push(DeviceEvent::Tick);
        assert_eq!((q.len(), q.overflow), (1, 0), "a tick waits once");
        for b in 0..(QUEUE_CAP - 1) as u8 {
            q.push(note(b));
        }
        assert_eq!(q.len(), QUEUE_CAP);
        q.push(DeviceEvent::Disconnected);
        assert_eq!((q.len(), q.overflow), (QUEUE_CAP, 1), "the oldest droppable went");
        assert_eq!(q.pop(), Some(note(0)), "the tick went first");
        assert!(!q.is_empty());
        // Full of what is never dropped: a notification is, a connect is not.
        let mut q = Queue::default();
        for _ in 0..QUEUE_CAP {
            q.push(DeviceEvent::Written { characteristic: CH.into(), ok: true });
        }
        q.push(note(1));
        assert_eq!((q.len(), q.overflow), (QUEUE_CAP, 1));
        q.push(DeviceEvent::Connected { characteristics: Vec::new() });
        assert_eq!(q.len(), QUEUE_CAP + 1);
        // A refusal told back is never dropped either.
        q.push(DeviceEvent::Refused { characteristic: CH.into(), ok: false });
        assert_eq!((q.len(), q.overflow), (QUEUE_CAP + 2, 1));
        while q.pop().is_some() {}
        assert!(q.is_empty());
    }

    fn probe() -> &'static Path {
        let wasm = concat!(env!("CARGO_MANIFEST_DIR"), "/../examples/plugins/device-probe/plugin.wasm");
        assert!(
            Path::new(wasm).exists(),
            "missing {wasm}; build it: cargo build --release --target wasm32-unknown-unknown in examples/plugins/device-probe"
        );
        Path::new(wasm)
    }

    fn next(rx: &Receiver<DeviceOutput>) -> DeviceOutput {
        rx.recv_timeout(Duration::from_secs(10)).expect("an output")
    }

    impl DeviceOutput {
        fn answer(self) -> Option<Answer> {
            if let DeviceOutput::Answer { answer, .. } = self { Some(answer) } else { None }
        }

        fn stopped(self) -> Option<String> {
            if let DeviceOutput::Stopped(why) = self { Some(why) } else { None }
        }
    }

    fn answered(rx: &Receiver<DeviceOutput>) -> Answer {
        next(rx).answer().expect("an answer")
    }

    /// Nothing more comes within a moment.
    fn quiet(rx: &Receiver<DeviceOutput>) -> bool {
        rx.recv_timeout(Duration::from_millis(300)).is_err()
    }

    fn started() -> (DeviceRun, Receiver<DeviceOutput>) {
        let (tx, rx) = channel();
        let run = DeviceRun::start(probe(), tx);
        run.send(DeviceEvent::Connected { characteristics: vec![ch(CH, true)] });
        assert_eq!(answered(&rx).state.unwrap().label.as_deref(), Some("1 characteristics"));
        (run, rx)
    }

    fn label(a: Answer) -> String {
        a.state.and_then(|s| s.label).unwrap_or_default()
    }

    #[test]
    fn one_instance_keeps_its_memory_through_the_ride() {
        let (run, rx) = started();
        run.send(DeviceEvent::Tick);
        assert_eq!(label(answered(&rx)), "heard 2");
        run.send(DeviceEvent::Tick);
        assert_eq!(label(answered(&rx)), "heard 3");
        // Echo: a write to the device's characteristic goes out.
        run.send(DeviceEvent::Notification { characteristic: CH.into(), bytes: vec![1, 7] });
        assert_eq!(answered(&rx).writes, [Write { characteristic: CH.into(), bytes: vec![1, 7], with_response: true }]);
        // host_random answers inside a device event.
        run.send(note(12));
        assert_eq!(answered(&rx).writes[0].bytes.len(), 16);
        // Four presses at once are one gear.
        run.send(DeviceEvent::Notification { characteristic: CH.into(), bytes: vec![2, 4] });
        let a = answered(&rx);
        assert_eq!((a.inputs, a.dropped), (vec![Input::Shift(1)], 3));
        // Odd inputs: two gears and an unknown kind are dropped.
        run.send(note(13));
        assert!(answered(&rx).dropped >= 2);
        // A state past its limits is cut to them.
        run.send(note(11));
        let state = answered(&rx).state.unwrap();
        assert_eq!((state.label.unwrap().chars().count(), state.battery_pct), (LABEL_MAX_CHARS, Some(100)));
        run.send(note(15));
        assert_eq!(answered(&rx).state.unwrap().status, Status::Error);
        run.stop();
    }

    #[test]
    fn a_write_not_carried_out_is_told_back_once() {
        let (run, rx) = started();
        // To what the device did not offer: dropped, then told as written
        // with ok false (the probe answers that with its count).
        run.send(note(10));
        let a = answered(&rx);
        assert_eq!((a.dropped, a.refused), (1, vec!["0000beef-0000-1000-8000-00805f9b34fb".to_string()]));
        assert!(label(answered(&rx)).starts_with("heard"), "the refusal reached the plugin");
        // Too long, and ten at once: each refused one told back.
        run.send(note(14));
        assert_eq!(answered(&rx).refused.len(), 1);
        answered(&rx);
        run.send(note(9));
        let a = answered(&rx);
        assert_eq!((a.writes.len(), a.refused.len()), (WRITES_PER_ANSWER, 2));
        answered(&rx);
        answered(&rx);
        assert!(quiet(&rx));
        // Twenty refused at once: eight are told back, the rest counted.
        run.send(note(20));
        assert_eq!(answered(&rx).refused.len(), 20);
        for _ in 0..WRITES_PER_ANSWER {
            answered(&rx);
        }
        assert!(quiet(&rx));
        // A plugin answering each refusal with another is told the first only.
        run.send(note(18));
        assert_eq!(answered(&rx).refused.len(), 1);
        assert_eq!(answered(&rx).refused.len(), 1, "its answer to the refusal, refused again");
        assert!(quiet(&rx), "and not told back: no spinning");
    }

    #[test]
    fn writes_in_flight_wait_for_written_and_a_drop_frees_them() {
        let (run, rx) = started();
        let echo = || DeviceEvent::Notification { characteristic: CH.into(), bytes: vec![1] };
        for _ in 0..WRITES_IN_FLIGHT {
            run.send(echo());
            assert_eq!(answered(&rx).writes.len(), 1);
        }
        run.send(echo());
        assert_eq!(answered(&rx).dropped, 1, "eight unanswered");
        answered(&rx);
        run.send(DeviceEvent::Written { characteristic: CH.into(), ok: true });
        answered(&rx);
        run.send(echo());
        assert_eq!(answered(&rx).writes.len(), 1);
        // Eight in flight again. A refusal told back frees none of them.
        run.send(note(10));
        assert_eq!(answered(&rx).refused.len(), 1);
        answered(&rx);
        run.send(echo());
        assert_eq!(answered(&rx).dropped, 1, "still eight in flight");
        answered(&rx);
        // A drop frees what was in flight; nothing is writable until back.
        run.send(DeviceEvent::Disconnected);
        answered(&rx);
        run.send(echo());
        assert_eq!(answered(&rx).dropped, 1);
        answered(&rx);
        run.send(DeviceEvent::Connected { characteristics: vec![ch(CH, true)] });
        answered(&rx);
        for _ in 0..WRITES_IN_FLIGHT {
            run.send(echo());
            assert_eq!(answered(&rx).writes.len(), 1, "in flight forgotten with the drop");
        }
    }

    fn stops_on(b: u8) -> (String, Duration) {
        let (run, rx) = started();
        let at = Instant::now();
        run.send(note(b));
        let why = next(&rx).stopped().expect("stopped");
        let took = at.elapsed();
        // Stopped for good: nothing more is answered.
        run.send(DeviceEvent::Tick);
        assert!(quiet(&rx));
        assert!(run.ended());
        (why, took)
    }

    #[test]
    fn a_plugin_past_its_budget_or_trapping_is_stopped() {
        // Time burnt with little fuel: the deadline ends it, at its budget.
        let (why, took) = stops_on(19);
        assert_eq!(why, "stopped responding", "slow");
        assert!(took >= CALL_BUDGET && took < CALL_BUDGET + Duration::from_secs(1), "{took:?}");
        // A tight loop: the fuel ends it, within the budget's bound too.
        let (why, took) = stops_on(3);
        assert_eq!(why, "stopped responding", "a loop");
        assert!(took < CALL_BUDGET + Duration::from_secs(1), "{took:?}");
        for b in [4, 6, 8, 16] {
            let (why, took) = stops_on(b);
            assert_eq!(why, "stopped responding", "{b}");
            assert!(took < Duration::from_secs(5), "{b}: {took:?}");
        }
        // Within the memory cap it answers.
        let (_run, rx) = started();
        _run.send(note(17));
        assert_eq!(label(answered(&rx)), (32u32 << 20).to_string());
    }

    /// A module of two functions: `spin` (a loop forever) and `device_event`
    /// (answers nothing), exporting `device_event` and `extra` (naming
    /// spin), with a start section naming spin when `start`.
    fn module(extra: Option<&str>, start: bool) -> Vec<u8> {
        let mut m = b"\0asm\x01\0\0\0".to_vec();
        m.extend([0x01, 0x08, 0x02, 0x60, 0x00, 0x00, 0x60, 0x00, 0x01, 0x7f]);
        m.extend([0x03, 0x03, 0x02, 0x00, 0x01]);
        let mut exports = vec![u8::from(extra.is_some()) + 1, 12];
        exports.extend(b"device_event");
        exports.extend([0x00, 0x01]);
        if let Some(name) = extra {
            exports.push(name.len() as u8);
            exports.extend(name.as_bytes());
            exports.extend([0x00, 0x00]);
        }
        m.extend([0x07, exports.len() as u8]);
        m.extend(exports);
        if start {
            m.extend([0x08, 0x01, 0x00]);
        }
        m.extend([0x0a, 0x0e, 0x02, 0x07, 0x00, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x0b, 0x04, 0x00, 0x41, 0x00, 0x0b]);
        m
    }

    #[test]
    fn a_module_s_start_up_code_is_found() {
        assert_eq!(runs_at_start_up(&module(None, false)), Ok(false));
        assert_eq!(runs_at_start_up(&module(None, true)), Ok(true));
        for name in START_UP_EXPORTS {
            assert_eq!(runs_at_start_up(&module(Some(name), false)), Ok(true), "{name}");
        }
        assert_eq!(runs_at_start_up(&module(Some("other"), false)), Ok(false));
        assert_eq!(runs_at_start_up(b"(module)"), Err("not a binary wasm module".into()));
        let whole = module(Some("other"), false);
        for cut in [9, 10, 30, whole.len() - 1] {
            assert_eq!(runs_at_start_up(&whole[..cut]), Err("a malformed wasm module".into()), "{cut}");
        }
        // An export whose name runs past its section's end.
        let mut long_name = module(Some("other"), false);
        let i = long_name.windows(5).position(|w| w == b"other").unwrap();
        long_name[i - 1] = 200;
        assert_eq!(runs_at_start_up(&long_name), Err("a malformed wasm module".into()));
        // A LEB128 past 32 bits, or never ending.
        assert_eq!(leb(&[0xff, 0xff, 0xff, 0xff, 0x7f], &mut 0), None);
        assert_eq!(leb(&[0x80; 6], &mut 0), None);
        assert_eq!(leb(&[0xe5, 0x8e, 0x26], &mut 0), Some(624_485));
        // Padded to its five bytes, as wasmtime reads it too.
        assert_eq!(leb(&[0x80, 0x80, 0x80, 0x80, 0x00], &mut 0), Some(0));
        // Another binary version (the component model's) is no module here.
        assert_eq!(runs_at_start_up(b"\0asm\x0d\0\x01\0"), Err("not a binary wasm module".into()));
    }

    /// Code run at start-up would run outside the call's timer, and the fuel
    /// does not bound a bulk memory loop: such a module is not loaded, at
    /// once; a plain one is.
    #[test]
    fn a_module_that_runs_code_at_start_up_is_not_loaded() {
        let dir = crate::test_support::ScratchDir::new("device_startup");
        let refused = [module(None, true), module(Some("__wasm_call_ctors"), false), module(Some("_initialize"), false), b"(module)".to_vec()];
        for (i, bytes) in refused.iter().enumerate() {
            let path = dir.join(format!("m{i}.wasm"));
            std::fs::write(&path, bytes).unwrap();
            let (tx, rx) = channel();
            let at = Instant::now();
            let run = DeviceRun::start(&path, tx);
            assert_eq!(next(&rx), DeviceOutput::Stopped("the plugin could not be loaded".into()), "module {i}");
            assert!(at.elapsed() < Duration::from_secs(1), "{:?}", at.elapsed());
            run.stop();
        }
        // A plain one loads, and runs: it answers nothing, three times.
        let path = dir.join("plain.wasm");
        std::fs::write(&path, module(None, false)).unwrap();
        let (tx, rx) = channel();
        let run = DeviceRun::start(&path, tx);
        for _ in 0..MALFORMED_IN_A_ROW {
            run.send(note(0));
        }
        assert!(next(&rx).stopped().unwrap().starts_with("malformed answers"));
    }

    /// A plugin importing every host function loads as a device plugin
    /// (the table registers them all); it has no device export, so its first
    /// event stops it — not its load.
    #[test]
    fn a_plugin_importing_every_host_function_loads() {
        let wasm = concat!(env!("CARGO_MANIFEST_DIR"), "/../examples/plugins/sync-demo/plugin.wasm");
        assert!(Path::new(wasm).exists(), "missing {wasm}; build examples/plugins/sync-demo");
        let (tx, rx) = channel();
        let run = DeviceRun::start(Path::new(wasm), tx);
        run.send(DeviceEvent::Tick);
        assert_eq!(next(&rx), DeviceOutput::Stopped("stopped responding".into()));
    }

    /// A thread that does not stop in time is let go, and ends on its own.
    #[test]
    fn a_thread_slow_to_stop_is_let_go_and_ends_by_itself() {
        let (mut run, rx) = started();
        run.send(note(19));
        std::thread::sleep(Duration::from_millis(30));
        let at = Instant::now();
        run.halt_within(Duration::from_millis(1));
        assert!(at.elapsed() < CALL_BUDGET, "{:?}", at.elapsed());
        assert!(run.thread.is_none() && !run.ended(), "let go while busy");
        assert_eq!(next(&rx).stopped().as_deref(), Some("stopped responding"));
        let at = Instant::now();
        while !run.ended() && at.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(run.ended(), "it ended on its own");
    }

    #[test]
    fn stop_does_not_wait_for_the_queue() {
        // A full queue and the stop asked together: nothing more is run.
        let (run, rx) = started();
        {
            let mut inbox = lock(&run.inbox.0);
            for _ in 0..QUEUE_CAP {
                inbox.queue.push(DeviceEvent::Notification { characteristic: CH.into(), bytes: vec![2, 1] });
            }
            inbox.stop = true;
        }
        run.inbox.1.notify_one();
        assert!(quiet(&rx), "not one of them answered");
        let at = Instant::now();
        run.stop();
        assert!(at.elapsed() < Duration::from_millis(200), "{:?}", at.elapsed());
    }

    #[test]
    fn three_malformed_answers_in_a_row_stop_it() {
        let (run, rx) = started();
        run.send(note(5));
        run.send(note(7));
        run.send(DeviceEvent::Tick);
        assert!(answered(&rx).state.is_some(), "two malformed, then a good one");
        // The good one started the count again: two more are not three.
        run.send(note(5));
        run.send(note(7));
        run.send(DeviceEvent::Tick);
        assert!(answered(&rx).state.is_some(), "still running");
        for b in [5, 7, 5] {
            run.send(note(b));
        }
        let why = next(&rx).stopped().expect("stopped");
        assert!(why.starts_with("malformed answers"), "{why}");
    }

    /// A panic on the plugin's thread, or a thread that would not start,
    /// is a stopped plugin, said so; the end is marked either way.
    #[test]
    fn a_thread_that_panics_or_does_not_start_is_stopped() {
        let (tx, rx) = channel();
        let done: Done = Arc::default();
        let t = spawn(std::thread::Builder::new(), OnEnd(done.clone()), tx, |_| panic!("the body panics"));
        assert_eq!(next(&rx), DeviceOutput::Stopped("stopped responding".into()));
        t.unwrap().join().unwrap();
        assert!(*done.0.lock().unwrap());

        let (tx, rx) = channel();
        let done: Done = Arc::default();
        let t = spawn(std::thread::Builder::new().stack_size(usize::MAX), OnEnd(done.clone()), tx, |_| ());
        assert!(t.is_none());
        assert_eq!(next(&rx), DeviceOutput::Stopped("stopped responding".into()));
        assert!(*done.0.lock().unwrap(), "never started: ended");
        // And a run whose thread is gone stops at once.
        let run = DeviceRun { inbox: Arc::default(), done, thread: None };
        assert!(run.ended());
        drop(run);
    }

    #[test]
    fn a_plugin_that_does_not_load_is_stopped_at_once() {
        let (tx, rx) = channel();
        let run = DeviceRun::start(Path::new("/nonexistent/plugin.wasm"), tx);
        assert_eq!(next(&rx), DeviceOutput::Stopped("the plugin could not be loaded".into()));
        drop(run);
    }

    #[test]
    fn the_overflow_is_told_and_an_owner_gone_ends_it() {
        // More than the queue holds, queued while the inbox is held: the
        // thread cannot take any meanwhile.
        let (tx, rx) = channel();
        let run = DeviceRun::start(probe(), tx);
        {
            let mut inbox = lock(&run.inbox.0);
            for _ in 0..QUEUE_CAP + 10 {
                inbox.queue.push(note(0));
            }
        }
        run.inbox.1.notify_one();
        assert!(matches!(next(&rx), DeviceOutput::Answer { overflow: 10, .. }));
        // The owner gone, the thread ends on its next answer, unasked.
        drop(rx);
        run.send(DeviceEvent::Tick);
        let at = Instant::now();
        while !run.ended() && at.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(run.ended());
    }
}
