# Syzify plugins — the Host SDK

Plugins extend Syzify locally. A plugin is a `plugin.json` manifest plus a
**WASM** module that runs in a memory-isolated Extism (wasmtime) sandbox in the
Rust backend, calling capability-gated host functions and returning declarative
views the app renders. This directory holds the reference plugins; each is
sideloadable as it is.

> **What exists today:** the registry (install a signed `.syzify-ext` or sideload
> a `plugin.json`, enable, disable, uninstall; Settings → Plugins), the runtime,
> the contribution points `dashboard.widget`, `activity.detail.panel`,
> `route.planner` and `sync.source`, and the host functions below: data queries,
> a private store, secret storage, brokered network (`host_http` — declared
> `net:host=` hosts checked on every redirect hop, a cookie jar per call), and
> file import through the app's own pipeline (`host_import_file`, zips included).
> A sync plugin — sign in, fetch, import, round by round — is buildable with
> nothing else; the Garmin Connect plugin is. What is not there yet is marked
> below.

## Install one

Settings → **Plugins** → **Install plugin** → pick either:
- a signed **`.syzify-ext`** package — its Ed25519 signature is verified (integrity) and
  it shows a neutral **Self-signed · <fingerprint>** badge. The signature proves the
  package wasn't tampered with and pins the author key; it is **not** vetted authorship.
  Replacing it requires the same author key (trust-on-first-use) — uninstall first to
  switch authors;
- a bare **`plugin.json`** — an **Unsigned** dev sideload (no integrity check).

Switching an installed plugin between unsigned and signed, or to a different author key,
is refused — uninstall the existing one first.

A freshly installed plugin is **disabled** — review its requested access first, then enable it.

## Packaging & signing

Use the bundled tool to produce a `.syzify-ext` from a plugin directory
(`plugin.json` + its wasm). Compiled binaries are **not committed** — build
the example's `plugin.wasm` first (see the build steps below):

```sh
cargo run --manifest-path tools/pack-plugin/Cargo.toml -- examples/plugins/smart-route
```

It generates a signing key on first run (`signing-key.hex` — **keep it secret, never
commit**), embeds the matching `publicKey` into the packaged manifest, signs
`sha256(manifest) ++ sha256(wasm)`, and writes `<id>.syzify-ext`. Reuse the same key on
later releases so upgrades pass the same-author check.

## Manifest fields

| Field | Required | Notes |
|---|---|---|
| `id` | yes | Reverse-DNS identifier, e.g. `com.acme.sleep`. Unique; reinstalling upgrades in place. |
| `name` | yes | Display name. |
| `version` | yes | `major.minor.patch`. |
| `entry` | no | WASM module filename next to the manifest (e.g. `plugin.wasm`). Required to run code; omit for manifest-only entries. |
| `publicKey` | auto | Author's Ed25519 public key (hex). Injected by the packaging tool; do not set by hand. |
| `minAppVersion` | no | Minimum Syzify version; install is rejected below it. |
| `author` | no | |
| `description` | no | Shown in the plugin list. |
| `contributes` | no | Contribution points the plugin hooks into. |
| `permissions` | no | Capabilities requested (see below). |

The manifest uses **camelCase** (familiar to JS authors); the app's own IPC stays snake_case.

## Contribution points

Rendered today — the export is the point with dots replaced by underscores:

- `dashboard.widget` — a card on the dashboard
- `activity.detail.panel` — a panel on the activity detail page
- `route.planner` — a standalone page (**Settings → Plugins → Open**)
- `sync.source` — a sync page (**Settings → Plugins → Sync**): status, login, a
  **Sync now** button; its rounds run through the continue loop (below). See the
  `sync-demo` example

Reserved names, accepted in a manifest but not rendered by any host yet:
`import.datasource`, `map.overlay`, `activity.derived_metric`,
`settings.section`, `command`, `menu.item`.

## Permissions

Capability-gated; the user grants them by enabling the plugin.

- `read:activities`, `read:trackpoints`, `read:hrv`, `read:laps`, `read:dashboard` — read-only data access
- `data:own` — the plugin's own isolated storage (`plugin_data` / `plugin_kv`)
- `data:secret` — the plugin's secrets (a sync plugin's tokens) through
  `host_secret_set` / `host_secret_get`: sealed under the vault key whenever any
  scope of vault encryption is on, stored in the clear otherwise — and the Plugins
  screen says so on the plugin's card ("stores secrets", plus a note while the
  vault is not encrypted). Never put a token in `plugin_kv`
