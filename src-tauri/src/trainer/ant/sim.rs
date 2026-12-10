//! A FakeTrainer behind an ANT stick, for tests: the real [`Machine`] runs
//! against a stick that answers its setup, sends the trainer's readings as
//! FE-C pages and hands its acknowledged pages to the trainer. The whole
//! ANT+ link, without a radio.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::frame::*;
use super::machine::tests::{data, event, ok};
use super::machine::{Input, Machine, Wanted};
use super::pages::KIND_FEC;
use crate::models::training::SensorRole;
use crate::trainer::fake::FakeTrainer;
use crate::trainer::link::{Control, ControlId, ControlOutcome, Identity, LinkEvent, SensorLink, TrainerLink};
use crate::trainer::profile::TrainerProfile;

const NUMBER: u16 = 14830;

/// The stick's side: what it says back, and the trainer behind it.
struct Stick {
    trainer: FakeTrainer,
    /// What the stick has to say, in order.
    out: Vec<Msg>,
    /// The trainer's control ids of the pages it took.
    sent: HashSet<ControlId>,
    events: u8,
    accumulated: u16,
    pages: u32,
    /// What the trainer answers a request for its capabilities (FE-C 0x36
    /// byte 7); None: it never answers.
    capabilities: Option<u8>,
    /// Pages sent before it first names itself (0x50), then every 16th.
    names_after: u32,
    log: Arc<Mutex<StickLog>>,
}

/// What a fake stick was sent, readable after its link went into a session.
#[derive(Debug, Default)]
pub struct StickLog {
    /// Requests for the trainer's capabilities.
    pub asked: u32,
    /// The controls it took, in order.
    pub taken: Vec<Control>,
}

impl Stick {
    /// The stick takes a message from the machine.
    fn take(&mut self, m: Msg) {
        match m.id {
            MSG_RESET => self.out.push(Msg::new(MSG_STARTUP, &[0x20])),
            // A request for a page: taken, and answered when the trainer can.
            MSG_ACKNOWLEDGED if m.data[1] == 0x46 => {
                self.log.lock().unwrap().asked += 1;
                self.out.push(event(0, EVENT_TRANSFER_TX_COMPLETED));
                if let Some(modes) = self.capabilities {
                    self.out.push(data(0, NUMBER, KIND_FEC, [0x36, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, modes]));
                }
            }
            MSG_ACKNOWLEDGED => {
                let p = &m.data[1..9];
                let control = match (p[0], p[7]) {
                    (0x33, crr) => Control::Grade {
                        hundredths: (i32::from(u16::from_le_bytes([p[5], p[6]])) - 20_000) as i16,
                        crr_e5: u16::from(crr) * 5,
                    },
                    (0x32, _) => Control::Wind { cw_hundredths: p[5] },
                    (0x37, _) => Control::Weight {
                        rider_g: u32::from(u16::from_le_bytes([p[1], p[2]])) * 10,
                        bike_g: (u32::from(p[4] >> 4) | u32::from(p[5]) << 4) * 50,
                    },
                    (0x31, _) => Control::TargetPower(u16::from_le_bytes([m.data[7], m.data[8]]) / 4),
                    (_, 0) => Control::Release,
                    (_, half) => Control::Resistance(half / 2),
                };
                self.log.lock().unwrap().taken.push(control);
                let id = self.trainer.send(control);
                self.sent.insert(id);
            }
            _ => self.out.push(ok(&m)),
        }
    }

