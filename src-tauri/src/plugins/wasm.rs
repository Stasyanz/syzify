//! What a plugin's module does before any call (#392, ADR 0005).
//!
//! Extism instantiates a module on its first call, before that call's time
//! budget starts. A `start` section, or a start-up export a runtime calls on
//! instantiation, would run then — unbounded: no timer yet, and fuel does not
//! bound a bulk memory instruction (one unit whatever its size). So a module
//! that runs code at start-up is not run at all: neither an ordinary plugin
//! (`runtime::run_contribution`) nor a device plugin (`device`).

/// Exports a runtime calls on instantiation, before any call's timer: a
/// device plugin must not have them.
pub const START_UP_EXPORTS: [&str; 3] = ["__wasm_call_ctors", "_initialize", "hs_init"];

/// Read a module from disk, refusing one past the packages' cap (32 MiB)
/// before reading it. The error names no path.
pub fn read_module(path: &std::path::Path) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let cap = super::package::MAX_WASM;
    // One byte past the cap tells it is past, however the file grows meanwhile.
    let mut bytes = Vec::new();
    std::fs::File::open(path).and_then(|f| f.take(cap + 1).read_to_end(&mut bytes)).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > cap {
        return Err(format!("the module is past {cap} bytes"));
    }
    Ok(bytes)
}

/// Err for a module that runs code at start-up, or that is no module.
pub fn refuse_start_up(bytes: &[u8]) -> Result<(), String> {
    match runs_at_start_up(bytes)? {
        true => Err("its module runs code at start-up, outside its time budget".into()),
        false => Ok(()),
    }
}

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
pub fn runs_at_start_up(bytes: &[u8]) -> Result<bool, String> {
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

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A module of two functions: `spin` (2^32 steps of a loop: seconds, so
    /// a test whose check broke fails on its own timeout and its thread still
    /// ends, freeing what it holds) and `device_event` (answers nothing),
    /// exporting `device_event` and `extra` (naming spin), with a start
    /// section naming spin when `start`.
    pub fn module(extra: Option<&str>, start: bool) -> Vec<u8> {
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
        // spin: (local i32) loop { local = local + 1; br_if loop (local != 0) }
        m.extend([0x0a, 0x17, 0x02, 0x10, 0x01, 0x01, 0x7f, 0x03, 0x40, 0x20, 0x00, 0x41, 0x01, 0x6a, 0x22, 0x00, 0x0d, 0x00, 0x0b, 0x0b]);
        m.extend([0x04, 0x00, 0x41, 0x00, 0x0b]);
        m
    }

    /// The names themselves, written out apart from the constant: a typo in
    /// it (`hs_init_`) would let a start-up export through.
    #[test]
    fn every_start_up_export_extism_calls_is_refused() {
        for name in ["__wasm_call_ctors", "_initialize", "hs_init"] {
            assert_eq!(runs_at_start_up(&module(Some(name), false)), Ok(true), "{name}");
            assert!(refuse_start_up(&module(Some(name), false)).unwrap_err().contains("runs code at start-up"));
        }
        assert_eq!(START_UP_EXPORTS.len(), 3);
        assert_eq!(refuse_start_up(&module(None, false)), Ok(()));
        assert_eq!(refuse_start_up(b"nope"), Err("not a binary wasm module".into()));
    }

    #[test]
    fn a_module_past_the_cap_is_not_read() {
        let dir = crate::test_support::ScratchDir::new("wasm_cap");
        let path = dir.join("big.wasm");
        let f = std::fs::File::create(&path).unwrap();
        f.set_len(crate::plugins::package::MAX_WASM + 1).unwrap();
        assert!(read_module(&path).unwrap_err().contains("past"));
        f.set_len(crate::plugins::package::MAX_WASM).unwrap();
        assert_eq!(read_module(&path).unwrap().len() as u64, crate::plugins::package::MAX_WASM);
        assert!(read_module(&dir.join("none.wasm")).is_err());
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
}