- `import:files` — import files (FIT/GPX/TCX, optionally gzipped, or a zip of them) into
  the vault through the app's own import pipeline — one file or archive per
  `host_import_file` call, ≤ 32 MiB, deduplicated by hash, encrypted under the vault's
  `activities` scope like a dropped file. Note the
  dedup answer (`skipped`) tells the plugin whether an identical file, or an activity with
  the same start/sport/distance/duration, is already in the vault — a narrow read the
  permission implies without `read:activities`
- `gear:write` — change the gear of **any** activity, not only the plugin's own
  imports (`host_set_activity_gear`: put it on an item, move it, or take it off) —
  what a sync plugin does with the gear a service assigned; the Plugins screen says
  so on the card. Reading the Garage is `host_query {"kind":"gear"}` under
  `read:activities`: gear is activity metadata (every activity row carries its
  `gear_id`). The published view is the item's id, kind, name, retirement, default
  sports, totals and odometer — not its notes, purchase details or rules
- `read:timezone` — the user's local date, time and UTC offset through
  `host_local_now`: what a sync needs to know which day is "today". It is a hint of
  where the user lives, so it is a permission the user sees; the UTC time
  (`host_now`) needs none. `read:activities` tells a plugin as much and more: every
  activity row carries its `timezone_offset` and start coordinates
- `read:monitoring` — which days of all-day monitoring (Garmin Monitor files) are in
  the vault and whether each night is complete, through `host_query {"kind":"monitoring"}`:
  what a wellness sync needs to skip the days it has and to tell the user to sync
  again after waking. Not the heart rate, stress, steps or any other reading
- `net:host=<hostname>` — network access to one host through `host_http`, on the
  first request and on every redirect hop. **Every host is disclosed**
  on the Plugins screen and counts as a network endpoint (privacy policy, PRD §16.2).
- `ble:service=<uuid>` — a **device plugin** (app 0.17.0): talk, during a ride, to
  Bluetooth devices that offer this service — and before a ride to the one device
  the rider set to connect when Syzify starts (app 0.19.0, see *Connected ahead of a
  ride*). One permission per service; a 16-bit
  (`fff0`, `0xFFF0`) or 128-bit UUID, with or without dashes — every spelling of a
  service is the same permission. The host owns the radio: it finds and connects the
  device the user picks, and the plugin only reads and writes the characteristics of
  its declared services. Two rules hold at install, and again before a plugin runs:
  - **reserved services are refused**:
    - the ones the app speaks itself: Fitness Machine (`1826`), Cycling Power (`1818`),
      Heart Rate (`180d`), Cycling Speed and Cadence (`1816`), Running Speed and
      Cadence (`1814`);
    - the ones that identify a device: Generic Access (`1800`), Generic Attribute
      (`1801`), Device Information (`180a`), Battery (`180f`);
    - User Data (`181c`);
    - firmware updates over the air: Nordic DFU (`fe59`, and the legacy
      `00001530-1212-efde-1523-785feabcd123`), Texas Instruments OAD
      (`f000ffc0-0451-4000-b000-000000000000`), Silicon Labs OTA
      (`1d14d6ee-fd63-4fa1-bfa4-8f47b42119f0`), Dialog SUOTA (`fef5`), the
      Infineon (Cypress) OTA bootloader (`00060000-f8ce-11e4-abf4-0002a5d5c51b`)
      and MCUmgr SMP (`8d53dc1d-1db7-4cd3-868b-8a527460aa84`, Zephyr and the nRF
      Connect SDK);
  - **a device plugin has no network**: a manifest with both `ble:service=` and
    `net:host=` does not install, so what a device sends cannot leave the machine
    through that plugin. A plugin that also writes to the vault (`import:files`,
    `gear:write`) leaves what it writes there for other plugins with read
    permissions, as any import does.

  The host adds a rule of its own when it connects: a device that offers any
  fitness service (the first five above), or a fitness measurement or control
  point under any service, is never given to a plugin, whatever else it offers.
  That is what keeps a plugin off the trainer: trainers also offer vendor
  control services, which the reserved list alone cannot name.
- `ride:input` — send inputs to a ride under way (app 0.17.0): first a shift of the
  virtual gears, while a SIM ride has them on.