    /// The trainer's events up to `now`, as the stick would tell them.
    fn hear(&mut self, now: Duration) {
        for e in self.trainer.poll(now) {
            match e {
                LinkEvent::Reading(r) => {
                    self.pages += 1;
                    // The trainer says who it is now and then, like FE-C.
                    if self.pages > self.names_after && self.pages % 16 == 1 {
                        self.out.push(data(0, NUMBER, KIND_FEC, [0x50, 0xFF, 0xFF, 1, 86, 0, 45, 0]));
                    }
                    let watts = r.watts.unwrap_or(0);
                    self.events = self.events.wrapping_add(1);
                    self.accumulated = self.accumulated.wrapping_add(watts);
                    let [a0, a1] = self.accumulated.to_le_bytes();
                    let on_target = if r.reports_on_target == Some(false) { 1 } else { 0 };
                    let page = [0x19, self.events, r.cadence_rpm.unwrap_or(0xFF), a0, a1, (watts & 0xFF) as u8, (watts >> 8) as u8 | 0x30, 0x30 | on_target];
                    self.out.push(data(0, NUMBER, KIND_FEC, page));
                }
                LinkEvent::Lost { .. } => self.out.push(event(0, EVENT_RX_FAIL_GO_TO_SEARCH)),
                // The machine keeps its own time for an answer: a time-out is
                // nothing the stick says.
                LinkEvent::Control { id, outcome, .. } if self.sent.remove(&id) && outcome != ControlOutcome::TimedOut => {
                    let ok = outcome == ControlOutcome::Acknowledged;
                    self.out.push(event(0, if ok { EVENT_TRANSFER_TX_COMPLETED } else { EVENT_TRANSFER_TX_FAILED }));
                }
                _ => {}
            }
        }
    }
}

/// The trainer's link over ANT+: channel 0 of a machine on a fake stick.
pub struct AntSim {
    machine: Machine,
    stick: Stick,
    now: Duration,
    identity: Option<Identity>,
    next_id: u64,
}

impl AntSim {
    /// A trainer that can hold a target power, as the Avanti says.
    pub fn new(trainer: FakeTrainer) -> AntSim {
        AntSim::saying(trainer, Some(0x07))
    }

    /// A trainer that answers a request for its capabilities with `modes`
    /// (FE-C 0x36 byte 7), or never.
    pub fn saying(trainer: FakeTrainer, modes: Option<u8>) -> AntSim {
        let (machine, reset) = Machine::new(Duration::ZERO, &[0; 8], &[Wanted { role: SensorRole::Trainer, number: 0 }]);
        let mut stick = Stick {
            trainer,
            out: Vec::new(),
            sent: HashSet::new(),
            events: 0,
            accumulated: 0,
            pages: 0,
            capabilities: modes,
            names_after: 0,
            log: Arc::default(),
        };
        stick.take(reset);
        AntSim { machine, stick, now: Duration::ZERO, identity: None, next_id: 0 }
    }

    /// The trainer names itself (0x50) only after `pages` pages, as a real
    /// one does every ~16 s: what it can do comes first.
    pub fn naming_after(mut self, pages: u32) -> AntSim {
        self.stick.names_after = pages;
        self
    }

    /// What the stick was sent, from now on.
    pub fn log(&self) -> Arc<Mutex<StickLog>> {
        self.stick.log.clone()
    }

    /// Everything the stick has to say goes to the machine, and what the
    /// machine sends back to the stick, until both are quiet.
    fn settle(&mut self, now: Duration) {
        while !self.stick.out.is_empty() {
            for m in std::mem::take(&mut self.stick.out) {
                for reply in self.machine.handle(now, Input::Message(m)) {
                    self.stick.take(reply);
                }
            }
        }
    }
}

impl SensorLink for AntSim {
    fn identity(&self) -> Option<&Identity> {
        self.identity.as_ref()
    }

    fn poll(&mut self, now: Duration) -> Vec<LinkEvent> {
        self.now = now;
        self.settle(now);
        self.stick.hear(now);
        self.settle(now);
        // A control waiting behind one that timed out goes now.
        let replies = self.machine.handle(now, Input::Tick);
        replies.into_iter().for_each(|m| self.stick.take(m));
        self.settle(now);
        let events = self.machine.take_events(0);
        for e in &events {
            if let LinkEvent::Identified { identity, .. } = e {
                self.identity = Some(identity.clone());
            }
        }
        events
    }
}

impl TrainerLink for AntSim {
    fn use_profile(&mut self, profile: &'static TrainerProfile) {
        self.machine.use_profile(0, profile);
        self.stick.trainer.use_profile(profile);
    }

