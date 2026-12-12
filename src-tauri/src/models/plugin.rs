use serde::{Deserialize, Serialize};

/// A plugin manifest (`plugin.json`). This is the authoring format written by
/// plugin developers, so it uses camelCase like the rest of the JS ecosystem.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    /// Minimum host app version required, e.g. "0.26.0". `None` = any.
    #[serde(default)]
    pub min_app_version: Option<String>,
    /// WASM module filename relative to the manifest, e.g. "plugin.wasm".
    /// Absent for manifest-only entries (e.g. phase-1 examples without code).
    #[serde(default)]
    pub entry: Option<String>,
    /// Author's Ed25519 public key (hex). Present in signed `.syzify-ext`
    /// packages; absent for unsigned dev sideloads.
    #[serde(default)]
    pub public_key: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    /// Contribution points the plugin hooks into, e.g. "dashboard.widget".
    #[serde(default)]
    pub contributes: Vec<String>,
    /// Capabilities requested, e.g. "read:activities", "net:host=api.example.com".
    #[serde(default)]
    pub permissions: Vec<String>,
}

impl PluginManifest {
    /// Parse and validate a manifest from raw JSON, checking required fields and
    /// host-version compatibility. `app_version` is the current app version.
    pub fn parse_and_validate(json: &str, app_version: &str) -> Result<PluginManifest, String> {
        let manifest: PluginManifest =
            serde_json::from_str(json).map_err(|e| format!("Invalid manifest JSON: {e}"))?;

        validate_id(&manifest.id)?;
        if manifest.name.trim().is_empty() {
            return Err("Manifest is missing a name".to_string());
        }
        if manifest.version.trim().is_empty() {
            return Err("Manifest is missing a version".to_string());
        }
        if let Some(entry) = &manifest.entry {
            validate_entry(entry)?;
        }
        for host in manifest.network_hosts() {
            validate_net_host(&host)?;
        }
        manifest.validate_devices()?;
        if let Some(min) = &manifest.min_app_version {
            if !version_at_least(app_version, min) {
                return Err(format!(
                    "Plugin requires app version {min} or newer (current: {app_version})"
                ));
            }
        }
        Ok(manifest)
    }

    /// Parsed capabilities requested by this manifest.
    pub fn parsed_permissions(&self) -> Vec<Permission> {
        self.permissions.iter().map(|p| Permission::parse(p)).collect()
    }

    /// The rules of a device plugin (ADR 0005): each `ble:service=` is a
    /// Bluetooth UUID and none of the services the app speaks itself or that
    /// identify a device; and a plugin that talks to a device has no network,
    /// so what the device sends never leaves the machine through it. Run at
    /// install, and again on the stored manifest before a plugin runs.
    pub fn validate_devices(&self) -> Result<(), String> {
        let mut ble = false;
        for raw in &self.permissions {
            if let Some(service) = raw.trim().strip_prefix(BLE_SERVICE) {
                validate_ble_service(service)?;
                ble = true;
            }
        }
        if ble && !self.network_hosts().is_empty() {
            return Err("A plugin that talks to a Bluetooth device cannot have network access: \
                        drop its net:host= permissions or its ble:service= ones"
                .to_string());
        }
        Ok(())
    }

    /// Hostnames this plugin wants to reach over the network, for disclosure.
    pub fn network_hosts(&self) -> Vec<String> {
        self.parsed_permissions()
            .into_iter()
            .filter_map(|p| match p {
                Permission::Net { host } => Some(host),
                _ => None,
            })
            .collect()
    }
}

/// Validate a plugin id so it is safe to use as a single path segment under
/// `vault/plugins/`. Reverse-DNS style: lowercase alphanumerics plus `.`, `-`,
/// `_`, no path separators, no `..`, no absolute/NUL tricks.
pub fn validate_id(id: &str) -> Result<(), String> {
    let bytes = id.as_bytes();
    let valid = !id.is_empty()
        && id.len() <= 128
        && !id.contains("..")
        && bytes[0].is_ascii_alphanumeric()
        && bytes[bytes.len() - 1].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-' | b'_'));
    if valid {
        Ok(())
    } else {
        Err(format!(
            "invalid plugin id {id:?}: use lowercase a-z, 0-9, '.', '-', '_' (reverse-DNS); \
             no path separators, no '..'"
        ))
    }
}