Unknown permission strings are preserved verbatim (forward-compatibility) and shown
to the user rather than silently dropped.

**An update that asks for more is turned off** (app 0.15.0). Installing a new version
over an enabled plugin keeps it enabled — unless its manifest asks for a permission the
installed version did not (a new `net:host=` counts). Then it is installed turned off,
the Plugins screen names the new permissions, and the user turns it on again. Add a
permission only when the plugin needs it, and say why in your release notes.

The same goes for **a permission the app does not know yet**: the app shows it as the raw
string and grants nothing; once an update of the app knows it, the plugin is turned off
until the user enables it again (app 0.15.1). A plugin that needs the functions a
permission unlocks sets `minAppVersion` to the app that has them anyway, so this is for a
permission declared ahead of time on purpose — the user is asked again when it starts to
mean something.

## Writing a WASM plugin

A plugin is a WASM module that **exports one function per contribution point**
(dots → underscores: `dashboard.widget` → `dashboard_widget`). The export receives a
context JSON string and returns a **ViewSpec** JSON the host renders with safe
primitives — no raw HTML:

- display: `heading`, `text`, `stat`, `stat_grid`, `table`, `divider`, `map` (a polyline of `[lat,lon]` points)
- `notice` — a callout the user should see (`text`, `level` "info" / "warning" /
  "error"): a refused sign-in, a stopped sync, a success
- interactive: `input` (`input_type` "text", "number" or "password" — a sign-in
  form's password is masked), `select`, `button`

**Action loop:** when the user presses a `button`, the host re-invokes the export with
`{ "action": <button action>, "values": { <input id>: <value> }, …context }` and swaps
in the returned ViewSpec. So an export is just `context → ViewSpec`, called repeatedly.

**Continue loop:** a ViewSpec may carry `"continue": "<action>"` (a short plain
token, ≤ 64 characters of letters, digits, `_`, `-`, `.`, `:`) — "show this, then
call me again with that action". The host does, round after round, until a view
without it, an error, the host's **Stop** button, 200 rounds (the user presses the
button again to go on), or the page going away. Only the **sync page**
(`sync.source`) honours it, and only after the user pressed a button: a widget's,
a planner page's and the initial render's `continue` are ignored, so no page
opens into a running loop and a page approved for planning gains no rounds of
network time. One chain at a time: buttons and inputs are inert while a loop
runs, Stop is there from the first round. The budget (30 s for a network
plugin) bounds one round, not the loop: the loop is bounded by the round cap and
the user. Do one activity, one day of wellness per round and keep the cursor in
`data:own`, so a stopped loop resumes where it was. See [`sync-demo/`](sync-demo/).

**No code at start-up** (app 0.17.0). A plugin's module must not run code when it is
instantiated. That rules out a `start` section and the start-up exports
`__wasm_call_ctors`, `_initialize` and `hs_init`. The host instantiates the module on
its first call, before that call's time budget starts, so start-up code would run
unbounded. Such a module does not install. One that reaches the vault some other way
is not run: every call fails with "its module runs code at
start-up". `extism-pdk` plugins built for `wasm32-unknown-unknown` have none of these.

Host functions (call only what your permissions allow). Two things to know
before the table:

- **A host function's error aborts the whole invocation.** A refused host, a
  missing permission, a bad request — none comes back as an error value; the
  call fails and the app shows an error card. The `Result` a `#[host_fn]`
  binding returns covers only the decoding of the answer. So check inputs
  before calling, and let `host_import_file` report a bad file as a `failed`
  entry rather than expecting to catch it. The one exception is the network:
  a `host_http` request that says `"errors": "value"` gets a transport failure
  (a timeout, no connection) back as a value, so a sync can stop its round
  cleanly or try again later (app 0.15.0).