    fn send(&mut self, control: Control) -> ControlId {
        let id = ControlId(self.next_id);
        self.next_id += 1;
        for m in self.machine.send(self.now, 0, id, control) {
            self.stick.take(m);
        }
        id
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::trainer::erg::{Erg, ErgHandle};
    use crate::trainer::fake::FakeConfig;
    use crate::trainer::fit::SubSport;
    use crate::trainer::session::Session;

    fn secs(s: u64) -> Duration {
        Duration::from_secs(s)
    }

    fn ride(cfg: FakeConfig, target: u16, until: u64) -> (Session, ErgHandle) {
        ride_on(AntSim::new(FakeTrainer::new(cfg)), target, until)
    }

    fn ride_on(link: AntSim, target: u16, until: u64) -> (Session, ErgHandle) {
        let mut session = Session::new(Duration::ZERO, 0, SubSport::IndoorCycling, Box::new(link), None, None, None);
        let erg = ErgHandle::default();
        erg.set_target(Some(target));
        session.add_controller(Box::new(Erg::new(erg.clone())));
        for q in 1..=until * 4 {
            session.tick(Duration::from_millis(q * 250));
        }
        (session, erg)
    }

    fn held(session: &Session, from: usize, to: usize, target: u16) -> bool {
        let watts: Vec<u16> = session.seconds()[from..to].iter().filter_map(|s| s.trainer_watts).collect();
        !watts.is_empty() && watts.iter().all(|w| w.abs_diff(target) <= 15)
    }

    /// The Avanti over ANT+: it lets go of a target after ~18 s, so ERG's
    /// resends hold it; the stick is set up, the trainer named and its
    /// profile taken.
    #[test]
    fn erg_holds_an_avanti_through_the_stick() {
        let (session, erg) = ride(FakeConfig::elite_avanti(85), 180, 90);
        assert!(held(&session, 15, 90, 180), "{:?}", session.seconds()[15..25].iter().map(|s| s.trainer_watts).collect::<Vec<_>>());
        assert_eq!(session.identified_profile().map(|p| p.key), Some("elite-avanti"));
        assert_eq!(erg.view().map(|v| v.state), Some(crate::models::training::ErgState::Holding));
    }

    /// What a trainer says it can do, through the stick (#292): one that
    /// holds watts is asked once and held; one that cannot is never sent a
    /// target and the screen says so; one that never says is asked six
    /// times and held as before.
    #[test]
    fn a_trainer_says_through_the_stick_whether_it_holds_watts() {
        use crate::models::training::ErgState;
        // It names itself only after ~16 s: what it can do counts before.
        let ride_saying = |modes: Option<u8>| {
            let link = AntSim::saying(FakeTrainer::new(FakeConfig::elite_avanti(85)), modes).naming_after(63);
            let log = link.log();
            let (session, erg) = ride_on(link, 180, 60);
            let log = log.lock().unwrap();
            (session, erg.view().map(|v| v.state), log.asked, log.taken.clone())
        };
        let (session, state, asked, _) = ride_saying(Some(0x07));
        assert_eq!((state, asked, session.target_power()), (Some(ErgState::Holding), 1, Some(true)));
        assert_eq!(session.simulation(), Some(true), "and simulates a road");
        assert!(held(&session, 15, 60, 180));

        let (session, state, asked, taken) = ride_saying(Some(0x05));
        assert_eq!((state, asked, session.target_power()), (None, 1, Some(false)), "ridden free");
        assert!(!taken.iter().any(|c| matches!(c, Control::TargetPower(_))), "never a target: {taken:?}");

        let (session, state, asked, _) = ride_saying(None);
        assert_eq!((state, asked, session.target_power()), (Some(ErgState::Holding), 6, None));
        assert_eq!(session.simulation(), None);

        let (session, ..) = ride_saying(Some(0x03));
        assert_eq!((session.target_power(), session.simulation()), (Some(true), Some(false)), "watts but no road");

        // What it can do is taken at once, its profile once it is named.
        let link = AntSim::new(FakeTrainer::new(FakeConfig::elite_avanti(85))).naming_after(63);
        let mut session = Session::new(Duration::ZERO, 0, SubSport::IndoorCycling, Box::new(link), None, None, None);
        for q in 1..=5 * 4 {
            session.tick(Duration::from_millis(q * 250));
        }
        assert_eq!((session.target_power(), session.identified_profile().map(|p| p.key)), (Some(true), None));
        for q in 5 * 4..=30 * 4 {
            session.tick(Duration::from_millis(q * 250));
        }
        assert_eq!(session.identified_profile().map(|p| p.key), Some("elite-avanti"));
    }

    /// A drop: the stick reports it, the trainer comes back by itself, and
    /// the target goes again.
    #[test]
    fn a_drop_through_the_stick_is_lost_then_back_and_held_again() {
        let (session, _) = ride(FakeConfig::elite_avanti(85).with_drop(secs(40), secs(10)), 180, 100);
        assert!(held(&session, 15, 40, 180));
        assert!(held(&session, 60, 100, 180), "held again after the drop");
        assert!(session.seconds()[42..48].iter().all(|s| s.trainer_watts.is_none()), "nothing heard in the drop");
    }

    #[test]
    fn controls_through_the_stick_get_their_outcomes() {
        let mut cfg = FakeConfig::steady(85);
        cfg.lose_every_nth_control = Some(2);
        let mut link = AntSim::new(FakeTrainer::new(cfg));
        let mut seen = Vec::new();
        // Polls 4 a second for `secs` more.
        let mut q = 0u64;
        let mut ride = |link: &mut AntSim, secs: u64| {
            let mut out = Vec::new();
            for _ in 0..secs * 4 {
                q += 1;
                out.extend(link.poll(Duration::from_millis(q * 250)));
            }
            out
        };
        seen.extend(ride(&mut link, 3));
        assert!(seen.iter().any(|e| matches!(e, LinkEvent::Connected { .. })));
        assert!(link.identity().is_some_and(|i| i.ant_manufacturer == Some(86)));
        for control in [Control::TargetPower(200), Control::Resistance(30), Control::Release] {
            link.send(control);
            seen.extend(ride(&mut link, 2));
        }
        let outcomes: Vec<(Control, ControlOutcome)> = seen
            .iter()
            .filter_map(|e| match e {
                LinkEvent::Control { control, outcome, .. } => Some((*control, *outcome)),
                _ => None,
            })
            .collect();
        use ControlOutcome::*;
        assert_eq!(
            outcomes,
            vec![(Control::TargetPower(200), Acknowledged), (Control::Resistance(30), NotAcknowledged), (Control::Release, Acknowledged)]
        );
    }

    /// SIM through the stick: each control goes as its own FE-C page, and
    /// the trainer reads back the very values that were sent.
    #[test]
    fn sim_controls_reach_the_trainer_through_the_stick() {
        let mut link = AntSim::new(FakeTrainer::new(FakeConfig::elite_avanti(85)));
        let log = link.log();
        let mut q = 0u64;
        let mut ride = |link: &mut AntSim, secs: u64| {
            let mut out = Vec::new();
            for _ in 0..secs * 4 {
                q += 1;
                out.extend(link.poll(Duration::from_millis(q * 250)));
            }
            out
        };
        ride(&mut link, 3);
        let sent = [
            Control::Weight { rider_g: 80_000, bike_g: 9_000 },
            Control::Wind { cw_hundredths: 51 },
            Control::Grade { hundredths: 500, crr_e5: 400 },
            Control::Grade { hundredths: -300, crr_e5: 400 },
        ];
        let mut outcomes = Vec::new();
        for control in sent {
            link.send(control);
            outcomes.extend(ride(&mut link, 2).into_iter().filter_map(|e| match e {
                LinkEvent::Control { control, outcome, .. } => Some((control, outcome)),
                _ => None,
            }));
        }
        assert_eq!(log.lock().unwrap().taken, sent);
        assert_eq!(outcomes, sent.map(|c| (c, ControlOutcome::Acknowledged)));
    }
}
