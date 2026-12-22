//! Trainers, power pedals and heart rate straps over ANT+, through a USB
//! stick (Dynastream/Garmin `0fcf:1008`/`1009` and clones). No Bluetooth
//! permission is involved.
//!
//! - [`frame`] — the stick's serial messages and their framing.
//! - [`pages`] — ANT+ data pages: FE-C, Bicycle Power, Heart Rate, the
//!   common pages, the trainer's control pages.
//! - [`machine`] — the stick and its channels as a state machine without
//!   I/O: setup, a channel per device, drops, one acknowledged page in
//!   flight per channel.
//! - [`discover`] — what a scan heard, for the device picker.
//! - [`key`] — the ANT+ network key, given at build time (it is not in
//!   these sources); without it a build has no ANT+.
//! - `driver` (where the radios are: macOS, Linux) — runs a machine
//!   against the stick (nusb) and
//!   serves each channel as a
//!   [`TrainerLink`](crate::trainer::link::TrainerLink).

pub mod discover;
pub mod frame;
pub mod machine;
pub mod pages;
#[cfg(test)]
pub mod sim;

pub mod key;
/// The key's rules, shared with build.rs.
pub mod key_rules;

#[cfg(radios)]
pub mod driver;

use crate::models::training::StickProblem;
use crate::trainer::link::LinkFailure;

/// The sticks: Dynastream/Garmin ANTUSB2 and ANTUSB-m (and their clones).
/// The udev rule (linux/70-syzify-ant.rules) names the same ones.
pub const STICK_VENDOR: u16 = 0x0FCF;
pub const STICK_PRODUCTS: [u16; 2] = [0x1008, 0x1009];

/// Why a stick that is plugged in could not be opened. On Linux a USB
/// device is root's until a udev rule gives it to the user at the seat
/// (linux/70-syzify-ant.rules): that refusal has words of its own, for it
/// is the first thing a Linux user with a stick meets. Elsewhere, and for
/// any other failure, the system's words.
#[cfg_attr(not(radios), allow(dead_code))]
pub fn open_problem(failure: &std::io::Error, linux: bool) -> StickProblem {
    if linux && failure.kind() == std::io::ErrorKind::PermissionDenied {
        return StickProblem::NoAccess;
    }
    StickProblem::Other { detail: failure.to_string() }
}

/// Why a link on a stick that could not be had gives up.
#[cfg_attr(not(radios), allow(dead_code))]
pub fn link_failure(problem: StickProblem) -> LinkFailure {
    match problem {
        StickProblem::InUse => LinkFailure::StickBusy,
        StickProblem::NoAccess => LinkFailure::StickDenied,
        StickProblem::Other { detail } => LinkFailure::Other(detail),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Error, ErrorKind};

    #[test]
    fn a_stick_that_could_not_be_had_fails_its_links_by_kind() {
        assert_eq!(link_failure(StickProblem::InUse), LinkFailure::StickBusy);
        assert_eq!(link_failure(StickProblem::NoAccess), LinkFailure::StickDenied);
        assert_eq!(link_failure(StickProblem::Other { detail: "boom".into() }), LinkFailure::Other("boom".into()));
        // As the screen reads them.
        assert_eq!(serde_json::to_string(&StickProblem::NoAccess).unwrap(), r#"{"kind":"no_access"}"#);
        assert_eq!(serde_json::to_string(&crate::models::training::LinkProblem::StickDenied).unwrap(), r#""stick_denied""#);
    }

    /// The rule gives the user the sticks the driver looks for, and no
    /// other device.
    #[test]
    fn the_udev_rule_names_the_sticks_the_driver_opens() {
        let rule = include_str!("../../../linux/70-syzify-ant.rules");
        let lines: Vec<&str> = rule.lines().filter(|l| !l.starts_with('#') && !l.trim().is_empty()).collect();
        let expected: Vec<String> = STICK_PRODUCTS
            .iter()
            .map(|product| format!(r#"SUBSYSTEM=="usb", ATTR{{idVendor}}=="{STICK_VENDOR:04x}", ATTR{{idProduct}}=="{product:04x}", TAG+="uaccess", ENV{{ID_MM_DEVICE_IGNORE}}="1""#))
            .collect();
        assert_eq!(lines, expected);
    }

    #[test]
    fn a_stick_linux_keeps_from_the_user_is_told_apart() {
        // What Linux answers without the rule (EACCES).
        let refused = Error::from_raw_os_error(13);
        assert_eq!(refused.kind(), ErrorKind::PermissionDenied);
        assert_eq!(open_problem(&refused, true), StickProblem::NoAccess);
        // The rule is Linux's: elsewhere the advice would send nowhere.
        assert_eq!(open_problem(&refused, false), StickProblem::Other { detail: refused.to_string() });
        let other = Error::new(ErrorKind::NotFound, "gone");
        assert_eq!(open_problem(&other, true), StickProblem::Other { detail: "gone".into() });
    }
}