- **The sandbox has no clock and no randomness of its own.** The time comes
  from the host: `host_now` in UTC for any plugin, `host_local_now` (the
  user's date, under `read:timezone`) for "today" — see
  [`sync-demo/`](sync-demo/) (it needs app 0.15.0). A cursor is whatever the
  plugin stored last time. Random bytes come from `host_random` (app 0.17.0),
  for a key exchange or a nonce.

| Host function | Needs | Purpose |
|---|---|---|
| `host_now()` | — | the time in UTC: `{"utc": "2026-12-02T21:30:05.123Z", "unix_ms": 1796247005123}`. Needs app 0.15.0: an older app fails to load a plugin that imports it, so set `minAppVersion` |
| `host_random(n)` | — | `n` random bytes from the operating system's CSPRNG; `n` is a string of digits from `"0"` to `"256"` (no sign); anything else fails the call. Random bytes reveal nothing, so any plugin may ask. Needs app 0.17.0: an older app fails to load a plugin that imports it, so set `minAppVersion` |
| `host_local_now()` | `read:timezone` | the user's local date and time, its offset from UTC in seconds (east positive) and the same moment in epoch ms: `{"local_date": "2026-12-03", "local_time": "00:30:05", "utc_offset_s": 10800, "unix_ms": 1796247005123}`. "Today" for a sync is `local_date`, not the UTC date: they differ around midnight. Needs app 0.15.0 |
| `host_query` | `read:activities` / `read:dashboard` / `read:monitoring` | `{"kind":"activities"\|"activity"\|"dashboard"\|"gear"\|"monitoring", …}` → JSON (`monitoring` needs app 0.15.0 — set `minAppVersion`: an older app loads the plugin and refuses only the call. It takes `"from"` and `"to"` as `YYYY-MM-DD`, at most 366 days, and answers `[{date, night_complete}, …]` for the days stored, oldest first — a missing date is a day with no Monitor file in the vault; `night_complete` is the recovery index's rule: enough heart-rate readings between 00:00 and 07:00, local time, of that date. A night the same round imported is answered as it is. `activity` takes an `id`; `gear` is the Garage, one object per item: `{id, kind, name, retired_at, default_for: [sport], stats: {activities, distance_m, duration_s, elev_gain_m, last_used}, odometer_m, distance_limit_m}` — `stats` is what the vault's activities add up to, `odometer_m` adds the mileage the item had before Syzify, as the Garage shows it; names are not unique; activity rows carry `gear_id`) |
| `host_set_activity_gear(request)` | `gear:write` | `{"activity_id", "gear_id": "<id>" \| null}` → `{"activity_id", "gear_id"}` as now stored. Both keys and nothing else: a request that forgot `gear_id` (or spelled it `gearId`) is refused rather than read as "take it off". The app's own checks apply and a refusal fails the call in the user's words: an unknown activity or item, a multisport whole (it carries no gear; its legs do), a retired item the activity is not on already. `null` takes the activity off its gear. Any write, with or without an import, makes the app refresh its views |
| `host_data_get` / `host_data_set` | `data:own` | the plugin's private structured store |
| `host_kv_get` / `host_kv_set` | `data:own` | the plugin's private key/value store |
| `host_secret_set` / `host_secret_get` | `data:secret` | the plugin's secrets: `host_secret_set({"key", "value"})` stores one (an empty value deletes it — a sign-out is one call per token; key ≤ 128 chars, value ≤ 64 KiB, at most 32 per plugin; an unknown field in the request fails the call), `host_secret_get(key)` reads it back, an empty string when there is none. Sealed under the vault key when vault encryption is on (any scope), plain otherwise; a locked vault fails the call with the `vault locked` prefix |
| `host_http(request, body)` + `host_http_meta()` | `net:host=` | one HTTP request: `request` is `{"url", "method"?, "headers"?: [[name, value], …], "max_redirects"?, "errors"?}` (GET by default; `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Expect`, `Upgrade`, `TE` are the host's; redirects followed up to `max_redirects`, 10 by default and at most — `0` hands a 3xx back as it is, `Location` and all), `body` the request body bytes (empty for GET/HEAD, ≤ 1 MiB) → the final response's body bytes (≤ 5 MiB); `host_http_meta()` right after → `{"status", "url", "headers": [[name, value], …], "hops": [{"status", "url", "location"}, …]}` of that response — lowercase names, one pair per header, so five `Set-Cookie` are five pairs; `hops` are the redirects taken on the way. The host holds a cookie jar for the invocation; see **Network** below. A refused hop (an undeclared host, plain `http://`, another port) and a bad request fail the call. A transport failure fails it too, unless `"errors": "value"` (app 0.15.0 — set `minAppVersion`; an older app ignores `errors` and fails the call as before; `"trap"` is the default): then the body is empty and `host_http_meta()` is `{"error": {"kind", "message"}, "hops": […]}`. `kind` is one of: `timeout` (the hop's own 30 s limit), `connect` (no connection: DNS, refused, TLS), `read` (the connection broke off, or the answer was not HTTP), `budget` (the invocation's time ran out — end the round, do not retry in it), `too_large` (a response over 5 MiB), `redirect` (a `Location` that is not a URL or not text; one without a host, like `data:`, is refused and fails the call). Worth retrying on a later round: `timeout`, `connect`, `read`. In the app the network's share of an invocation (28 s on the sync and planner pages, 3 s elsewhere) is shorter than a hop's 30 s, so a slow server comes back as `budget`; `timeout` is for a hop that has more time than its own limit. `message` is the trap's words, for people: do not parse it. A failure does not tell whether the server got the request, so retry a `POST` only if repeating it is harmless; cookies set by the redirects before the failure stay in the jar. The network stops 2 s before the invocation's budget ends, so a plugin has the time to note a `budget` failure and answer |
| `host_import_file(name, bytes)` | `import:files` | run the app's import pipeline on one file → the drop import's `ImportResult` JSON: `{imported, skipped, failed: [{path, reason}], monitoring_files, monitoring_days, monitoring_range, monitoring_night}` — per call only the first four are filled: the Monitor days an invocation touches are recomputed once, when it ends, so `monitoring_days` / `monitoring_range` / `monitoring_night` come back as 0 / null / false — whether the night it synced is complete, the plugin asks `host_query {"kind":"monitoring"}`, in the same round or a later one. `name` is a bare file name (letters, digits, `.`, `-`, `_`, ≤ 128 bytes; its extension — `.fit`/`.gpx`/`.tcx`, optionally `.gz`, or `.zip` — decides the format). A `.zip` (Garmin hands both downloads out as zips) is expanded by the host: every entry is imported like a file of its own — its own format, hash dedup, encryption, monitoring path — and reported as `<zip>/<entry>`; the archive itself is not stored, so a re-download of a file already in the vault is `skipped`. Bounds: ≤ 64 distinct entry names (a duplicate name replaces the earlier entry), ≤ 100 MiB read in total (every byte read counts, a declared size that lies buys nothing), 30 s of wall clock; only regular files (directories and symlink entries skipped), entry names through the same gate as `name`, nested zips and foreign extensions `failed` entries (a `.fit.gz` entry is expanded, under the `.gz` cap), a corrupt or empty archive, or one with nothing importable, one `failed` entry. A file the pipeline refuses is a `failed` entry; a bad name, an oversized file (> 32 MiB, the zip bytes included), a locked vault or a vault operation in flight fail the call |

A sync plugin that also carries the **gear** a service assigned looks the item up in
`host_query {"kind":"gear"}` (by name, say — the first match: names are not unique)
and puts the imported activity on it with `host_set_activity_gear` — see
[`gear-demo/`](gear-demo/) (it needs app 0.9.0). An activity the app's rules or sport
default already put on gear can be moved the same way; the app's refusals (a
multisport whole, a retired item) fail the call in the user's words. **On a miss —
the service's name is not in the Garage — write nothing**: a `null` would erase the
user's or the rules' pick. Take an activity off its gear only when the service says
it has none.

`host_import_file` is how a **sync plugin** lands what it fetched: one call per file
or per downloaded zip (the sandbox's budget bounds the plugin's own code, not a
host call — an archive has its own 30 s), the same bytes the
watch writes, so a file already imported over USB is skipped by hash — hand a
Garmin download over as it came, no unzipping in the sandbox. Every import refreshes the app's
views, even when the call fails afterwards. Two failures are transient and worth a
retry later; their messages start with `vault busy` (a backup, restore, relocation or
encryption toggle is running) and `vault locked`. Anything else is the plugin's own
mistake. Import behind a `button` action, never in the initial render: the host
re-renders widgets on its own (a return to the window, a cache refresh), and an
import there would run again each time. See [`paste-import/`](paste-import/) for the
smallest version.

**Network** is `host_http` and nothing else — the PDK's own `http::request`
(Extism's built-in HTTP) is given no allowed host and refuses everything. It is
**default-deny**: a plugin reaches only the hosts it declared via `net:host=`
(each shown to the user before enabling), over `https://` on its default port
only, and the rule is applied **to every redirect hop** as well as the first request — a declared
host that redirects to an undeclared one fails the call, and nothing is sent
there. `Authorization` and `Cookie` headers the plugin set are dropped when a
hop changes host. Only the final response comes back; the redirects taken are
listed in the meta's `hops` (status, URL, `Location`), and `max_redirects: 0`
stops the chain at the first response so a plugin can read a `Location` itself.
A cookie jar lives for **one invocation** (one contribution
call, in memory, never written anywhere): every hop's `Set-Cookie` lands in it
— name, value, `Domain` (must cover the responding host), `Path`, `Secure`,
`Max-Age=0` or an `Expires` in the past deletes; `HttpOnly`, `SameSite` are
ignored; there is no public-suffix list, so a `Domain=co.uk` cookie would be
shared between two declared hosts under it; at most 100 cookies of ≤ 4 KiB —
and its cookies ride on every later request of the same invocation, before any
`Cookie` header the plugin set. On a cross-host hop `Authorization` and the
plugin's `Cookie` are dropped, but a 307/308 body is replayed to the new host
as a browser does. The allow-list is one of **names**: where the bytes go is
decided by DNS and the system proxy (honoured, like the app's own requests),
and the certificate must match the name. So a login flow of
several requests just works inside one action; it must **finish inside one**,
because the next action starts with an empty jar. A session that has to survive
between actions goes through `data:own` explicitly (a `Cookie` header on the
next request — discouraged; keep tokens, not cookies, when the service offers
them). A `route.planner` or `sync.source` action of a plugin holding
`net:host=` gets a 30 s invocation budget — the pages where the user pressed a
button and waits; widgets and panels keep 5 s, as they render on their own and
every invocation queues behind the previous one. One request may use all of
what is left of it. See
[`net-probe/`](net-probe/) for the shape of a call and
[`smart-route/`](smart-route/) for a `route.planner` page that fetches weather.

**Secrets.** A login flow ends with tokens; keep them with `host_secret_set`,
never in `plugin_kv`. The host seals them under the vault key when encryption is
on — any scope, so an `activities`-only vault still carries only ciphertext in
`vault.db` and in backups — and follows the key when encryption is turned on or
off. In a plaintext vault they are stored in the clear, and the user is told so
on the plugin's card. Cookies from `host_http` are never persisted; store the
tokens a service hands out, not the session that produced them. Secrets follow
the trust of the build: a signed upgrade from the same key keeps them, an
unsigned reinstall (anyone can sideload under the same id) or an upgrade whose
manifest no longer asks for `data:secret` drops them.

`route.planner` contributions are opened full-page from **Settings → Plugins → Open**,
`sync.source` ones from **Settings → Plugins → Sync**.

### Device plugins (app 0.17.0)

A plugin with `ble:service=` permissions is a **device plugin**: it turns a Bluetooth
device's bytes into ride inputs. The host owns the radio. It finds the device the
user picks, connects it, and carries out what the plugin answers. The plugin never
scans or connects, and sees only its declared services. On the training screen
the user finds the device plugins' devices, picks one, and can forget it later.

**One instance for the ride.** For each device, the host keeps one instance of the
plugin from the moment the device is connected until the training session ends.

**Connected ahead of a ride** (app 0.19.0). The rider can set a saved device to
**Connect when Syzify starts**: a trainer that connects such a device to itself
would otherwise take it first. The host then connects the device once the vault is
open, or as soon as the option is turned on, with no training session. Before a ride
everything runs as in one (the handshake, the state the card shows), except that
`inputs` are discarded: there is nothing to shift. When the ride pairs, the same
connection and the same instance go into the session: there is no second
`connected` event, and the plugin keeps its state. A session that ends lets the
device go, as before; the rider connects it again with **Connect now**, or by
starting Syzify again. Forgetting the device, or choosing another, clears the option.
Nothing of this is the plugin's to ask for: it is the rider's choice, per device.

- **Memory.** It keeps its memory between events (a handshake's state, keys) within
  the 64 MiB cap.
- **Ordering.** Events come one at a time, in order, on a thread of the plugin's own.
- **The queue.** Up to 64 events wait. When it is full, the oldest notification or
  tick goes, and a tick waits once at most. Connect, disconnect and `written` are never
  dropped: they queue even past 64. They stay bounded: at most 8 writes are in
  flight, and at most 8 refusals are told back for an answer.

**The export: `device_event(event) → answer`**, JSON in, JSON out. The events are:

| Event | Fields |
|---|---|
| `{"event": "connected", "characteristics": [...]}` | each `{uuid, read, write, write_without_response, notify, indicate}`, for the declared services only: no device name, address or signal strength. A characteristic is named by its UUID alone; should the same UUID sit under two of your declared services, a write goes to the first |
| `{"event": "notification", "characteristic", "bytes": [..]}` | a notify or indicate from the device |
| `{"event": "written", "characteristic", "ok"}` | the outcome of each write the plugin asked for, with or without response. A write the host does not carry out comes back at once as `ok: false`: past a limit below, or to a characteristic not offered. That way a handshake waiting on it is not left waiting. At most 8 are told back for one answer, and a write refused in the answer to such a refusal is not told back again |
| `{"event": "disconnected"}` | the device dropped; the host reconnects, and `connected` comes again (redo the handshake) |
| `{"event": "tick"}` | once a second, for the plugin's own timeouts |

The answer is `{"writes": [{characteristic, bytes, with_response}], "inputs":
[{"shift": 1}], "state": {status, label, battery_pct}}`, every part optional. The
host checks it before carrying anything out:
- **Size.** Over 16 KiB, it is not parsed.
- **Writes.**
  - At most 8 an answer, each at most 512 bytes.
  - Each goes only to a characteristic `connected` listed as writable.
  - At most 8 can be in flight (no `written` yet), and at most 20 go a second.
- **Inputs.**
  - At most 4 an answer. A `shift` is `1` (harder) or `-1` (easier).
  - One press, one gear: inputs closer than 150 ms to the last are dropped, and at
    most 3 go a second.
  - A kind the host does not know is dropped.
- **State.**
  - `status` is `connecting`, `ready` or `error`.
  - `label` is plain text, control characters dropped, at most 40 characters.
  - `battery_pct` is held to 0–100.

**Inside `device_event`, only `host_random` answers.** Any other host function fails
the call. The 250 ms budget cannot stop a host function, and a device event must
never wait on the network or the database.

**No code at start-up** (any plugin, see Writing a WASM plugin). A device plugin's
module is not loaded at all if it has any.

**What stops a device plugin:**
- a call past **250 ms**, or past its **fuel** (about 5 billion instructions, a second
  line behind the timer);
- a trap: a panic, memory run out, or another host function called;
- **three malformed answers in a row**: not JSON, over 16 KiB, or an unknown status.

The instance is dropped, the device let go, and the user told the plugin stopped
responding. It is not restarted during that session.

See [`device-probe/`](device-probe/), the test plugin the app's tests drive: each
notification's first byte picks a behaviour, the misbehaving ones included.

See [`consistency-widget/`](consistency-widget/) for a complete Rust example.
Compiled `plugin.wasm` binaries are **not committed** (CI only checks that the
examples build) — build the one you want to try, placing the wasm next to its
manifest where the `entry` field expects it:

```sh
cd examples/plugins/consistency-widget
cargo build --release --target wasm32-unknown-unknown   # rustup target add wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/consistency_widget.wasm plugin.wasm
```

Then sideload its `plugin.json`, enable it, and open the Dashboard.
(`smart-route`, `paste-import`, `net-probe`, `sync-demo` and `gear-demo` build the
same way; their artifacts are `smart_route.wasm`, `paste_import.wasm`,
`net_probe.wasm`, `sync_demo.wasm` and `gear_demo.wasm`.)


## Licensing: Interface Material

Syzify is licensed under AGPL-3.0 with the
[Syzify Plugin Exception](../../LICENSE-PLUGIN-EXCEPTION.md): plugins that
interact with Syzify only through the official Plugin API may be distributed
under any license of the author's choosing, including commercial ones.

For the purposes of that exception, the following are identified as
**Interface Material** — you may use, adapt, and include them in your plugin
and distribute them under your plugin's own license (keeping the copyright
notices they contain):

- the `plugin.json` manifest format and its schema;
- the ViewSpec rendering schema;
- the host-function interface (Host SDK) definitions —

all as documented in this README (the *Manifest fields*, *Writing a WASM
plugin* and *Host functions* sections above).

The **example plugins in this directory are licensed under MIT-0**
(see [`LICENSE`](LICENSE)) — copy them into your own plugin freely, under any
license, with no attribution required. They are the intended starting point;
starting from AGPL-licensed app code instead would pull your plugin out of
the exception's safe harbor.

Everything else in this repository remains under AGPL-3.0 + the exception
unless a file states otherwise.
