//! Smart trainers: one interface over every transport, per-model quirks as
//! data, and a trainer in software for tests.
//!
//! - [`ble`] — trainers, pedals and straps over Bluetooth LE.
//! - [`link`] — what a trainer or sensor looks like to the session engine,
//!   and the contract every transport keeps.
//! - [`profile`] — per-model quirks, matched by identity, with a cautious
//!   generic profile for unknown models.
//! - `fake` (`cfg(test)`, so for tests inside this crate) — a
//!   deterministic trainer with opt-in quirks.

pub mod ant;
pub mod awake;
pub mod course;
pub mod ble;
pub mod erg;
#[cfg(test)]
pub mod fake;
pub mod fit;
pub mod gears;
pub mod journal;
pub mod library;
pub mod pedals;
pub mod physics;
pub mod plugin_device;
pub mod link;
pub mod power_match;
pub mod workouts;
pub mod zwo;
pub mod profile;
pub mod ride;
pub mod runner;
pub mod session;
pub mod sim;
