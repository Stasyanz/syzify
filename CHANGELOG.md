# Changelog

All notable changes to Syzify are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/); versioning: [SemVer](https://semver.org/).
Pre-1.0: `minor` = new feature, `patch` = fix.

## [Unreleased]

### Added
- **A plugin's device can be connected when Syzify starts** (#559). Some
  trainers connect a shifting remote to themselves when they are switched
  on, and a plugin then looks for it for the whole ride. In Training →
  Devices → Plugin devices, turn on **Connect when Syzify starts** for the
  saved device: Syzify connects it once it has started and the vault is
  open, before any trainer, and the ride takes over the same connection.
  Wake the device before you switch the trainer on. After you disconnect
  from the trainer, **Connect now** connects it again. With the option on,
  Syzify looks for the device and keeps its plugin running for as long as it
  is open.
  The devices button shows it before a ride, and two devices with the same
  name are told apart by the end of their address.

### Changed
- Plugins: the line a plugin's Bluetooth access is granted under says that
  it talks to a device before a ride too, when you set that device to
  connect at the start (#559). Nothing changes for a device you did not.

## [0.18.0] - 2026-12-28

### Added
- An activity's tiles show the maximum beside the average (#538): speed (or
  the best pace), heart rate and power, as "27.0 / 52.2 km/h". Power has a
  tile of its own now. A multisport activity's legs show the heart rate the
  same way, and the share card can carry the maximum speed. The tiles wrap
  to a second row in a narrow window, and the elevation gain is the last.
- **Linux: a watch or bike computer is noticed when it is plugged in**, as on
  macOS (#542). Syzify looks at the volumes mounted for you under `/run/media`
  and `/media`: a device that shows up there as a USB drive and is one Syzify
  knows (a Garmin watch or Edge, for one) offers the workouts the vault does
  not hold, with no watch folder to set up. A device that was plugged in
  before Syzify started is offered at launch. A device that connects over
  MTP and not as a drive, as many newer watches do, is not seen.
- **The 3D world** (#433, #551). A route ridden on a trainer has a third
  view beside the map and the 3D map: a world built along the course from
  its terrain, with the road, trees, buildings and water, a rider who pedals
  at your cadence, the time of day, the season and the weather. M and the
  view's button go round the three views. In the world a row of round
  buttons at the foot of the picture, and the keys T, Y, U and I, change the
  season, the time of day, the weather and the style; the camera comes
  nearer and goes away by its button there, by Z, and by the mouse's wheel
  or two fingers on a touchpad (full screen; in the route panel with Ctrl
  or Cmd held, as the 3D map zooms). Woods, water and buildings stand
  where they really are only if you allow it: the first time the world is
  opened it asks whether to fetch map tiles for the course's area from
  tiles.openfreemap.org (OpenStreetMap data), which tells that server where
  the course is. Without them the world is drawn from the terrain alone.
  The answer can be changed in Settings. Looked at on macOS and Linux.
- **A ride's numbers full screen, laid out anew** (#551). Along the top of
  the full screen: at the left the ride's best power over 5 seconds, 1, 5
  and 20 minutes and an hour, counted as the saved activity's power curve
  is (a pause is in it, as 0 W); in the middle one panel with the power in
  its zone's color, in a gauge's ring that fills in the colors of the power
  zones up to your share of the FTP (nothing of it is seen at rest, and at
  180 % of the FTP and over the whole ring and the number beat); over the
  power the heart rate, in the color of its zone as the saved ride will
  have it (the zones a watch last recorded with a ride, else with a run), and the cadence; at the
  sides the speed under the ride's time and the virtual gear, and the
  distance under the altitude and the metres climbed, in one type; along
  the foot the road just ahead, with the grade over an arrow at your
  place; at the right, in the 3D map and the world, a small flat map of
  where you are. The view's settings and the switch to the next view are a
  row of buttons at the foot, as large as the picture asks. The maps' zoom
  buttons stand in the lower left corner. A plugin's device that is looked
  for is said so for half a minute, not to the ride's end. The full screen
  is left by Esc or F: it has no button for that any more.
- **A ride's page offers to ride its route on the trainer** (#487). The
  map on a ride's page has a button, "Ride this route": it opens Training
  with that route picked, so the activity need not be found in the route
  list. It is there for a ride of any kind with a track, where a trainer
  can be ridden. While a ride is going on, or ERG or a workout drives the
  trainer, it cannot be pressed and says why.
- **A route can be ridden in the opposite direction** (#491). The route
  picker has a switch, "In the opposite direction": the course is turned
  round, with its map, profile and grades (a climb becomes a descent), and
  the start and the finish are counted from what was its end. A pass can be
  climbed from its other side, a loop ridden the other way round.
- **Indoor training on Linux** (#359). The Training section is there on
  Linux as on macOS: a smart trainer, power pedals and a heart rate strap
  over Bluetooth, free riding and ERG. Fitted to Linux's Bluetooth: a search
  that joins a running one restarts it, a device the system still holds
  connected is taken up at once and not looked for for ever, and the devices
  are let go of when the app quits. On Linux a trainer is never offered as
  a heart rate strap, also one that does relay a strap's heart rate: the
  system lists the services a device carries, not the ones it advertises.
  A device another program holds connected is shown there and can be taken.
  The ANT+ radio is built in too, not yet ridden in the app on Linux: the
  stick is taken from the kernel's serial driver, which otherwise holds it,
  and needs a udev rule that gives it to the user at the seat. The `.deb`
  installs the rule, and without it the app says to install it instead of
  "permission denied" (see the README, "ANT+ stick on Linux"). A ride asks
  the system not to suspend (`systemd-inhibit`). Building on Linux now
  needs `libdbus-1-dev`.

### Changed
- The arrows ↑ and ↓ shift the virtual gears, as ← and → do (#551): some
  presentation clickers send these and not Page Up and Page Down. They no
  longer zoom the map of a ride or move the world's camera: Z and the zoom
  buttons do, and in the 3D map and the world the wheel.
- Virtual gears have small steps at the top (#527). The 24 gears were spread
  evenly, each 9 % faster than the last: on a flat road that is a quarter
  more power a shift, a wall from about 35 km/h up. Now the table is uneven,
  as a cassette is: from 30 km/h at a riding cadence a gear is 4–5 % faster,
  some 13 % more power, and the larger steps are at the bottom, for climbs.
  The range is a road bike's: the highest gear is 48 km/h at 85 rpm, not 59,
  and the easiest is 11 km/h, not 8, so a steep climb asks more in it.
  A gear's number means another ratio than before.
- Settings: the explanations under a setting's name moved into popups. A small
  "i" beside the name shows them on hover or keyboard focus, and the rows are
  shorter for it. What a setting's state is, a warning, and a line about what
  goes over the network stay on the page. The popup at "Auto-import new
  files" now also says, while the switch is still off, that turning it on
  imports what the folders already hold and that an activity you deleted
  comes back if its file is still there. The same for the explanations in
  Training: virtual gears and trainer difficulty in the route panel, the
  route and workout pickers, the unfinished rides. The titles of the blocks
  in Training are set in ordinary letters, not capitals.
- **A plugin's device is chosen before the trainer is connected** (#556). The
  "Plugin devices" block was only there in a session, so with nothing
  connected yet there was nowhere to look for a remote. Now it is also in the
  window where the trainer and sensors are picked: find the device, choose
  it, and it joins every ride as you connect. The block shows what is
  chosen, by the name it was found by, and forgets it there too.

- Training: the button that ends the session with the devices says
  "Cancel" while nothing is connected yet (the trainer is still searched
  for, or Bluetooth is off), and "Disconnect" once the session holds a
  device (#489). What it does is the same.

### Fixed

- **Training: a strap and pedals found in one search both join from it**
  (#506). After "Add" the whole list of what was found was dropped, and the
  other device had to be searched for again. Now only what was added leaves
  the list, both sides of a pair of pedals at once. One device joins on the
  ANT+ stick at a time: once one has, the others found on the stick leave
  the list, and the panel says that the stick is the session's.
- **Watch folders: auto-import takes the files that are already waiting.**
  Turning "Auto-import new files" on now imports what the watch folders hold
  and the vault does not, as "Import Now" does. A watch folder that is not
  there when Syzify starts (on a watch or a drive plugged in later) is looked
  for while the app runs: when it appears, it is watched, and its new files
  are imported in auto mode or offered in the banner. Before, only a file
  that arrived while the folder was being watched was noticed (#542).
  As with "Import Now", an activity you deleted comes back if its file is
  still in the folder. Turning the switch on says nothing when every file
  there is already in the vault.

## [0.17.0] - 2026-12-17

### Added
- Ride a route on a smart trainer (#341, #366). On the training screen, pick
  one of your rides with a GPS track, or open a route you planned as GPX.
  Move its start and finish on the elevation profile for this ride only, and
  choose the bike. The trainer makes each grade felt; your speed comes from
  your watts, your weight and your height. You see yourself move on the map
  and the profile, with the grade and what is left. A difficulty slider (50 %
  by default) sets how much of each grade the trainer gives you. The course's
  end pauses the ride; saving it is yours. Over ANT+ the trainer is sent your
  weight and your bike's; over Bluetooth it keeps the one it has stored.
  The ride saves as a new virtual ride (#367) along the route: its track and
  elevation, your simulated speed and distance, and your watts, cadence and
  heart rate. The ride the route came from is not changed.
  A route through a virtual world, such as a Zwift ride, is drawn on a blank
  canvas, not on a map of the ocean, and has no 3D view (#417). The ride saved
  along it gets no map and no place name either.
- The training screen starts with the route: pick it first, before any
  device is connected, and it is kept as they connect. The devices are in the
  corner of the page: an icon each for the trainer, the power pedals and the
  heart rate strap shows which are linked, and a click opens the search, or
  how each is doing. *Start* is right under the route; the live numbers, ERG
  and the workouts follow.
- The devices stay connected after an indoor ride (#429): *Save* or
  *Discard*, and the screen is back at the route with the trainer, the pedals
  and the strap still linked, ready for the next ride. *Disconnect* in the
  corner lets them go. A ride saved no longer opens on its own: the message
  that says it was saved links to it.
- Add a device to an open session (#430): a heart rate strap or power pedals
  turned on later are found and added from the devices panel in the corner,
  the rest staying connected. A strap joins at any time, in a ride too, and
  its heart rate is recorded from then on; pedals join before the ride
  starts. While the session uses the ANT+ stick, only Bluetooth devices can
  be added. A strap that does not work, or is someone else's, is removed from
  its row and another added; pedals, before the ride.
- See the route you ride in 3D (#408): the map draped over the real terrain,
  with the camera behind you turning as the road does. *Full screen* puts
  the map, 3D or flat, behind large numbers: grade, speed, what is left,
  gear, power, cadence, heart rate. Under the top row is the road ahead: the
  next kilometre's profile, each stretch in the color of its grade, with
  your place on it. Keys for a ride: F full screen, M 2D or 3D, ↑ ↓ zoom, Z
  zoom all the way. The flat map now draws every bend of the road, zooms by
  the same keys, and follows you once you zoom in; drag it to look around.
  The terrain's heights are downloaded as map tiles are, from the AWS open
  data set, and cached with them. After a reload of the screen mid-ride the
  map comes back by itself.
- Satellite imagery in the 3D ride view (#418), with a key of your own:
  make an API key in a free ArcGIS Location Platform account and paste it in
  Settings → General. S, or the button on the map, then switches between the
  map and the satellite. The key must be made in ArcGIS Location Platform:
  one from ArcGIS Online won't do. It is checked before it is saved, and
  encrypted with the vault when encryption is on. Imagery on disk is shown
  for as long as Esri allows, then checked with Esri again; it is deleted
  when you remove the key, when you replace it with another, and when Esri
  no longer takes it (#443). If the key stops working the view says so and
  goes back to the map.
- Space pauses an indoor ride and rides on again, full screen too, with or
  without a route.
- Virtual gears on a route (#384), for a trainer with a single cog such as
  the Elite Avanti with Zwift Cog. Turn them on in the route's panel; the
  choice is kept for the next rides. You start in the gear nearest your
  cog, so little changes until you shift. 24 gears, shifted with the − and +
  buttons, the ← → or + − keys, or the Page Up / Page Down of a Bluetooth
  presentation clicker on the handlebar. The trainer is made to resist as
  the road would in that gear; your speed still comes from your watts, so
  you roll on when you stop pedalling. Over ANT+ the gears follow the weight
  sent to the trainer; over Bluetooth they assume yours, so they are close
  rather than exact. Easy gears ease climbs; on flats and descents a trainer
  cannot go lighter than its own flywheel.
- Bluetooth device plugins (#385, macOS). A plugin can bring a Bluetooth
  device of its own into a ride, such as a remote that shifts the virtual
  gears. On the training screen, *Find devices* lists the devices your
  device plugins can take. Pick one and it joins the ride, with a card that
  shows its state and battery. It joins every ride after that until you
  forget it. The app keeps the radio: the plugin only reads and writes the
  services it declared. A trainer or sensor is never handed to a plugin. A
  plugin that hangs, floods or crashes is stopped, and the ride goes on.
  A device that is lost, refused or cannot shift says so on the page and in
  full screen.
  Turning a plugin off, updating or removing it takes its device out of the
  ride within a few seconds.

  For plugin authors:
  - `host_random` gives any plugin random bytes from the operating system,
    for a key exchange or a nonce;
  - a manifest can declare `ble:service=` and `ride:input`, which the
    Plugins screen names.

  A plugin cannot declare:
  - the services the app speaks to trainers and sensors;
  - those that identify a device or hold the rider's data;
  - firmware updates.

  A plugin that talks to a device gets no network of its own: such a
  manifest does not install, and an older plugin breaking these rules
  cannot be turned on.
- Export an activity's original FIT (#447): *Export → Original FIT* hands
  over the file the activity was imported from, as it came, every field
  kept, decrypted when activities are encrypted. It is offered when that
  file is a FIT. It is the recording itself: no privacy zone, no GPS
  clean-up and none of the edits made in Syzify. A ride recorded on a
  trainer says in its FIT that it was virtual, so on Strava it is a virtual
  ride and stays off the road's segments; a GPX cannot say so. An export
  that fails now says why, GPX too.

### Changed
- Satellite imagery on the maps now uses your own Esri key, as Esri's terms
  require (#443): the same key as the 3D ride view, in Settings → General.
  Without a key the maps have no Satellite layer, and a map left on it shows
  the standard one. The imagery downloaded before is deleted once, after the
  update. The maps credit Esri and the imagery's sources in full.

### Fixed
- A ride on a route (SIM) shows the map under its track again (#413). It is
  saved as a virtual ride, and virtual rides were all taken for a game's
  world, drawn on a blank canvas with no place. A ride the app recorded is
  on the real route, so it now gets the map, the name of its place and a
  destination point. Like any indoor ride, it still counts on no segment.
- A virtual ride exported to GPX stays virtual when it comes back (#425).
  The file said only `cycling` or `running`, so a Zwift ride imported again
  or opened as a route was drawn on a map of the ocean, with a 3D view and a
  place name. The file now also carries the exact sport in an extension of
  the app's own: other apps and services skip it, and `<type>` stays the word
  they know. A ride the app recorded along a real route still comes back on
  the map. Other sports come back exact too: a trail run is no longer a run.
  Files exported before the update don't carry it.
- Elevation gain counts slow climbs again (#411). For a file without its
  own totals (GPX, TCX, a ride on the trainer), the app counted the climb
  from the track, and dropped every one-second step under half a metre. A
  steady climb recorded once a second came out near zero: 7 m of a 330 m
  ride. A climb or a descent now counts once it passes 3 m, so small noise
  adds nothing. Rides on the trainer save their climb in the file too.
  Activities counted the old way are counted again once, after the update:
  GPX and TCX files and rides on the trainer always, other files only where
  the old count stands; totals a watch wrote are left as they are. On a
  track whose heights came from GPS alone the figure may come out lower:
  more of its jitter is left out now.
- The Save button of Settings → Profile looks like a button now (#379), not
  plain text next to the fields.
- A plugin can no longer hang the app at start-up (#392). Code a plugin's
  module runs as it loads (a start function, constructors) ran before the
  plugin's time limit applied, so a module looping there hung the action
  that called it, using a whole CPU core. Such a module is now refused
  when it is installed and before it runs, with a message saying why. The
  example plugins, and plugins built with `extism-pdk` for
  `wasm32-unknown-unknown`, have no such code.

## [0.16.0] - 2026-12-10

### Added
- A Profile tab in Settings, between Vault and Garage, keeps your weight and
  height (#360). They are shown and typed in your units (kg and cm, or lb and
  inches) and stored in your vault, encrypted with it when the database is.
  Riding a route on a smart trainer, the next step of indoor training, uses
  them: the weight for climbs and the trainer, the height for air drag.
- A bike in the Garage can have a weight (#361), in kg or lb, for the same
  ride: it is added to yours. Other kinds of gear have no weight field.

## [0.15.2] - 2026-12-05

### Fixed
- A link inside the vault's photos folder that leads back into it no longer
  slows down every unlock (#330). The walk went round the loop until the
  system gave up, taking seconds for one such link and far longer for two,
  and turning encryption off then refused, naming a path of repeated folders.
  Each folder is now walked once. A link from the photos folder to the vault
  itself, or to a folder above it, no longer leads encryption to the vault's
  own lock file, without which the vault could not be opened again.
- Encrypting photos no longer takes the user's own files behind a link (#353).
  A link in the vault's photos folder to a folder outside the vault, such as
  the home folder, led encryption to everything there. Behind a link, only
  the vault's own photos and thumbnails are encrypted now; a photos folder
  moved whole to another drive is still encrypted as before. A link to a
  photo inside the vault no longer dangles once the photo is encrypted, and
  no longer stops encryption from being turned off.
- When turning encryption off is refused because something in the vault
  does not open, the message now speaks of folders as well as files, and
  says to connect the drive they are on (#331). It names ten of them; a
  "Copy the list" button under it copies every one, a path a line.

### Security
- A crash while turning encryption off no longer leaves files unencrypted in
  a vault that still asks for its password (#329). Turning it off marks the
  vault as unencrypted before it decrypts the files; after a crash in between,
  the activity files and photos it had decrypted stayed in plaintext, and new
  imports were written in plaintext too. Now the next unlock encrypts them
  again, and a second attempt to turn encryption off that fails does the same.
- A crash while turning encryption off that came after everything had been
  decrypted, with only the last step left, is finished at the next unlock,
  and a notice says so (#351). Before, the files were encrypted again while
  the database stayed decrypted, a mix nobody asked for.

## [0.15.1] - 2026-12-04

### Fixed
- A right-click no longer opens the system menu with "Back" and "Reload"
  (#344). "Reload" reloaded the whole app, and could disturb a ride in
  progress; on a link, such as the map's attribution, "Open Link" could take
  the window away from the app. The menu stays where it helps: in text fields
  and on the selected text you click.

### Security
- A plugin no longer gets a permission you did not agree to when Syzify
  learns it (#340). A permission an older Syzify did not know was shown as
  its raw name and granted nothing; once an update knew it, a plugin turned
  on before held it. Now such a plugin is turned off until you enable it
  again. This release does it once for plugins turned on before 0.15.0
  learnt "Local date, time and time zone" and "Which days of all-day
  monitoring are stored": a plugin that asks for either is off after the
  update, even if you turned it on under 0.15.0. When that happens, a notice
  names the plugin and what it now holds, once (#347).
- The permissions a plugin is not turned on with stay marked "new" on the
  Plugins screen until you enable it, after a restart too (#336, #340).

## [0.15.0] - 2026-12-04

### Added
- Plugins can read the time (#333). `host_now` gives any plugin the time in
  UTC. `host_local_now` gives the user's local date, time and offset from UTC,
  under a new `read:timezone` permission that the Plugins screen shows. A sync
  plugin needs it to know which day is "today"; until now it had to take the
  date from a server's `Date` header.
- A plugin can get a network failure back instead of being stopped (#335). A
  `host_http` request with `"errors": "value"` hands a timeout, a failed or
  broken connection, a spent time budget or an oversized response back to the
  plugin, with its kind. The plugin can then end its sync round cleanly or try
  again later: the network now stops 2 s before the plugin's time is up, to
  leave it that time. A host the plugin may not reach and a malformed request
  still stop it, and requests without the flag work as before.
- A sync plugin can ask which days of all-day monitoring the vault has and
  whether each night is complete (#334). It does this through
  `host_query {"kind": "monitoring"}`, under a new `read:monitoring`
  permission. The answer carries no heart rate, stress or steps. A wellness
  sync can now skip the days it already has, and tell the user to sync again
  after waking.

### Security
- Updating a plugin to a version that asks for more permissions now turns it
  off. A message names the new permissions, and the Plugins screen marks them
  until you turn it on (#336). Until now an enabled plugin got them without
  asking. An update that asks for the same permissions or fewer stays on.

## [0.14.1] - 2026-12-02

### Fixed
- Turning encryption off no longer leaves the vault half-decrypted when a file
  cannot be opened (#211). Syzify first opens every encrypted file under `raw/`
  and `photos/`; if one does not open, or a folder there cannot be looked into,
  nothing changes and the dialog names it (ten at most). The database is now
  decrypted last. If a later step fails, Syzify tries to encrypt again what it
  had decrypted, and the next unlock can finish what is left. The dialog no
  longer puts "Wrong password or error" before every error.
- A file that could not be encrypted no longer keeps the files after it in
  plaintext when encryption is turned on or the vault is unlocked (#211).
- If turning encryption off failed at the database, the vault could refuse the
  right password from then on (#211). Syzify now looks at the database file
  itself before it notes it as encrypted. A vault this has already happened to
  is not repaired. A missing database is now an error when you unlock a vault
  whose database is encrypted, instead of an empty one made in its place.
- A disk that fills up while a file is encrypted or decrypted no longer leaves
  a cut-short copy, which the next unlock could encrypt over the good one. The
  same goes for `vault.lock`, without which the password opens nothing (#211).
- In a vault kept in iCloud Drive, the `.icloud` placeholders that older macOS
  versions leave for files not downloaded are no longer encrypted and deleted
  (#211).

## [0.14.0] - 2026-11-25

### Added
- Where the GPS was lost, the map and the share image draw a dashed straight
  line across a gap when the way is plain (#262): no longer than 5 km, ridden at
  about the speed around it, and straight on along a straight track on both
  sides. Any other gap stays a break. The app has no road data, so the line is a
  guess and can cut a corner, and nothing else changes: an exported GPX, the
  distance and the "no GPS" notice stay as they were. Activities already in the
  vault get it too, without a re-import.
- Indoor rides on a smart trainer, on macOS (#269). The new Indoor ride screen
  finds the trainer, power pedals and a heart rate strap over Bluetooth or an
  ANT+ USB stick (#271, #277) and records the ride, with laps and a pause
  (#272, #273). The ride lands in the library as an indoor ride through the
  normal import, with all its analytics. The Mac stays awake during a ride.
  - ERG mode (#274, #285): the trainer holds a target power whatever your
    cadence, down to about 40 rpm. The target waits until you pedal, at the
    start and after a pause. Syzify keeps sending it and checks by the
    trainer's watts that it is held, since a trainer may say it is while it is
    not. Below that, or when the ride is paused, the brake is let go.
  - With power pedals, ERG holds the target by the pedals' watts (power match,
    #275): an Elite Avanti read up to about 25 W below its pedals at a high
    cadence, and the correction is at most 30 W. An Assioma Duo's two
    Bluetooth pedals are one power source (#284). The pedals' left/right
    balance is recorded too: the ride's shows in Cycling Dynamics, each
    second's is kept in the ride's file (#320).
  - Zwift workouts (.zwo) from a folder you choose ride in ERG, interval by
    interval and with their messages (#276). The watts are set from the FTP of
    your latest ride; without one a workout cannot start. Running workouts and
    workouts by distance are not supported.
  - A dropped link is ridden through (#271, #277): the trainer is reconnected
    by itself and the target sent again. A trainer that says it cannot hold a
    target power is ridden free (#292).
  - A ride cut short by a crash, a force quit, a quit from the Dock or a Mac
    that shut down is kept on disk, and the Indoor ride screen can finish or
    discard it later (#272). Quitting with Cmd+Q or closing the window during
    a ride finishes the ride first; a restart, an update, a backup or a
    restore is refused until the ride is finished or discarded (#281).
  - Only an Elite Avanti has been tried. Another trainer that speaks Bluetooth
    FTMS or ANT+ FE-C gets cautious generic settings and has not been tried.
  - The downloaded app comes with the ANT+ network key; a build from source
    asks for it once. Windows and Linux do not show the screen.
- A ride or run with a heart rate but no heart rate zones from its device (a
  Zwift ride, Syzify's own indoor ride, a GPX) shows them in Time in Zones, and
  its charts colour the heart rate by zone (#298). Activities already in the
  vault get them too. The zones are worked out from the heart rate, on the zone
  tops of your latest ride (for a run, run) at or before it, else of your
  latest activity of any sport.

### Fixed
- On macOS 27, a file dropped on the window was not taken: no import, no
  overlay (#316). The app is built on Tauri 2.12 now, whose WebView reads the
  dropped files the way macOS hands them out today.
- Zwift rides, Syzify's own indoor rides and any other ride or run with a
  heart rate but no heart rate zones from its device count in the recovery
  index's load, past ones included (#294, #313). Yesterday's TSS and CTL left
  them out, so CTL may come out higher. Their load is worked out from their
  heart rate, on the same zone tops as Time in Zones. Another sport, a swim, a
  walk or a triathlon file in one piece, counts only by the zones its device
  recorded. The time a ride was recorded twice, by Zwift and a bike computer
  for instance, counts once.
- A Zwift activity no longer shows a garbled device name such as "t[$" (#267).
  Zwift fills the device name field of its FIT files with random bytes, and now
  and then they read as text; they are ignored now, and so is a FIT device name
  with a control character in it. Zwift activities already named that way read
  "Zwift" after the next launch.
- Two activities recorded one after the other within 5 minutes are no longer
  imported as one (#307). A second short ride, begun after the first had ended
  and about as long, was taken for a copy of the first and did not show up.
  Two activities are a copy of each other only if they were recorded at the
  same time.

### Security
- From this version on, an update is installed only if its signature names
  the version it was signed for, and that version is the one the update feed
  announces (#322). The feed itself is not signed, so a tampered feed could
  otherwise have offered an older genuine release as a new one. Releases are
  now always signed with their version.

## [0.13.1] - 2026-11-02

### Fixed
- A virtual ride or run whose route starts over mid-activity, as a Zwift
  video route does at its finish, no longer draws a straight line across the
  course (#261). The map, the share image and an exported GPX break there, with
  a privacy zone too. The jump adds neither distance nor climbing to the charts
  and a chart selection, the auto laps, a virtual run's splits (timed again once
  on the first launch) or a new import's totals. A jump after a pause long enough
  to look ridden still counts. A file without a device summary, imported before
  or with its sport changed since, keeps the totals it has.

## [0.13.0] - 2026-10-31

### Added
- Tracks recorded where GPS is jammed or spoofed are cleaned on import
  (#256): a teleport across town, or a minute of fixes racing in loops
  at 100 km/h on flat ground, is dropped, and a ride, run, walk or hike
  keeps the route it could physically have taken (an open-water swim and
  a paddle too). A fast descent stays — the barometer shows it losing
  height — but without an altitude on the track a bike's fake loops
  can't be told from one and stay too. Only short pieces go: a track
  where a piece longer than three minutes would have to go is left as it
  is, teleport and all, since a jump looks the same on a train. Without a
  speed sensor, when the fixes dropped account for the device's excess,
  the distance, speeds and laps come from the cleaned track; a GPX, with
  no device figures, always takes the cleaned sum, and any file without
  a summary now counts its distance across gaps in the fixes too.
  The map, the share image and an exported GPX break the line where the
  GPS was gone instead of drawing it straight across, and the summary
  says how long that was. Only new imports are cleaned: activities
  already in the vault stay as they are. What the cleaning drops is kept
  in the vault for a later version. Skiing, sailing and other fast
  sports are left as they are.

### Documentation
- Syzify installs with Homebrew on macOS:
  `brew install --cask stasyanz/syzify/syzify` (README).

## [0.12.0] - 2026-10-28

### Added
- Syzify speaks Russian and Italian (#237). Pick the language in
  Settings → General → Language; System, the default, follows the
  system's languages (#231). Dates and numbers are written the
  language's way (#232), every screen is translated (#233–#235), and so
  are Syzify's own errors, the reason the vault did not open included
  (#236, #244). Legal texts and what plugins show stay as written.
  A title Syzify gave an activity, such as "Morning Run" or a merged
  "Triathlon", is shown in the language too («Утренний забег», «Corsa
  mattutina») while it stays English in the vault and in exports (#240);
  search finds it by the English words, not by the translated ones.

### Changed
- English now writes dates and times the US way ("Jan 5, 2026",
  "6:05 PM") instead of following the system's region — also on System
  when the system's language is not one Syzify has.
- Some English wording changed with the translation: an ellipsis is one
  character ("Loading…"), numbers in error messages are grouped ("2,000
  characters"), and the device chip says "Recorded with …".

### Fixed
- The Full Disk Access hint now appears when macOS refuses access to a
  vault in Documents, Desktop or Downloads — it missed that refusal
  before (#244).
- Plugin warnings, the notices on a plugin's page and the similar-segment
  hint no longer show as light boxes in the dark theme (#248).

## [0.11.0] - 2026-10-19

### Added
- A virtual ride or run shows its course (#222): the track a simulator
  such as Zwift records is drawn on a blank canvas in place of the map,
  with the start and finish, the readings under the pointer and the
  elevation chart's selection, as on a ride outdoors. It is still not
  placed on the world map: a virtual world sits at made-up coordinates
  (Watopia lies in the Pacific), so there are no map tiles under it and no
  destination point to pick on it, and it still gets no place name, no
  segments and no Library map pin.
- An activity whose file carries power but no normalized power or FTP — a
  Zwift ride, a TCX with power — gets them (#224). Normalized power is
  worked out from the recorded power, pauses left out; the FTP is the one
  of your newest earlier activity of the same kind that had one (a trainer
  ride takes a road ride's, never a run's running-power FTP). IF, TSS and
  the power zones follow, so the power chart is colored by zone and the
  FTP can be corrected in Edit Activity, as on a Garmin ride. Whatever the
  device wrote stays as recorded. Activities already in the vault are
  filled once, at the first launch of this version.

### Fixed
- A heart rate, cadence or power of 0 in a file's summary no longer shows
  as a reading (#224): Zwift writes an average heart rate of 0 when no
  strap is paired, which showed as "0 bpm". A zero now means no reading
  for any heart rate, and for the activity's cadence and power; a lap or
  a record at 0 W or 0 rpm is still a lap spent coasting. Activities
  already in the vault are cleaned up too.
- Files that reach a watch folder while Syzify is closed, and a Garmin
  plugged in before it starts, are offered at the next launch (#221) —
  imported at once with auto-import on, in the "new files found" banner
  otherwise. The folder watcher and the device monitor only noticed
  changes made while the app ran, so such files waited for Import Now.
  A watch-folder file is offered when it changed since the previous launch
  and the vault does not hold its content: an activity you deleted does
  not come back, and a file that fails to import is not offered launch
  after launch. The first launch of this version only sets that starting
  point. A device's files are checked against the vault alone, as when
  you plug it in: the watch dates a file by the ride, not by the copy.
  Files offered at a launch and then dismissed, or left unanswered, are
  found again by Import Now.
- A plugged-in Garmin Edge is recognised (#221). Its rides live in
  `Garmin/Activities`, while the device monitor only looked in a watch's
  `Garmin/Activity`, so an Edge was picked up only through a watch folder
  set on it by hand. Plugging a device in now offers only the files the
  vault does not hold, not every ride it ever recorded.
- The Power Curve no longer cuts the left edge of the "1,000" label on its
  watts axis (#219). The axis had a fixed width that fit labels up to
  three digits; it is now as wide as its widest label, like the other
  charts. The label appears once the scale reaches 1,000, that is, when
  the activity or the all-time best drawn in grey tops about 950 W — so
  one such record cut the label on every Power Curve of that sport.
- The exercise of a strength set is stored by its name (#213). A Garmin
  watch writes the category of a set as a list padded with "unknown", and
  the parser kept the raw dump of that list — `[UInt16(14), UInt16(14),
  UInt16(65534)]` — where it now stores `lateral_raise`. The first entry
  that names an exercise is taken; when the file also carries the
  exercise within the category, that is named from the category's own
  table (`seated_lateral_raise`, not a bare 24), and padding is no longer
  kept as a category called "unknown". Sets already in the vault are
  renamed at the next start from their original files, by position, and
  only from a file that decodes to the very sets the activity holds —
  the same count, each with the same type, duration, repetitions and
  weight. A raw dump whose file cannot be read stays and is tried again
  at the following start. Nothing else about a set changes. No screen shows sets yet, so the
  difference is in the stored data only.

## [0.10.1] - 2026-10-10

### Changed
- Turning encryption on encrypts all three parts — raw files, the
  database and photos — and the three checkboxes are gone (#209). A route
  is stored twice, in its original file and point by point in the
  database, so ticking only one of the two left every GPS point readable
  in the other while the app still asked for the password. A vault
  encrypted earlier with only some of the three keeps working; Settings →
  Vault names what it leaves readable and how to cover the rest: back up,
  then turn encryption off and on again. The map tile cache and installed
  plugins are outside encryption, as before.

## [0.10.0] - 2026-10-10

### Added
- Indoor and virtual rides are sports of their own (#189). A trainer
  with no course (Garmin "Indoor Cycling", a spin class) files as Indoor
  Ride, a smart trainer on a simulator (Garmin "Virtual Ride", Strava
  VirtualRide) as Virtual Ride, each with its own icon and color. They
  stay cycling for the power curve, bike gear and cadence zones, keep
  records of their own apart from the road, and do not combine into a
  triathlon. Rides already imported from a FIT file that names the
  trainer move over once at the next start, and the bike that is the
  default for Ride becomes the default for both; a ride from a TCX or
  GPX file carries no trainer kind and stays a Ride — the sport badge
  changes it. An indoor ride shows no elevation gain (a barometer drifts
  in a room), a virtual ride keeps its simulated climb. Import dedup now
  matches within a sport's family — a ride against its trainer kinds and
  mountain bike, a run against treadmill and trail run — so the same
  workout filed under two kinds by two files lands once. A virtual
  ride's course is simulated (#190), so it draws no map, is left off the
  library map, is never geocoded, and neither matches nor saves a
  segment; the segment efforts one earned while it was a Ride are taken
  off once at the next start and whenever the badge turns a ride into a
  virtual ride, and so is the place name — only while location lookup is
  on, since with it off every name is one you typed.
- A run on a simulator is a sport of its own, Virtual Run (#192): Garmin
  "Virtual Run", Strava VirtualRun, with its own icon and color. It
  counts as running for pace, best efforts, shoes, the power curve and
  dedup, keeps records of its own apart from the road, and is no leg of
  a triathlon. Like a virtual ride its course is simulated, so it draws
  no map, names no place and matches no segment. Runs already imported
  from a FIT file that names the simulator move over once at the next
  start, with the shoes that are the default for Run; the segment
  efforts they earned as a Run go, and so does the place name while
  location lookup is on.

### Fixed
- Chart tooltips stay inside their card (#206). Hovering near either end
  of the Power Curve or an activity chart, or selecting a stretch at the
  edge of the elevation profile, used to cut half the label off; the
  label now stays centred over the cursor and stops at the card's edge.
- One broken file inside a Runkeeper export no longer fails the whole
  import (#203). A file past its size limit, one whose data is damaged
  or packed in a way the importer can't open, or one whose name the
  system refuses is listed among the failures, and every other activity
  in the export comes in. The export as a whole is still refused when it
  is too large or holds too many files — and a password-protected export
  now says so.
- A virtual ride or run could still pick up a place name: a location
  lookup already on its way when the sport changed wrote the answer
  anyway — and could overwrite a name typed meanwhile; so could picking
  a destination point. The answer now lands only on an activity still
  waiting for one. A segment saved from a virtual ride before such rides
  had a sport of their own sat on the Segments page drawn on the
  simulator's world — and where that world sits on real ground (Zwift's
  London or Richmond) it could even catch a real ride. While its source
  is virtual it is now left off every list, matched against nothing and
  shown on no activity page; it comes back if the sport is changed back,
  and goes with the virtual activity when that is deleted (#198).
- A failure raised inside the app itself, not by the backend — a file
  dialog that would not open, a JS-side error — read as "Error: …" in
  the remaining messages that formatted it themselves (#182): switching
  or moving the vault, unlocking it, backup, restore and the encryption
  switches, a data-source import, watch folders and their auto-import,
  plugin install, enable and uninstall, a plugin's action and a plugin
  widget that cannot render, the legal text pane, opening the email
  client for feedback, deleting monitoring data, merging a triathlon,
  unmerging one and renaming an activity now all say the message alone,
  whichever side raised it. The backend's own refusals always read
  right; a failed file dialog on plugin install is now reported as a
  failed install instead of being dropped.
- A refused action said "undefined" instead of why (#174): changing the
  sport from the badge, editing or deleting an activity, deleting,
  captioning or reordering photos, saving or assigning gear, and a
  failed import or photo drop all read the message off an error the
  backend had sent as plain text. Every toast now carries the backend's
  words.
- The climb colors under the elevation profile now read on both themes
  (#126): the dark theme gets a ladder of its own, from pale gold down
  to a wall red that still stands out against the dark card (the old
  wall red was the least visible band there, under 2:1), and the light
  theme's ladder starts from a deeper ochre instead of a gold that was
  the palest thing on the white card. Every step clears 3:1 against its
  card and sits a clear notch of lightness below the one before it, so
  the bands tell apart by lightness alone — measured under simulated
  red-green color blindness too.
- The destination flag now shows for a point a few metres off the track
  (#185): a road-level place or a point set by an earlier version sits
  up to ~30 m from the nearest track vertex, and the flag demanded the
  vertex itself. It uses the same radius a click uses to mean a route
  point, so a typed locality gets a flag only when the route passes
  within that radius of it.

## [0.9.0] - 2026-10-02

### Added
- Settings gets a Garage tab, right after Vault (#164): the bikes, shoes
  and other gear your activities are done on, each with the mileage its
  activities add up to — continued from the mileage it had before
  Syzify — hours, climbing, activity count and last use. An item can carry
  a "replace at" distance that shows as a wear bar, be the default for
  chosen sports, and be retired without losing its history; deleting one
  leaves its activities in place. The first stage of gear tracking
  (#163).
- Activities carry their gear (#165): a Gear field in Edit Activity
  offering the items that fit the sport, a chip next to the device in
  the activity header, and the sport's default item on every new import.
  The chip opens a menu of the items that fit the sport, and a pick is
  written at once; an activity without gear shows a muted chip named
  for what its sport takes — "Bike" on a ride, "Shoes" on a run — as
  the way in when there is gear that fits, and a multisport event
  shows none (#172).
  The Garage card offers "Assign to all Ride activities since 1 Jan
  2024" — the item's default sports from its purchase date on, only
  activities without gear — so the history gets its mileage in one
  click. A multisport event carries no gear of its own (its aggregate
  spans several sports); its legs do. For plugins, the activity rows
  that `host_query` returns gain `gear_id`.
- The library filters get a Gear facet (#166): every item with its
  activity count, retired ones marked, plus "No gear"; the list,
  calendar and map honour it, and it counts toward the active-filter
  badge. In the list, once a filter narrows the library, the drawer
  offers to put every matching activity on one item: the confirmation
  says how many will change and which other items they leave ("2 from
  Gravel will be moved"); the ones already on it and multisport events
  are left out. The Garage card's wear bar now shows its numbers on
  hover ("7305.82 km of 8000.00 km · 91 %").
- Gear can be assigned by rule (#167): an item can say "put new
  activities on me when the profile is ROAD" or "… when this sensor is
  paired", chosen from the profiles and sensors the vault's FIT files
  carried — the activity profile the device recorded under ("ROAD" on
  an Edge, "Bike" or "Run" on a watch) and every paired sensor with its
  serial. A rule only fires for a sport the item's kind takes, so the
  heart-rate strap worn on every workout cannot put the runs on the
  bike. A rule wins over the sport default at import, a profile rule
  over a sensor rule, and neither puts an activity on an item bought
  after it. "Apply rules" in the Garage puts them over the history, for
  the activities without gear. Existing activities get their profile and
  sensors filled in once at startup from their stored files — once the
  activities are unlocked, for an encrypted vault.
- The dashboard reminds you of gear that is wearing out (#168): a "Gear
  wear" card lists the items in use at or past 80 % of their "replace
  at" distance, most worn first — "Pegasus · 700.00 km of 800.00 km ·
  87 %", red once past the limit — and a row opens the Garage. A
  warning, not a service log: retire the item or raise its limit to
  clear it.
- Plugins reach the Garage (#169): `host_query {"kind":"gear"}` returns
  every item with its totals, odometer and default sports under
  `read:activities`, and a new `gear:write` permission lets
  `host_set_activity_gear` put an activity on an item or take it off,
  with the app's own checks — a sync plugin can carry the gear a service
  assigned. `examples/plugins/gear-demo` shows both calls.

### Changed
- The "Set as destination point" menu on the route map opens on a
  plain click on the route, not only on a right-click (#179), and the
  point now shows on the activity page's map as a blue flag, with the
  location name on hover, that moves when a new point is set.

### Removed
- Activity tags (#157). They added nothing and cluttered the interface:
  the chips on list rows and on the activity page, the Tags editor in
  Edit Activity and the Tags filter are gone. Tags you had assigned are
  deleted when the vault is next opened; they were never part of any
  export. For plugins, the activity rows that `host_query` returns no
  longer carry the `tags` field, which was always empty.

### Fixed
- A trackpoint without an altitude reading is a gap in the elevation
  profile, not a point at sea level (#161): one dropped barometer sample
  on a mountain ride drew a spike to 0 m and stretched the axis to it.
  The line breaks over the hole and resumes after it, the axis follows
  the real readings, and the hover popup says there is no reading there.
  The pace chart gets the same treatment for stops, which it used to
  draw as a 0:00 /km spike at the top of its axis.
- The elevation profile of a flat ride is no longer a staircase (#159):
  a barometer writes altitude in 0.2 m steps, and with the axis hugging a
  few metres of drift every step was a ledge across the panel. The axis
  now spans at least 50 m, as Garmin Connect and Strava do, so a flat
  ride reads as a near-flat line and hills still fill the panel; nothing
  is smoothed or hidden, and a profile along the coast keeps its floor
  at sea level rather than hanging in the middle of an empty axis.
- The Vault tab of Settings was a few pixels narrower than the other
  tabs: it is the only one tall enough to scroll, and the scrollbar took
  its width from the cards. Every tab now reserves the scrollbar's
  space (#155).

## [0.8.0] - 2026-09-26

### Added
- Watch folders are back, in Settings → Vault (#152): folders scanned
  for new workout and monitoring files, Preview and Import Now, the
  auto-import switch with the "new files found" banner, and the
  background watcher that starts at launch and on every folder change.
  Import Now goes through the same path as a drop import: it refuses a
  locked vault, shows progress, recomputes monitoring once per day and
  starts geocoding.
- The library filters get a Device multi-select (#149): one option per
  model found in the vault, with its silhouette and activity count, plus
  "No device" for manual entries and plain GPX files. Several raw device
  strings that name the same model are one option. The list, calendar and
  map all honour it, and it counts toward the active-filter badge. The
  `get_detected_devices` command now counts activities without a device
  under an empty name and leaves merged-triathlon legs out, like the
  library does.
- The library list names the recording device in each row's meta line —
  a small silhouette and the model next to the date and location, the
  full name on hover (#147). The vault setting `library_show_device`
  set to "0" hides it (a Settings toggle is to follow).
- The activity header shows which device recorded the activity: a chip in
  the middle with a silhouette of its kind and the model — "fenix 6X Pro",
  "Edge 840", "Forerunner 265S" — and the full name on hover (#141). Every
  Garmin product the FIT profile knows is named from its enum key; other
  vendors show the name their file carries, with the silhouette picked by
  keyword (Edge, ELEMNT, Karoo → head unit; fenix, COROS, Suunto → watch).
  The FTP mismatch hint now names devices the same way. A file recorded
  by an app names the app; where the app runs on one kind of hardware
  (WorkOutDoors → Apple Watch) the chip shows that silhouette and says so
  on hover (#143).
- The activity page says when a ride was recorded with a different FTP
  than your recent rides — "Recorded with FTP 200 W on Edge 840 — your
  recent rides used 238 W (fenix 7)" — with a "Correct FTP" link straight
  into the fix (#139). "Recent" is what most of the last three rides with
  power used, so a device left at an old FTP stands out, old rides
  recorded under the FTP of their day are left alone, and a deliberate
  change is mentioned once or twice and then becomes the norm. A cross
  dismisses the hint for that ride, and the vault remembers it.
- Edit Activity can correct the FTP an activity was recorded with (#137):
  for activities with power, an FTP field prefilled with the file's value;
  changing it recomputes IF and TSS by the device's own formula on the
  timer time and rebuilds the power zones from the track — the file itself
  stays as recorded. A Garmin Edge still at an old FTP no longer leaves a
  ride with the wrong load for good.

### Fixed
- The recording device of a FIT activity is read from the file's creator
  (`file_id`, completed by the creator's `device_info`) instead of the
  first `device_info` message, which can be a paired sensor — a fenix
  ride whose file listed a peripheral first was filed as "Garmin 1620"
  and showed a bare "Garmin" chip (#144). This also means a file
  re-created by an app (Zwift, TrainerRoad) is credited to the app, as
  its `file_id` says, not to the watch it read from. Existing activities
  are corrected once at startup from their stored FIT files, encrypted
  vaults included.

### Changed
- Settings is split into tabs — General, Vault, Plugins, About — instead
  of one long column (#151). The plugin registry now lives in the Plugins
  tab (the old `/plugins` page redirects there); the license, version,
  update check and feedback links are in About. The open tab is part of
  the URL (`/settings?tab=vault`).

## [0.7.0] - 2026-09-15

### Added
- Edit Activity suggests locations while you type (#131): after a short
  pause and three characters, up to five matches with a context line to
  tell namesakes apart; arrow keys and Enter, or a click, pick one, and the
  pick saves its coordinates without a second lookup. A street or a
  housing complex is stored with its town ("Cebeci 7, Mahmutlar"), a town
  by its name alone; an empty answer says "No matches". Text saved without
  picking is filed under the locality of its best match with its parent
  ("Mahmutlar cebeci 6" → "Mahmutlar, Alanya"), where it used to take the
  match's own name ("Cebeci Towers"). Only with geocoding
  enabled in Settings — off, the field stays plain text as before; with no
  network or the service down, a warning says so once.
- The first, full-width chart card under the map can be stretched by its
  bottom-right grip, like the map, up to half again its height (#128); the
  height is remembered and belongs to the slot, so reordering charts keeps
  it.
- The elevation profile fills the area under a climb with the grade's
  color (#125): from 1.5 % up, the steeper the warmer, in the line's own
  palette and changing where the line does; flats and descents keep the
  altitude tints. Over a filled segment the tooltip shows the segment's
  average grade, one number for the whole band, and the band wears the
  color of that same number.

### Fixed
- A stop with a drifting barometer no longer reads as a 90 % grade on the
  elevation profile (#125): grades beyond 40 % are gaps, and the line and
  the fill paint the grade that owns most of the surrounding 300 m of
  road, counting a sample as climbing from three quarters of the
  threshold so a climb hovering around it is one band rather than
  slivers, and a band shorter than 100 m of road is not painted — a rough
  descent is no longer a barcode of colors, and a short pitch still
  counts as one.

### Changed
- The elevation line's first climb color now starts at 1.5 % (was 4 %), the
  same threshold as the new fill, that first step is a lighter gold, and a
  new amber step at 5 % separates a gentle run-in from a real drag (#125)
  — every imported activity's profile picks this up.

## [0.6.0] - 2026-09-09

### Added
- Time in Zones card on the activity page (#101), next to Cycling Dynamics:
  the device's heart-rate and power zones as Garmin Connect shows them —
  Z1–Z5 / Z1–Z7 with their ranges, time and share of the timer, a Heart
  rate / Power switch when a ride carries both. Time below zone 1 and above
  the maximum is left out, so the shares may add up to less than 100 %.
- Plugins can import files into the vault (#103): a new `import:files`
  permission and `host_import_file` host function run the app's own import
  pipeline on a file the plugin holds — deduplicated by hash, encrypted like
  a dropped file, the touched monitoring days recomputed once when the
  plugin's invocation ends (#106) — and the app's views refresh after it.
  The building block of sync plugins; `examples/plugins/paste-import`
  is the smallest one.
- Plugins reach the network through the app (#108): a `host_http` host
  function that follows redirects itself and checks every hop — not only
  the first request — against the hosts the plugin declared, keeps a
  cookie jar for the length of one call, and hands back the final
  response's headers as pairs (repeated ones survive), so a plugin can log
  in to a service the way a browser does. The
  built-in sandbox HTTP no longer gets any host; `examples/plugins/net-probe`
  shows the call, `smart-route` uses it.
- Plugins can keep secrets (#110): a `data:secret` permission and
  `host_secret_set` / `host_secret_get` host functions for the tokens a
  sync plugin holds. They are encrypted under the vault key whenever any
  part of the vault is encrypted, follow the key when encryption is turned
  on or off, and the Plugins screen says "stores secrets" on such a plugin
  — with a note while the vault is not encrypted, because then they are
  stored in the clear.
- A place to run a sync (#112): plugins can contribute a `sync.source` page,
  opened from Settings → Plugins → Sync, and a view may ask the host to call
  the plugin again right away (`continue`) — so a sync runs as rounds of
  ordinary invocations, one activity or one day each, with a Stop button
  and progress between them. `examples/plugins/sync-demo` shows the shape.
- Plugins can hand over a zip (#114): `host_import_file` expands a `.zip`
  on the host — every entry imported like a file of its own, deduplicated
  by hash, bounded like `.gz` — the shape Garmin's activity and wellness
  downloads come in.
- The Plugins card is back on the Settings screen (#116): sideload a
  plugin, enable it, and start a sync from its card.
- Plugin views can ask for a password (#117): an `input` of type
  `password` is masked.
- Plugin views can show a notice (#118): a callout with an info,
  warning or error level, so a refused sign-in or a stopped sync stands
  out from the rest of the page.

### Fixed
- Buttons in a plugin view no longer sit glued together: adjacent ones
  form a row with a gap (#120).

## [0.5.0] - 2026-09-06

### Added
- Garmin monitoring: drop the watch's Monitor files (the all-day
  `MYMD….FIT` files next to the activities) to import heart rate, stress,
  respiration, SpO2, steps and active minutes; the import summary reports
  the days covered and whether the newest day's night came along — a file
  the watch closed at midnight holds only the evening before, so the
  summary says "no night for Sep 6 yet, sync the watch after waking".
- Recovery index (#77): every night with a full heart-rate record gets a
  0–100 score from the night's heart rate against its 90-day baseline, the
  night's stress and yesterday's training load against the chronic load;
  three bands — Intervals OK (80+), Easy day (60–79), Rest (below 60). The
  dashboard calendar wears the band on the day's cell border, and the
  day's popup opens with the night's numbers above the workouts. Needs
  three recorded nights before the first score.
- Settings → Vault: "Monitoring data" shows what the watch's files cover
  and deletes a date range — the readings, the days and the Monitor files
  nothing else needs, whose hashes are freed so they can be imported again.
- Import: dropping a folder imports the workout and monitoring files in it
  (up to three levels deep, symlinks skipped).
- Settings: "Open another…" next to the vault location switches to a
  different existing vault without moving anything — the current vault stays
  on disk. The old "Change" button is now "Move…" and does what it always did.
- Activity charts: every metric chart (heart rate, power, cadence, speed or
  pace) draws its average as a dashed reference line with an `avg …` label,
  the same number the summary tiles show.

### Changed
- Settings → Encryption: the "Raw files" scope is labelled "Raw files
  (activities & monitoring)" — Monitor files are encrypted with the
  activities' files.

### Fixed
- Zone-colored bars (heart rate, power) painted every bar one zone too cool
  when the FIT file carried zone boundaries: Garmin's top bucket ceiling is
  a sentinel, not a boundary. Colors now follow the device's zone index —
  Z2 easy is gold, Z5 maximum is dark red, power Z3 tempo is teal.
- Calendars and the dashboard roll over to the new day at midnight on their
  own: the "today" mark moves, a calendar showing the current month follows
  a month change, and the This Week tiles and 7-day volume chart refetch
  for the new day (they used to show yesterday until something re-rendered).
- "Create new vault…" on the boot-error screen no longer creates a vault
  inside an existing one (picking the existing vault folder itself used to
  nest a fresh `Syzify` vault in it); it explains and asks for another folder.

## [0.4.0] - 2026-09-03

### Added
- Dashboard: the This Month stats also show total training hours.
- Segments: the page header sticks to the top while the list scrolls, and a
  search field filters segments by name.
- Dashboard: arrow keys page the training calendar's month, same as in the
  Library's calendar view.
- Segments: power where a ride carried a power meter — each effort shows its
  average watts (segment leaderboard and the activity's Segments panel), and
  the segment list gets a Power column with the best effort-average.
  Existing efforts are filled in once on first launch.

### Fixed
- The Segments page heading no longer sits detached below the title bar.
- The "Can't open your vault" screen now recognizes a vault last used by a
  newer version of Syzify: instead of a raw migration error it says what
  happened and offers to check for and install the update right there.

## [0.3.0] - 2026-08-30

### Added
- Power curve: activities with power data get a mean-max chart (best average
  power from 1 second to 1 hour, log time axis) drawn over the all-time best
  of the same kind of sport — running power never shadows cycling records.
  Hovering shows which activity holds the record for a window; clicking it
  opens that activity. Curves are computed on import, and existing
  activities are filled in once on first launch.
- Dashboard: the "This month" stats next to the training calendar now include
  total elevation gain for the shown month (hidden when there was no
  climbing).

### Changed
- Share image: the 16:9 crop preset now matches the photo's orientation —
  vertical photos get a vertical frame right away, no manual rotation needed.

## [0.2.0] - 2026-08-24

### Added
- Segments: drag-select a section of the elevation chart, right-click it and
  save it as a named segment. Every past and future workout over the same
  route is timed against it automatically. The activity page gets a Segments
  panel — click an effort to highlight it on the map and the chart — and the
  new Segments page in the sidebar lists all of them with rename, delete and
  a per-segment leaderboard.
- Elevation chart: drag-select a range to see its distance, elapsed time and
  average grade, with the matching part of the route highlighted on the map.
  The elevation line itself is now colored by grade, and the tooltip shows
  the grade under the cursor.
- Updates: Settings → General can check for a newer release and install it in
  one click — the update is downloaded from GitHub, cryptographically
  verified and applied with an automatic restart. Checking stays strictly
  manual: the app never phones home on its own.
- First run: an empty library now shows a short overlay pointing at workout
  import.

### Fixed
- The speed chart palette was upside down — top speed now reads green, not
  red.
- Drag-selecting on the elevation chart no longer zooms the synced charts
  below it.
- Double-clicking a chart clears the selection badge and the map highlight
  together.
- The segments table no longer shifts its columns when a leaderboard expands.

## [0.1.1] - 2026-08-21

### Added
- iPhone photos: HEIC/HEIF files can be attached to activities. On macOS they
  are converted to JPEG with the system tools (no extra dependencies), so the
  vault stays viewable on every platform; on Windows/Linux HEIC files are
  reported per-file as unsupported.

### Changed
- Adding photos by drag-and-drop now works anywhere on an activity page — no
  need to aim for the gallery box. Outside an activity page the window keeps
  importing workout files, and the drop overlay now says which of the two it
  will do.

### Fixed
- Photo previews ignored the EXIF orientation tag: vertical phone photos
  showed sideways thumbnails and distorted share crops. New photos are stored
  with the rotation applied, and existing thumbnails are regenerated once on
  first launch.
- Windows: map tiles and photos now load. Custom-protocol URLs (`tile://`,
  `photo://`) were built in the macOS-only form; WebView2 serves such
  protocols as `http://<proto>.localhost/…`, and the CSP additionally
  blocked those origins for images. macOS and Linux were unaffected.

## [0.1.0] - 2026-08-19

Initial public release.

- **Local-first training vault** — FIT and GPX import (plus Runkeeper archive
  import); everything lives on your machine, no account, no cloud.
- **Activity view** — route map, elevation/speed/heart-rate/power/cadence
  charts, training-zone breakdowns, cycling dynamics, laps, photos, in-place
  renaming.
- **Multisport** — triathlon activities with per-leg maps and charts and
  computed transitions.
- **Library** — list, calendar and map views with filtering; share-image
  export with cropping and privacy options.
- **Optional vault encryption** — separate scopes for activities, database
  and photos (SQLCipher).
- **Offline-friendly maps** — tile cache; online geocoding is opt-in and off
  by default.
- **Plugin system** — signed plugin packages running in a WebAssembly
  sandbox; the Syzify Plugin Exception lets authors license their plugins
  freely, including commercially.
- **Feedback** — GitHub Issues or email, right from the app.