/// Validate a `net:host=` host: a plain lowercase hostname only — no wildcard
/// (`*` would mean the whole internet), no scheme, path, port or userinfo.
pub fn validate_net_host(host: &str) -> Result<(), String> {
    let labels: Vec<&str> = host.split('.').collect();
    let ok = !host.is_empty()
        && host.len() <= 253
        && host.contains('.')
        && !host.contains("..")
        && !host.starts_with('.')
        && !host.ends_with('.')
        && host
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-'))
        // The TLD must start with a letter — rejects IP literals like 127.0.0.1
        // and 169.254.169.254 (link-local metadata).
        && labels
            .last()
            .is_some_and(|tld| tld.starts_with(|c: char| c.is_ascii_alphabetic()))
        // Reject punycode/IDN (homograph risk) — keep hosts human-verifiable.
        && !labels.iter().any(|l| l.starts_with("xn--"));
    if ok {
        Ok(())
    } else {
        Err(format!(
            "invalid net host {host:?}: use a plain hostname like api.example.com \
             (no '*', scheme, path, port, IP literal, punycode or '..')"
        ))
    }
}

/// The prefix of a device plugin's Bluetooth service permission.
pub const BLE_SERVICE: &str = "ble:service=";

/// The Bluetooth base UUID: a 16- or 32-bit service is `xxxxxxxx` + this.
const BLE_BASE: &str = "-0000-1000-8000-00805f9b34fb";

/// The services a plugin can never claim (ADR 0005), in any spelling:
/// - the ones the app speaks to trainers and sensors itself;
/// - the ones that identify any device;
/// - User Data (the rider's weight, height, age);
/// - firmware updates (Nordic's DFU, secure and legacy): a plugin has no
///   business flashing a device.
pub const RESERVED_BLE_SERVICES: [(&str, &str); 17] = [
    ("1826", "Fitness Machine"),
    ("1818", "Cycling Power"),
    ("180d", "Heart Rate"),
    ("1816", "Cycling Speed and Cadence"),
    ("1814", "Running Speed and Cadence"),
    ("1800", "Generic Access"),
    ("1801", "Generic Attribute"),
    ("180a", "Device Information"),
    ("180f", "Battery"),
    ("181c", "User Data"),
    ("fe59", "Firmware update (DFU)"),
    ("00001530-1212-efde-1523-785feabcd123", "Firmware update (legacy DFU)"),
    ("f000ffc0-0451-4000-b000-000000000000", "Firmware update (TI OAD)"),
    ("1d14d6ee-fd63-4fa1-bfa4-8f47b42119f0", "Firmware update (Silicon Labs OTA)"),
    ("fef5", "Firmware update (Dialog SUOTA)"),
    ("00060000-f8ce-11e4-abf4-0002a5d5c51b", "Firmware update (Infineon OTA)"),
    ("8d53dc1d-1db7-4cd3-868b-8a527460aa84", "Firmware update (MCUmgr SMP)"),
];

/// A Bluetooth UUID as one spelling: the full 128 bits, lowercase, dashed.
/// Takes a 16-bit (`180d`, `0x180D`), a 32-bit, or a 128-bit one, with or
/// without dashes; None for anything else. The same service spelt two ways
/// is then one service — for the reserved list, and for consent.
pub fn canonical_ble_uuid(raw: &str) -> Option<String> {
    let s = raw.trim().to_ascii_lowercase();
    let s = s.strip_prefix("0x").unwrap_or(&s);
    let hex = |t: &str| !t.is_empty() && t.bytes().all(|b| b.is_ascii_hexdigit());
    match s.len() {
        4 | 8 if hex(s) => Some(format!("{s:0>8}{BLE_BASE}")),
        32 if hex(s) => Some(format!("{}-{}-{}-{}-{}", &s[..8], &s[8..12], &s[12..16], &s[16..20], &s[20..])),
        36 => {
            let parts: Vec<&str> = s.split('-').collect();
            let lens: Vec<usize> = parts.iter().map(|p| p.len()).collect();
            (lens == [8, 4, 4, 4, 12] && parts.iter().all(|p| hex(p))).then(|| s.to_string())
        }
        _ => None,
    }
}

