//! One radio, one scan: every link shares the process's adapter, and
//! CoreBluetooth keeps a single scan per adapter — a new scan replaces the
//! filter, a stop stops it for everyone. The coordinator keeps what each
//! link is looking for and says what the radio should scan for: the union
//! of the services wanted, and a stop only when nobody wants any. Services
//! are full UUIDs: a device plugin looks for a vendor's 128-bit one, and
//! may look for several; one link's stop never stops another's scan.

use std::collections::BTreeMap;

/// What the radio should do after a change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScanOrder {
    /// Scan for these services (full UUIDs, sorted, no repeats).
    Scan(Vec<u128>),
    Stop,
    /// Nothing changed for the radio.
    Keep,
}

#[derive(Debug, Default)]
pub struct Scans {
    wants: BTreeMap<u64, Vec<u128>>,
}

impl Scans {
    pub const fn new() -> Scans {
        Scans { wants: BTreeMap::new() }
    }

    fn services(&self) -> Vec<u128> {
        let mut s: Vec<u128> = self.wants.values().flatten().copied().collect();
        s.sort_unstable();
        s.dedup();
        s
    }

    /// Link `link` looks for `services` (full UUIDs).
    pub fn start(&mut self, link: u64, services: Vec<u128>) -> ScanOrder {
        let before = self.services();
        self.wants.insert(link, services);
        let after = self.services();
        if after == before {
            ScanOrder::Keep
        } else {
            ScanOrder::Scan(after)
        }
    }

    /// Link `link` found its device, or ended.
    pub fn stop(&mut self, link: u64) -> ScanOrder {
        let before = self.services();
        if self.wants.remove(&link).is_none() {
            return ScanOrder::Keep;
        }
        let after = self.services();
        if after.is_empty() {
            ScanOrder::Stop
        } else if after == before {
            ScanOrder::Keep
        } else {
            ScanOrder::Scan(after)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FTMS: u128 = 0x0000_1826_0000_1000_8000_0080_5f9b_34fb;
    const CPS: u128 = 0x0000_1818_0000_1000_8000_0080_5f9b_34fb;
    const HRS: u128 = 0x0000_180d_0000_1000_8000_0080_5f9b_34fb;
    const VENDOR: u128 = 0x1234_5678_0000_4000_8000_00aa_bbcc_dd01;

    #[test]
    fn links_share_one_scan_for_the_union_of_their_services() {
        // `new` is what the driver's static uses.
        let mut scans = Scans::new();
        assert_eq!(scans.start(1, vec![FTMS]), ScanOrder::Scan(vec![FTMS]));
        assert_eq!(scans.start(2, vec![CPS]), ScanOrder::Scan(vec![CPS, FTMS]), "pedals add to the trainer's scan");
        assert_eq!(scans.start(3, vec![CPS]), ScanOrder::Keep, "the other pedal wants the same");
        assert_eq!(scans.start(1, vec![FTMS]), ScanOrder::Keep, "asking twice changes nothing");
        // The trainer is found: the pedals keep scanning, for themselves only.
        assert_eq!(scans.stop(1), ScanOrder::Scan(vec![CPS]));
        assert_eq!(scans.stop(2), ScanOrder::Keep, "pedal R still looks");
        assert_eq!(scans.stop(3), ScanOrder::Stop, "nobody looks any more");
        assert_eq!(scans.stop(3), ScanOrder::Keep, "a link that was not looking");
    }

    #[test]
    fn a_link_that_changes_what_it_looks_for() {
        let mut scans = Scans::default();
        scans.start(1, vec![FTMS]);
        assert_eq!(scans.start(1, vec![HRS]), ScanOrder::Scan(vec![HRS]));
    }

    /// A device plugin's vendor service, several at once; its stop leaves
    /// the trainer's scan alone.
    #[test]
    fn a_device_plugin_s_services_join_the_scan_and_leave_it_alone() {
        let mut scans = Scans::new();
        scans.start(1, vec![FTMS]);
        assert_eq!(scans.start(7, vec![VENDOR, CPS]), ScanOrder::Scan(vec![CPS, FTMS, VENDOR]));
        assert_eq!(scans.stop(7), ScanOrder::Scan(vec![FTMS]), "the trainer still looks");
        assert_eq!(scans.start(8, Vec::new()), ScanOrder::Keep, "looking for nothing adds nothing");
    }
}
