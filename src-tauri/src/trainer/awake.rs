//! Keeping the machine awake through a ride, with the system's own tool
//! held for as long as the ride runs: macOS's `caffeinate` (no sleep, the
//! display on), Linux's `systemd-inhibit` (no suspend; whether the screen
//! stays on is the desktop's own business, and not every desktop asks
//! logind). Either ends with this process, so a crash never leaves the
//! machine unable to sleep. No new dependency; elsewhere, or where the
//! tool is missing, this does nothing.

use std::process::{Child, Command, Stdio};

/// Held while riding; dropping it lets the machine sleep again.
pub struct KeepAwake {
    child: Child,
}

/// The system's tool, where it has one.
fn tool() -> Option<Command> {
    #[cfg(target_os = "macos")]
    {
        // -i: no idle sleep; -d: the display stays on (the workout screen
        // is being watched); -w: for as long as this process lives.
        let mut tool = Command::new("/usr/bin/caffeinate");
        tool.args(["-i", "-d", "-w", &std::process::id().to_string()]);
        Some(tool)
    }
    #[cfg(target_os = "linux")]
    {
        // logind holds the lock for as long as the command given runs, and
        // `cat` runs for as long as the pipe it reads is open: this process
        // holds its other end (see `hold`). sleep: no suspend; idle: no
        // idle action of logind's, which is also what the desktops that ask
        // logind (not GNOME) blank the screen by.
        let mut tool = Command::new("systemd-inhibit");
        tool.args(["--what=idle:sleep", "--who=Syzify", "--why=A ride is under way", "cat"]);
        Some(tool)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        None
    }
}

/// Runs the tool on a pipe only this process holds the other end of.
fn hold(mut tool: Command) -> Option<KeepAwake> {
    tool.stdin(Stdio::piped()).stdout(Stdio::null()).spawn().ok().map(|child| KeepAwake { child })
}

impl KeepAwake {
    /// None when there is no tool on this system or it could not be
    /// started. A tool that started and was refused (logind refuses a
    /// session that is not at the seat) is held all the same, and holds
    /// nothing. Either way the ride goes on, and a sleeping machine is
    /// still saved by the journal.
    pub fn start() -> Option<KeepAwake> {
        tool().and_then(hold)
    }
}

impl Drop for KeepAwake {
    fn drop(&mut self) {
        // The tool is stopped; what it ran on the pipe ends by itself when
        // `wait` closes this end of it.
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Signal 0 to a pid fails once the child was reaped.
    #[cfg(unix)]
    fn alive(pid: u32) -> bool {
        Command::new("/bin/kill").args(["-0", &pid.to_string()]).status().map(|s| s.success()).unwrap_or(true)
    }

    #[cfg(unix)]
    #[test]
    fn it_holds_a_tool_and_lets_go_when_dropped() {
        let awake = hold(Command::new("cat")).expect("cat");
        let pid = awake.child.id();
        assert!(alive(pid), "running");
        drop(awake);
        assert!(!alive(pid), "gone");
        assert!(hold(Command::new("/no/such/tool")).is_none(), "a tool that is not there holds nothing");
    }

    /// A tool that does not read the pipe (caffeinate) would be waited for
    /// for ever, were it not stopped.
    #[cfg(unix)]
    #[test]
    fn a_tool_that_would_run_on_is_stopped() {
        let mut tool = Command::new("sleep");
        tool.arg("600");
        let awake = hold(tool).expect("sleep");
        let pid = awake.child.id();
        let (done, dropped) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            drop(awake);
            let _ = done.send(());
        });
        assert!(dropped.recv_timeout(std::time::Duration::from_secs(5)).is_ok(), "let go at once");
        assert!(!alive(pid), "gone");
    }

    #[test]
    fn the_tool_is_the_systems_own() {
        let named = tool().map(|t| t.get_program().to_string_lossy().into_owned());
        #[cfg(target_os = "macos")]
        const EXPECTED: Option<&str> = Some("/usr/bin/caffeinate");
        #[cfg(target_os = "linux")]
        const EXPECTED: Option<&str> = Some("systemd-inhibit");
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        const EXPECTED: Option<&str> = None;
        assert_eq!(named.as_deref(), EXPECTED);
        // Linux's holds for as long as the pipe is open.
        #[cfg(target_os = "linux")]
        assert_eq!(tool().unwrap().get_args().last().and_then(|a| a.to_str()), Some("cat"));
        // macOS always has its tool; a Linux without systemd has none, and
        // rides all the same.
        let awake = KeepAwake::start();
        #[cfg(target_os = "macos")]
        assert!(awake.is_some());
        drop(awake);
    }
}