/// Validate a `ble:service=` service: a Bluetooth UUID, and none of
/// [`RESERVED_BLE_SERVICES`] in any spelling.
pub fn validate_ble_service(raw: &str) -> Result<(), String> {
    let uuid = canonical_ble_uuid(raw)
        .ok_or_else(|| format!("invalid Bluetooth service {raw:?}: use a 16-bit (180d) or 128-bit UUID"))?;
    match RESERVED_BLE_SERVICES.iter().find(|(reserved, _)| canonical_ble_uuid(reserved).as_deref() == Some(uuid.as_str())) {
        Some((_, name)) => Err(format!(
            "Bluetooth service {raw:?} ({name}) is the app's own: a plugin cannot talk to it"
        )),
        None => Ok(()),
    }
}

/// Validate that a manifest `entry` is a plain filename (a single path
/// component), so it can't escape the plugin's vault directory.
pub fn validate_entry(entry: &str) -> Result<(), String> {
    use std::path::{Component, Path};
    let mut components = Path::new(entry).components();
    let single_normal = matches!(components.next(), Some(Component::Normal(_)))
        && components.next().is_none()
        && !entry.contains("..");
    if single_normal {
        Ok(())
    } else {
        Err(format!("invalid plugin entry {entry:?}: must be a plain filename"))
    }
}

/// A capability requested by a plugin. `Unknown` preserves forward-compat:
/// a permission this app version doesn't recognize is kept verbatim rather
/// than dropped, so it can still be shown to the user and stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Permission {
    ReadActivities,
    ReadTrackpoints,
    ReadHrv,
    ReadLaps,
    ReadDashboard,
    /// Access to the plugin's own isolated storage.
    DataOwn,
    /// The plugin's secrets (a sync plugin's tokens): `host_secret_set/get`,
    /// sealed under the vault key when encryption is on, disclosed as
    /// "stores secrets" either way.
    DataSecret,
    /// Import files into the vault through the app's own pipeline
    /// (`host_import_file`) — what a sync plugin needs to land activities
    /// and monitoring it fetched.
    ImportFiles,
    /// Put activities on gear (`host_set_activity_gear`) — a sync plugin
    /// carrying the gear a service assigned over. Reading the registry is
    /// `read:activities` (`host_query gear`): gear is activity metadata.
    GearWrite,
    /// The user's local date, time and UTC offset (`host_local_now`) — what
    /// a sync needs for "today", and a hint of where the user lives. The UTC
    /// time (`host_now`) needs no permission.
    ReadTimezone,
    /// Which days of all-day monitoring are in the vault and whether each
    /// night is complete (`host_query monitoring`) — what a wellness sync
    /// needs to skip what it has. Not the heart rate, stress or steps.
    ReadMonitoring,
    /// Network access to a specific host.
    Net { host: String },
    /// Talk to Bluetooth devices that offer this service, during a ride
    /// (ADR 0005, #385): the UUID in its full 128-bit spelling, so one
    /// service written two ways is one permission. A manifest naming a
    /// reserved service does not install.
    BleService { uuid: String },
    /// Send inputs to a ride under way (a shift of the virtual gears).
    RideInput,
    Unknown(String),
}

impl Permission {
    pub fn parse(raw: &str) -> Permission {
        let raw = raw.trim();
        if let Some(host) = raw.strip_prefix("net:host=") {
            return Permission::Net { host: host.to_string() };
        }
        if let Some(uuid) = raw.strip_prefix(BLE_SERVICE).and_then(canonical_ble_uuid) {
            return Permission::BleService { uuid };
        }
        match raw {
            "read:activities" => Permission::ReadActivities,
            "read:trackpoints" => Permission::ReadTrackpoints,
            "read:hrv" => Permission::ReadHrv,
            "read:laps" => Permission::ReadLaps,
            "read:dashboard" => Permission::ReadDashboard,
            "data:own" => Permission::DataOwn,
            "data:secret" => Permission::DataSecret,
            "import:files" => Permission::ImportFiles,
            "gear:write" => Permission::GearWrite,
            "read:timezone" => Permission::ReadTimezone,
            "read:monitoring" => Permission::ReadMonitoring,
            "ride:input" => Permission::RideInput,
            other => Permission::Unknown(other.to_string()),
        }
    }

