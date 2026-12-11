// SPDX-License-Identifier: MIT-0
// (Example code — copy freely into your plugin; see examples/plugins/LICENSE.)

//! Test plugin for the device runtime (ADR 0005, #385). It is no device
//! anyone owns: the app's tests drive it with made-up events, and the first
//! byte of a notification picks what it does — the well-behaved answers and
//! the misbehaving ones the host must survive.
//!
//! The device export is `device_event`. It takes one event as JSON —
//! `{"event": "connected", "characteristics": [{uuid, read, write,
//! write_without_response, notify, indicate}]}`, `{"event": "notification",
//! "characteristic", "bytes": [..]}`, `{"event": "written", "characteristic",
//! "ok"}`, `{"event": "disconnected"}`, `{"event": "tick"}` — and answers
//! `{writes: [{characteristic, bytes, with_response}], inputs: [{shift: ±1}],
//! state: {status, label, battery_pct}}`, every part optional.
//!
//! The instance lives for the whole ride, so a plugin keeps its state in
//! memory between events (here: the count of events heard).
//!
//! Build: `cargo build --release --target wasm32-unknown-unknown`
//! then copy `target/wasm32-unknown-unknown/release/device_probe.wasm` to `plugin.wasm`.

use extism_pdk::*;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

#[host_fn]
extern "ExtismHost" {
    fn host_random(request: String) -> Vec<u8>;
    fn host_kv_get(key: String) -> String;
}

/// Events heard so far: the instance's own memory, kept between calls.
static HEARD: AtomicU32 = AtomicU32::new(0);
/// Answer every refused write with another refused write.
static PING_PONG: AtomicBool = AtomicBool::new(false);

/// A write to a characteristic no device offers here: always refused.
fn refused_write() -> Value {
    json!({ "writes": [{ "characteristic": "0000beef-0000-1000-8000-00805f9b34fb", "bytes": [0] }] })
}

fn state(label: String) -> Value {
    json!({ "status": "ready", "label": label })
}

#[plugin_fn]
pub fn device_event(input: String) -> FnResult<String> {
    let event: Value = serde_json::from_str(&input)?;
    let heard = HEARD.fetch_add(1, Ordering::SeqCst) + 1;
    let answer = match event["event"].as_str().unwrap_or_default() {
        "connected" => {
            let n = event["characteristics"].as_array().map_or(0, |c| c.len());
            json!({ "state": state(format!("{n} characteristics")) })
        }
        "written" if PING_PONG.load(Ordering::SeqCst) && event["ok"] == json!(false) => refused_write(),
        "tick" | "written" | "disconnected" => json!({ "state": state(format!("heard {heard}")) }),
        "notification" => return notification(&event),
        _ => json!({}),
    };
    Ok(answer.to_string())
}

fn notification(event: &Value) -> FnResult<String> {
    let characteristic = event["characteristic"].as_str().unwrap_or_default().to_string();
    let bytes: Vec<u8> = event["bytes"]
        .as_array()
        .map(|b| b.iter().filter_map(|x| x.as_u64()).map(|x| x as u8).collect())
        .unwrap_or_default();
    let arg = bytes.get(1).copied().unwrap_or(0);
    let answer = match bytes.first().copied().unwrap_or(0) {
        // Echo the bytes back.
        1 => json!({ "writes": [{ "characteristic": characteristic, "bytes": bytes, "with_response": true }] }),
        // `arg` shifts up.
        2 => json!({ "inputs": vec![json!({ "shift": 1 }); arg as usize] }),
        // Never answer.
        3 => loop {
            std::hint::black_box(arg);
        },
        // Panic.
        4 => panic!("the probe was told to panic"),
        // Not JSON.
        5 => return Ok("this is not an answer".to_string()),
        // A host function a device event may not use.
        6 => {
            let _ = unsafe { host_kv_get("k".to_string()) }?;
            json!({})
        }
        // An answer past the size limit.
        7 => json!({ "state": state("x".repeat(20_000)) }),
        // Grow until memory runs out.
        8 => {
            let mut hoard: Vec<Vec<u8>> = Vec::new();
            loop {
                hoard.push(vec![1u8; 1 << 20]);
                std::hint::black_box(&hoard);
            }
        }
        // More writes than an answer may carry.
        9 => json!({ "writes": vec![json!({ "characteristic": characteristic, "bytes": [9] }); 10] }),
        // A write to a characteristic the device did not offer.
        10 => json!({ "writes": [{ "characteristic": "0000beef-0000-1000-8000-00805f9b34fb", "bytes": [10] }] }),
        // A state past its limits.
        11 => json!({ "state": { "status": "ready", "label": format!("a\u{7}b\nc{}", "z".repeat(100)), "battery_pct": 150 } }),
        // Random bytes from the host, written out.
        12 => {
            let random = unsafe { host_random("16".to_string()) }?;
            json!({ "writes": [{ "characteristic": characteristic, "bytes": random }] })
        }
        // Inputs the host does not take: two gears at once, an unknown kind.
        13 => json!({ "inputs": [{ "shift": 2 }, { "lap": true }, { "shift": -1 }] }),
        // A write too long.
        14 => json!({ "writes": [{ "characteristic": characteristic, "bytes": vec![0; 513] }] }),
        // An error state.
        15 => json!({ "state": { "status": "error", "label": "handshake refused" } }),
        // More memory than the cap at once.
        16 => {
            let big = vec![1u8; 80 << 20];
            json!({ "state": state(format!("{}", std::hint::black_box(big).len())) })
        }
        // Burn time, not fuel: a bulk fill of 16 MiB costs one instruction
        // and milliseconds, so the deadline ends this, not the fuel.
        19 => {
            let mut buf = vec![0u8; 16 << 20];
            let mut b = 0u8;
            loop {
                b = b.wrapping_add(1);
                unsafe { std::ptr::write_bytes(buf.as_mut_ptr(), b, buf.len()) };
                std::hint::black_box(&mut buf);
            }
        }
        // Twenty writes, all refused.
        20 => json!({ "writes": vec![json!({ "characteristic": "0000beef-0000-1000-8000-00805f9b34fb", "bytes": [20] }); 20] }),
        // Start answering refusals with refusals.
        18 => {
            PING_PONG.store(true, Ordering::SeqCst);
            refused_write()
        }
        // Memory within the cap, then an answer.
        17 => {
            let fair = vec![1u8; 32 << 20];
            json!({ "state": state(format!("{}", std::hint::black_box(fair).len())) })
        }
        _ => json!({}),
    };
    Ok(answer.to_string())
}