    /// Whether Syzify knew this permission before 0.15.0 — what a plugin
    /// turned on before the app kept a record of it is taken to hold
    /// (`plugins::consent`, #340). No wildcard: a new permission must say,
    /// and the answer is always `false` — a plugin with no record keeps
    /// being held against this list for as long as it stays on.
    pub fn known_before_0_15(&self) -> bool {
        match self {
            Permission::ReadActivities
            | Permission::ReadTrackpoints
            | Permission::ReadHrv
            | Permission::ReadLaps
            | Permission::ReadDashboard
            | Permission::DataOwn
            | Permission::DataSecret
            | Permission::ImportFiles
            | Permission::GearWrite
            | Permission::Net { .. } => true,
            Permission::ReadTimezone
            | Permission::ReadMonitoring
            | Permission::BleService { .. }
            | Permission::RideInput
            | Permission::Unknown(_) => false,
        }
    }
}

/// Compare two `major.minor.patch` strings; returns true if `have >= want`.
/// Missing/garbled segments are treated as 0, so it degrades gracefully.
fn version_at_least(have: &str, want: &str) -> bool {
    parse_semver(have) >= parse_semver(want)
}

fn parse_semver(v: &str) -> (u32, u32, u32) {
    // Tolerate a leading "v" and non-numeric suffixes ("1.2.3-rc1", "1.2.x"):
    // take the leading digits of each of the first three dot/dash-separated parts.
    let mut parts = v
        .trim()
        .trim_start_matches(['v', 'V'])
        .split(['.', '-', '+'])
        .map(|s| {
            s.chars()
                .take_while(|c| c.is_ascii_digit())
                .collect::<String>()
                .parse::<u32>()
                .unwrap_or(0)
        });
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

/// A plugin record as stored in the `plugin` registry table.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Plugin {
    pub id: String,
    pub name: String,
    pub version: String,
    pub author: Option<String>,
    pub description: Option<String>,
    pub enabled: bool,
    /// Installed from a signature-verified `.syzify-ext` package.
    pub signed: bool,
    pub manifest: String,
    pub source: String,
    pub installed_at: String,
    pub updated_at: String,
}

/// What the frontend sees for a registered plugin. Uses snake_case like the
/// rest of the app's IPC contract (distinct from the camelCase manifest format).
#[derive(Debug, Clone, Serialize)]
pub struct PluginInfo {
    pub id: String,
    pub name: String,
    pub version: String,
    pub author: Option<String>,
    pub description: Option<String>,
    pub enabled: bool,
    pub contributes: Vec<String>,
    pub permissions: Vec<String>,
    pub network_hosts: Vec<String>,
    /// True when installed from a signature-verified `.syzify-ext` package.
    /// NOTE: this means the package was self-signed by the author key below and
    /// not tampered with — it is integrity, not vetted authorship.
    pub signed: bool,
    /// Short fingerprint (first 16 hex chars) of the author's public key, if any.
    pub key_fingerprint: Option<String>,
    pub source: String,
    pub installed_at: String,
    /// Permissions the plugin is not turned on with: what an update added
    /// (#336), or what this version of the app learnt since (#340). It is
    /// off until the user turns it on, and then this is empty.
    pub new_permissions: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    const HR: &str = "0000180d-0000-1000-8000-00805f9b34fb";
    const VENDOR: &str = "00000001-19ca-4651-86e5-fa29dcdd09d1";

    /// One service, many spellings: one UUID (#385).
    #[test]
    fn a_bluetooth_service_has_one_spelling() {
        for raw in ["180d", "180D", "0x180D", " 0X180d ", "0000180d", "0000180D-0000-1000-8000-00805F9B34FB", "0000180d00001000800000805f9b34fb"] {
            assert_eq!(canonical_ble_uuid(raw).as_deref(), Some(HR), "{raw:?}");
        }
        assert_eq!(canonical_ble_uuid("00000001-19CA-4651-86E5-FA29DCDD09D1").as_deref(), Some(VENDOR));
        for bad in [
            "",
            "0x",
            "18",
            "180",
            "180g",
            "0000180d-0000-1000-8000-00805f9b34f",
            "0000180d-00001000-8000-00805f9b34fb0",
            "0000180d-0000-1000-8000-00805f9b34fg",
            "0000180d00001000800000805f9b34fbb",
            "zzzz",
        ] {
            assert_eq!(canonical_ble_uuid(bad), None, "{bad:?}");
        }
    }

    /// The services the app speaks itself, or that identify a device, are
    /// never a plugin's, however they are spelt (ADR 0005).
    #[test]
    fn a_reserved_service_is_refused_in_any_spelling() {
        for (reserved, name) in RESERVED_BLE_SERVICES {
            let full = canonical_ble_uuid(reserved).unwrap();
            let mut spellings = vec![reserved.to_string(), full.to_uppercase(), full.replace('-', "")];
            if reserved.len() == 4 {
                spellings.extend([format!("0x{}", reserved.to_uppercase()), format!("0000{reserved}")]);
            }
            for raw in spellings {
                let err = validate_ble_service(&raw).unwrap_err();
                assert!(err.contains(name) && err.contains("the app's own"), "{raw}: {err}");
            }
        }
        // The list itself, written out apart from the table: a typo in the
        // table (181d for User Data) would let a real service through.
        let expected = [
            ("1826", "Fitness Machine"),
            ("1818", "Cycling Power"),
            ("180d", "Heart Rate"),
            ("1816", "Cycling Speed and Cadence"),
            ("1814", "Running Speed and Cadence"),
            ("1800", "Generic Access"),
            ("1801", "Generic Attribute"),
            ("180a", "Device Information"),
            ("180f", "Battery"),
            ("181c", "User Data"),
            ("fe59", "Firmware update (DFU)"),
            ("00001530-1212-efde-1523-785feabcd123", "Firmware update (legacy DFU)"),
            ("f000ffc0-0451-4000-b000-000000000000", "Firmware update (TI OAD)"),
            ("1d14d6ee-fd63-4fa1-bfa4-8f47b42119f0", "Firmware update (Silicon Labs OTA)"),
            ("fef5", "Firmware update (Dialog SUOTA)"),
            ("00060000-f8ce-11e4-abf4-0002a5d5c51b", "Firmware update (Infineon OTA)"),
            ("8d53dc1d-1db7-4cd3-868b-8a527460aa84", "Firmware update (MCUmgr SMP)"),
        ];
        assert_eq!(RESERVED_BLE_SERVICES.len(), expected.len());
        for (uuid, name) in expected {
            let err = validate_ble_service(uuid).unwrap_err();
            assert!(err.contains(&format!("({name})")), "{uuid}: {err}");
        }
        // Next to a reserved one, a vendor service on the base is another.
        assert_eq!(validate_ble_service("00001530-1212-efde-1523-785feabcd124"), Ok(()));
        // An OTA service's own characteristics' base is not the service.
        assert_eq!(validate_ble_service("f000ffc1-0451-4000-b000-000000000000"), Ok(()));
        // Spelt otherwise, still refused.
        assert!(validate_ble_service("F000FFC004514000B000000000000000").is_err());
        assert!(validate_ble_service("0xFEF5").is_err());
        assert_eq!(validate_ble_service(VENDOR), Ok(()));
        assert_eq!(validate_ble_service("fff0"), Ok(()));
        assert!(validate_ble_service("ftms").unwrap_err().contains("invalid Bluetooth service"));
    }

    fn manifest_with(permissions: &str) -> String {
        format!(r#"{{"id":"com.x","name":"X","version":"1.0.0","permissions":[{permissions}]}}"#)
    }

    /// A device plugin's manifest: its services valid and not reserved, and
    /// no network with them.
    #[test]
    fn a_device_plugin_installs_only_without_the_network_and_reserved_services() {
        let ok = |p: &str| PluginManifest::parse_and_validate(&manifest_with(p), "1.0.0");
        assert!(ok(&format!(r#""ble:service={VENDOR}","ride:input""#)).is_ok());
        assert!(ok(r#""net:host=api.example.com","ride:input""#).is_ok(), "the network alone is no device");
        let reserved = ok(r#""ble:service=0x1826","ride:input""#).unwrap_err();
        assert!(reserved.contains("Fitness Machine"), "{reserved}");
        let spelt = ok(r#"" ble:service=00001818-0000-1000-8000-00805f9b34fb ""#).unwrap_err();
        assert!(spelt.contains("Cycling Power"), "{spelt}");
        assert!(ok(r#""ble:service=nope""#).unwrap_err().contains("invalid Bluetooth service"));
        let both = ok(&format!(r#""ble:service={VENDOR}","net:host=api.example.com""#)).unwrap_err();
        assert!(both.contains("cannot have network access"), "{both}");
        // The rule stands on a parsed manifest too (the stored one, re-checked).
        let m: PluginManifest = serde_json::from_str(&manifest_with(&format!(r#""net:host=a.example.com","ble:service={VENDOR}""#))).unwrap();
        assert!(m.validate_devices().is_err());
    }

    /// The device permissions parse; a service spelt two ways is one
    /// permission, an invalid one grants nothing; none were known before 0.15.
    #[test]
    fn the_device_permissions_parse_and_are_new() {
        assert_eq!(Permission::parse("ble:service=0xFFF0"), Permission::BleService { uuid: "0000fff0-0000-1000-8000-00805f9b34fb".into() });
        assert_eq!(Permission::parse(" ble:service=fff0 "), Permission::parse("ble:service=0000FFF0-0000-1000-8000-00805F9B34FB"));
        assert_eq!(Permission::parse("ble:service=what"), Permission::Unknown("ble:service=what".into()));
        assert_eq!(Permission::parse("ride:input"), Permission::RideInput);
        assert!(!Permission::parse("ble:service=fff0").known_before_0_15());
        assert!(!Permission::RideInput.known_before_0_15());
    }

    #[test]
    fn parses_known_permissions() {
        assert_eq!(Permission::parse("read:activities"), Permission::ReadActivities);
        assert_eq!(Permission::parse("data:own"), Permission::DataOwn);
        assert_eq!(Permission::parse("data:secret"), Permission::DataSecret);
        assert_eq!(Permission::parse("import:files"), Permission::ImportFiles);
        assert_eq!(Permission::parse("gear:write"), Permission::GearWrite);
        assert_eq!(Permission::parse("read:timezone"), Permission::ReadTimezone);
        assert_eq!(Permission::parse("read:monitoring"), Permission::ReadMonitoring);
        assert_eq!(
            Permission::parse("net:host=api.open-meteo.com"),
            Permission::Net { host: "api.open-meteo.com".to_string() }
        );
    }

    #[test]
    fn unknown_permission_is_preserved() {
        assert_eq!(
            Permission::parse("read:future-thing"),
            Permission::Unknown("read:future-thing".to_string())
        );
    }

    /// What 0.15.0 learnt, and what no app knew, are not taken as agreed to
    /// for a plugin turned on before the record (#340).
    #[test]
    fn only_what_apps_before_0_15_knew_is_known_before_0_15() {
        for p in ["read:timezone", "read:monitoring", "read:future-thing"] {
            assert!(!Permission::parse(p).known_before_0_15(), "{p}");
        }
        for p in ["read:activities", "data:secret", "import:files", "gear:write", "net:host=a.example.com"] {
            assert!(Permission::parse(p).known_before_0_15(), "{p}");
        }
    }

    #[test]
    fn version_comparison() {
        assert!(version_at_least("0.26.0", "0.26.0"));
        assert!(version_at_least("0.27.1", "0.26.0"));
        assert!(version_at_least("1.0.0", "0.26.0"));
        assert!(!version_at_least("0.25.0", "0.26.0"));
        assert!(!version_at_least("0.26.0", "0.26.1"));
        // Tolerates a leading 'v' and pre-release/non-numeric suffixes.
        assert!(version_at_least("v1.2.3", "1.2.3"));
        assert!(version_at_least("1.2.3-rc1", "1.2.0"));
        assert!(!version_at_least("1.2.x", "1.2.1"));
    }

    #[test]
    fn parse_rejects_missing_id() {
        let json = r#"{"id":"","name":"X","version":"1.0.0"}"#;
        assert!(PluginManifest::parse_and_validate(json, "0.25.0").is_err());
    }

    #[test]
    fn validate_id_rejects_path_traversal() {
        for bad in ["../evil", "..", "a/b", "a\\b", "/abs", "C:/x", "a\0b", ".lead", "trail.", "Up"] {
            assert!(validate_id(bad).is_err(), "{bad:?} should be rejected");
        }
        for good in ["com.acme.sleep", "a", "x1.y-2_z"] {
            assert!(validate_id(good).is_ok(), "{good:?} should be accepted");
        }
    }

    #[test]
    fn validate_net_host_rejects_wildcards_and_urls() {
        for bad in ["*", "*.example.com", "http://x.com", "x.com/path", "x.com:8080", "", "localhost", "..", ".x.com", "127.0.0.1", "169.254.169.254", "10.0.0.5", "xn--80ak6aa92e.com"] {
            assert!(validate_net_host(bad).is_err(), "{bad:?} should be rejected");
        }
        for good in ["api.open-meteo.com", "a.b.c", "x1-2.example.com"] {
            assert!(validate_net_host(good).is_ok(), "{good:?} should be accepted");
        }
    }

    #[test]
    fn parse_rejects_wildcard_net_host() {
        let json = r#"{"id":"com.x","name":"X","version":"1.0.0","permissions":["net:host=*"]}"#;
        assert!(PluginManifest::parse_and_validate(json, "0.25.0").is_err());
    }

    #[test]
    fn parse_rejects_traversal_id_and_entry() {
        let bad_id = r#"{"id":"../../etc/x","name":"X","version":"1.0.0"}"#;
        assert!(PluginManifest::parse_and_validate(bad_id, "0.25.0").is_err());

        let bad_entry =
            r#"{"id":"com.x","name":"X","version":"1.0.0","entry":"../../../etc/cron.d/x"}"#;
        assert!(PluginManifest::parse_and_validate(bad_entry, "0.25.0").is_err());

        let abs_entry = r#"{"id":"com.x","name":"X","version":"1.0.0","entry":"/etc/passwd"}"#;
        assert!(PluginManifest::parse_and_validate(abs_entry, "0.25.0").is_err());

        let ok = r#"{"id":"com.x","name":"X","version":"1.0.0","entry":"plugin.wasm"}"#;
        assert!(PluginManifest::parse_and_validate(ok, "0.25.0").is_ok());
    }

    #[test]
    fn parse_rejects_incompatible_app_version() {
        let json = r#"{"id":"com.x","name":"X","version":"1.0.0","minAppVersion":"9.9.9"}"#;
        let err = PluginManifest::parse_and_validate(json, "0.25.0").unwrap_err();
        assert!(err.contains("requires app version"));
    }

    #[test]
    fn parse_accepts_valid_manifest_and_extracts_hosts() {
        let json = r#"{
            "id":"com.acme.smart-route","name":"Smart Route","version":"1.2.0",
            "minAppVersion":"0.25.0",
            "contributes":["route.planner","map.overlay"],
            "permissions":["read:activities","net:host=api.open-meteo.com"]
        }"#;
        let m = PluginManifest::parse_and_validate(json, "0.25.0").unwrap();
        assert_eq!(m.id, "com.acme.smart-route");
        assert_eq!(m.contributes.len(), 2);
        assert_eq!(m.network_hosts(), vec!["api.open-meteo.com".to_string()]);
    }
}
