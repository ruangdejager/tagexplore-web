# Farmranger Tags

A map-first web app for Farmranger tag discovery. It reads each reader device's
raw syslog from the Farmranger API on that device's own schedule, parses the tag
discovery rounds out of it, stores every reading, and puts the result on a
satellite map with battery history behind it.

It is also the source of truth the Telegram tag bot now reads from (see
*Telegram bot integration* below), with the parts a chat window could not do:
pan and zoom over real imagery, click a tag for its full metadata, and chart
several tags' battery over any date range you choose.

## Telegram bot integration

This app is the only place Farmranger logs are scraped and parsed. The Telegram
tag bot no longer touches the logs at all — it reads one organisation's stored
data back over two small HTTP surfaces:

- **Read API** — `GET /api/bot/context` (the org, its dev/client level, and its
  tag whitelist) and `GET /api/bot/readings?from&to` (raw readings + round health
  in a window, which the bot rebuilds its discovery "sessions" from). Authed by a
  per-bot **bot access token** as `Authorization: Bearer <token>`; only the
  token's hash is stored (`bot_tokens` table), and it scopes strictly to one
  organisation at one level.
- **Provisioning API** — `GET /api/provision/orgs` and
  `POST | PATCH | DELETE /api/provision/tokens`, used by the bot's manager to
  attach a new bot to an organisation and set its level. Server-to-server, authed
  by a single shared secret `BOT_PROVISION_TOKEN`; **blank disables it entirely**,
  so a deployment not running the bot exposes nothing extra.

The web app shows nothing about the bot — this is purely a data feed.

## Access model

Three levels, in this order:

- **Organisation** — the unit everything hangs off. Devices belong to one, users
  belong to one, and the tag whitelist is per organisation.
- **User** — `user` sees only their own organisation's whitelisted tags; `admin`
  additionally manages organisations, users, devices and whitelists, and can
  look at any organisation from the header. Anyone may sign up, but a new
  account sees nothing until an admin places it in an organisation.
- **Device (IMEI)** — a reader, registered by an admin against one organisation.
  Everything a device hears is stored against that organisation. A TTN
  application is registered the same way, through a virtual reader — see
  *TTN LoRaWAN ingest*.

`FOUNDING_ADMIN_USERNAME` is promoted to admin on every boot, so there is always
a way in. It only ever grants, so demoting it later (once a second admin exists)
sticks.

There is deliberately no dev/client split yet — there is no behavioural
difference to gate on until the feature set settles. When there is, it lands as
another value in `UserRole` rather than as a new concept.

### Tags

**Tag ids** come in two widths. frtag2 tags keep their 16-bit id, 1–4 hex
characters as the firmware prints it (`3E1E`). frtag3 widened the radio id to
32 bits (wafer, lot hash, then the old 16-bit id as the low half), stored as
exactly 8 hex digits, zero-padded (`01A2ABCD`); a 5–7 digit id typed into the
whitelist or printed unpadded in a log is padded to 8. The two widths are never
matched: `01A2ABCD` and `ABCD` are different tags with separate histories,
because that low half collides between tags cut from the same wafer spot,
which is why the firmware widened it. An 8-digit id with a zero high half
(`0000ABCD`) is refused rather than taken as `ABCD`. The reader's FOTA
progress rows (`F9000000` … `F9F9F9F9`) are recognised by their `F9` lead byte
and never stored as tags.

A tag enters the system through a device: it appears in the parsed log, and its
readings are stored immediately. It becomes *visible* only once an admin adds it
to that organisation's whitelist. Tags heard but not whitelisted show up in
Admin → Tags as a queue to add with one click. Removing a tag drops the claim,
not the readings — adding it back brings its whole history with it.

Switching a whitelisted tag off in the main list is an **organisation** setting,
not a personal one, and any member may do it. It usually means "this one is
known to be inactive, stop counting it" — a fact about the tag rather than a
preference of whoever noticed — so a count of 27/28 that is really 27/27 reads
that way on every screen looking at that org, not only on the one that clicked.
Which *devices* are switched off is still per-user: that one really is "what I
want to look at right now".

## Live updates

The app has no Refresh button. New data announces itself: the API holds one
server-sent-events stream per open browser (`GET /api/events`, org-scoped by
the same session cookie as everything else), and a campaign landing on the
server publishes a one-line signal that every browser watching that
organisation answers by re-fetching. The frames carry no tag data, only "this
org has something new", so filtering stays in exactly one place. A slow poll
runs underneath as a fallback, which is what makes the app merely late rather
than wrong behind a proxy that eats SSE — and the LIVE badge goes amber and
says **reconnecting** when the stream is down, because with no button to fall
back on a quietly dead page must not look like a quiet farm.

## Ingest mode

Two paths bring readings in, and a device does not need both:

- **push** — the unit POSTs its tag-discovery campaign to us as CBOR (see
  *Push ingest* below). Nothing is scheduled: the data arrives when it arrives.
- **scrape** — we read the unit's syslog on the daily report schedule below.

`devices.ingest_mode` is `auto` by default, which resolves to *push* while the
unit has posted inside `PUSH_GRACE_MINUTES` (3 hours) and falls back to
scraping when it goes quiet — and because a scrape starts from the device's
newest stored bracket less the overlap, that fallback read backfills whatever
the silence cost. An admin can pin either mode in Admin → Devices; a pinned
`push` device never falls back, so its last-push time is shown in red once it
passes the grace.

## TTN LoRaWAN ingest

frtag3 tags in LoRaWAN mode skip the mesh and the reader: each collar tag
sends its own report to The Things Stack (TTN v3, EU868, OTAA, Class A) every
15 minutes, in the ~100 s before each UTC quarter hour. TTS forwards every
uplink to `POST /api/ingest/ttn`, and it is stored exactly as a basic-mode
reading from a mesh campaign would be — same `readings` row, hops/wave/link
null — so the map, battery history, whitelist and unclaimed-tag queue need
nothing new. The payload is decoded on the server; no TTS formatter is needed.

**Turning it on.** Set `TTN_WEBHOOK_TOKEN` to a long random secret
(`node -e "console.log(crypto.randomBytes(32).toString('base64url'))"`). While
it is blank the endpoint answers 404.

**Mapping an application to an organisation.** An uplink names no reader
IMEI, so the TTN *application* is what places it. In **Admin → LoRaWAN**, add
the application id exactly as the TTN console shows it and pick the
organisation. That creates a virtual reader, `ttn:<application id>`, pinned to
push, which every uplink from the application is stored against; it shows up
in Admin → Devices and the device list like any reader (no position, no
schedule). Moving the mapping to another organisation moves that reader and
its history with it. Unmapping refuses further uplinks but keeps what was
stored; delete the `ttn:` device in Admin → Devices to drop the history too.
An uplink from an unmapped application is refused with a 422 and logged.
(The same mapping is under `/api/admin/ttn-applications` for scripts.)

**Rounds.** All uplinks that arrive in one quarter hour form one basic-mode
round, keyed by the boundary at or after their arrival (`09:58:20` and
`09:59:40` both land on `10:00`). A later uplink in the slot adds its tag to
that round; the round's arrival time is the slot's first uplink. Discovery
counts label these rounds `LORAWAN TTN`. A repeat of the same DevEUI and frame
counter in the same slot is acknowledged and not stored again (TTS
redelivering a webhook); the slot is part of that key because every reboot
re-joins and restarts the counter at 0.

**Payload** (FPort 1, big endian; frtag3 `fr_app/Worker/LoRaWan/LoRaWan.h`):

| Bytes | Field | |
| --- | --- | --- |
| 0–3 | `deviceId` uint32 | the tag's mesh/LoRa id |
| 4–5 | `batMv` uint16 | stored as the reading's battery |
| 6 | flags | bit0 STILL (1 = still → movement state 1), bit1 GPS_VALID |
| 7 | `fwPatch` uint8 | |
| 8–11, 12–15 | lat, lon int32 µdeg | only with GPS_VALID (20-byte form) |
| 16–19 | `gpsAgeS` uint32 | only with GPS_VALID |

Any length but 8 or 20, or a length that disagrees with GPS_VALID, is refused
as malformed (400). RSSI is the best `rx_metadata[].rssi` across the gateways
that heard the uplink. The tag id is the full 32-bit `deviceId` as 8 hex
digits, zero-padded (`01A2ABCD`) — the same string the mesh paths store for
that tag (see *Tag ids* above).

**LSM100A trackers on FPort 2.** A second kind of tag shares the endpoint: the
LSM100A GNSS trackers (third-party R&D units, firmware 1.0.x) send a 39-byte
report on FPort 2, format byte `0x06`, every 15 minutes but not aligned to the
quarter hour. It is decoded in `apps/api/src/ingest/lsm100a.ts`, whose header
lists the full layout. The stored reading takes battery mV, the last known
position (int32 × 1e-7°; (0, 0) means none yet), its age as the GPS age, and
the firmware patch. There is no motion flag, so movement state is null.
Solar mV, temperature and the GNSS diagnostics are decoded but not stored. The
payload names no tag, so the tag id is the low 32 bits of the DevEUI
(`0080E11506B71DF1` → `06B71DF1`). Any other FPort 2 shape is refused as
malformed.

Responses: 200 for stored, duplicate, or deliberately ignored (join accepts
and other messages without `uplink_message`, FPorts other than 1 and 2) so TTS has nothing
to retry; 401 for a missing or wrong token; 400 malformed; 422 unmapped
application. TTS marks a webhook unhealthy after repeated failures and pauses
it for a while, so a run of 4xx (an unmapped application, say) is worth
fixing promptly rather than leaving.

**TTN console setup** (eu1 cluster):

1. *Applications → \<your application\> → Integrations → Webhooks → Add
   webhook → Custom webhook.*
2. Webhook ID: anything, e.g. `tagexplore`. Webhook format: **JSON**.
3. Base URL: the deployment's public URL, e.g. `https://<your-domain>`
   (no trailing path).
4. Additional headers: `Authorization` = `Bearer <TTN_WEBHOOK_TOKEN>`.
5. Enabled event types: tick **Uplink message** only, path
   `/api/ingest/ttn`. Leave every other message type off.
6. Save, then map the application in Admin → LoRaWAN.

To see decoded values in the TTN console's live data, paste
[`docs/ttn-uplink-formatter.js`](docs/ttn-uplink-formatter.js) in as the
application's uplink formatter (*Payload formatters → Uplink → Custom
Javascript formatter*). It is for viewing only; the server ignores
`decoded_payload`.

Without hardware, the endpoint can be exercised with a synthetic body:

```sh
curl -X POST "$BASE/api/ingest/ttn" \
  -H "Authorization: Bearer $TTN_WEBHOOK_TOKEN" -H 'Content-Type: application/json' \
  -d '{"end_device_ids":{"device_id":"collar-1","dev_eui":"0080E115000ABCDE",
       "application_ids":{"application_id":"<your-app-id>"}},
       "uplink_message":{"f_port":1,"f_cnt":1,"frm_payload":"AaKrzQ+sAgP9+kTwAR/H4AAAAF8=",
       "rx_metadata":[{"gateway_ids":{"gateway_id":"gw"},"rssi":-87,"snr":7.5}]}}'
```

That payload is tag `01A2ABCD`, 4012 mV, moving, at −33.93, 18.86 with a 95 s old
fix; TTN's console can also send the same bytes from *End devices → \<device\>
→ Messaging → Simulate uplink* once a device is registered.

## Reader position

A reader never reports its own position in the discovery data — not in a
scraped log block, not in a pushed campaign — so it is read off the events API
(`GET <base><imei>/events`, newest event only, same bearer token as the
settings API). That read used to ride along on a log scrape, which tied the
purple marker to the scrape schedule and would have frozen it entirely for a
push-only device. It now runs on its own every `POSITION_POLL_MINUTES`, for
every active reader whatever its ingest mode, and a landing campaign asks for
that reader's position straight away.

A cached fix is not automatically that discovery's position. It counts only if
it was reported within `DEVICE_POSITION_WINDOW_MINUTES` of the round — measured
against the round's real arrival time when it was pushed, or its bracket (plus
half a bracket of slack, since a bracket is not an exact time) when it was
scraped. Failing that, the chain falls to the ordinary tag carried by the same
animal as the reader, using its position *in that same round*; failing that,
the last known position is shown greyed and not pinging, and link lines stop
anchoring to it. The alternative — presenting a four-hour-old fix as where the
reader is now — is the one outcome worth engineering against.

## Learned device identities

Two things about a reader are needed but reported nowhere usable, so both are
worked out from the readings and both can be overridden by hand. A hand-typed
value is latched `manual` and inference never writes through it; clearing the
field hands it back. Admin → Devices shows every candidate with its evidence
and the reason it was or wasn't chosen.

- **Radio ID** — the id a tag names in its `RssiSrc` column when its data
  reached the reader directly. A pushed campaign states it outright
  (`primaryDeviceId`), so for a pushing unit this is reported, not guessed. A
  scraped one is voted on: everything heard on wave one reached the reader
  directly, so its `RssiSrc` names the reader — except that a candidate this
  same device *also heard as a tag* is a relay, since a reader never appears in
  its own discovery list.
- **Carried tag** — the ordinary tag on the same animal that carries the
  reader, which is what stands in when the reader's own fix does not apply. It
  is scored on being in every round, always on wave one, very strong and very
  stable, and is rejected if another reader in the org hears it just as well.

Where two answers are both real — two primaries reporting through one IMEI, or
two tags scoring alike — nothing is chosen and both are surfaced. Guessing
between two plausible answers is worse than saying there are two.

## Ingest schedule

Scraping follows each device's own daily report schedule, read from the settings
API (`GET <base><imei>/settings`, bearer token):

```
"dailyReportStartTime":   "04:10:00"
"dailyReportInterval":    "01:00:00"
"dailyReportCountPerDay": 19
```

That is a *bounded* series, not an open-ended repeat: 19 reports at 04:10,
05:10, … 22:10, then nothing until the next morning. Each report's log is read
`pollOffsetMinutes` later — 10 by default — so the fetches land at 04:20, 05:20,
… 22:20 and the device is left alone overnight. Times are Johannesburg
wall-clock, which is what the units report (`timezoneAdjust: 7200`).

Every device stores those four numbers, defaulted to exactly that fleet setting
so a newly registered device polls sensibly before its real settings have been
read. With `SETTINGS_API_TOKEN` set, the first three are refreshed from the
device itself every six hours; an admin can also edit all four by hand in
Admin → Devices, for a device whose settings cannot be read. A settings API that
is down never stops the log ingest — the stored schedule carries it.

A device with no readings yet is backfilled `BACKFILL_DAYS` back (7 by default),
a day per request. Every poll re-reads a few hours further back than strictly
needed, because devices upload a bracket late often enough to matter; the
readings primary key `(bracket, device, tag)` makes the re-read a no-op.

## Persistence

Every log fetch — scheduled, on a backfill, or from Admin → "Read now" — is
parsed and written to the database on the spot. Nothing is re-fetched to answer
a question: the map, the tag card and the battery chart all read stored rows, so
history survives restarts and stays queryable over any range regardless of what
the API still serves.

## Log parsing

`packages/core` holds the parser, ported from the bot and covered by the same
fixtures (`packages/core/test/fixtures/`). The awkward parts it handles:

- **Self-describing columns.** The device prints a CSV header under
  `Tag Discovery (advanced|basic):` and the column order has already changed
  between firmware versions, so it is read every time rather than assumed.
- **Undated anchors.** Firmware v2.1.x drops into minimal syslog mode around a
  discovery round, so the block header carries no date. Dates are carried onto
  those anchors from the ordinary log lines around them, forwards and backwards,
  stepping a day at each midnight rollover.
- **Retries.** A `LOG TIMEOUT` block is usually followed seconds later by a
  successful retry. Blocks are bracketed to the nearest 15 minutes and the
  timed-out one is dropped in favour of the retry; only a bracket where nothing
  succeeded is recorded as a timed-out round.
- **Non-tags.** A firmware transfer logs one-row "discoveries" with 8-character
  progress IDs. Those are not tags and are dropped.

## Layout

```
packages/core   parser, session merger, battery/age thresholds, shared API types
apps/api        Hono + node:sqlite: auth, admin, org-scoped queries, ingest
apps/web        React + Vite + Leaflet: map, sidebar, tag card, battery trends
apps/mobile     installable phone app at /m: alerts, tag list, map, push notifications
```

`node:sqlite` ships with Node, so there is no native module to compile and no
toolchain in the runtime image. Passwords are hashed with Node's own `scrypt`
for the same reason.

## Running it

```
npm install
cp .env.example .env
npm run dev
```

`npm run dev` starts four watchers — core, the API on :8787, the web app's Vite
on :5173 and the phone app's Vite on :5174 (at http://localhost:5174/m/), both
proxying `/api` to it. Open http://localhost:5173, sign up, and (as the founding
admin) add an organisation, a device IMEI, and the tag IDs that organisation may
see.

```
npm test          # parser, store, ingest, scheduler and auth tests
npm run typecheck
npm run build     # core -> api -> web -> mobile; the API then serves apps/web/dist at / and apps/mobile/dist at /m
```

## Phone app

`apps/mobile` is a separate, small front end for phones, served by the same API
at `/m/`. It uses the same login and endpoints as the desktop app, plus
`/api/push/*`, and shares no code or CSS with `apps/web`, so changing one never
moves the other. It has three tabs:

- **Map** (the default): tag dots without labels, and the count block with its
  count history. Tapping a history row shows that round on the map. For `dev`
  and `admin` accounts each row also has an ⓘ that opens the round's raw data,
  as on the desktop. Tapping a
  dot opens the same card as the desktop.
- **Tags**: every tag, with the same org-wide on/off switch as the desktop list.
- **Alerts**: the tags in alert.

The Farmranger logo and the organisation's name sit top left. With more than one
organisation, tapping the name opens a dropdown to switch. Notifications and
signing out are behind the person icon. Every sheet (tag card, settings) closes
by pulling it down.

Settings › Geofences draws the organisation's boundaries on the map.
For `dev` and `admin` accounts only, Settings › Map functions adds a second block under the count block, with link
view (which also shows the readers) or a heatmap of the last 7 days of GPS
fixes. Only one of those two can be on at a time. Both blocks shrink to
a pill with their ✕ and open again with a tap. These choices are remembered on
the phone only.

**Installing on an iPhone.** Open `https://<your-domain>/m/` in Safari, tap
Share › Add to Home Screen, then open Farmranger Tags from the new icon. It runs full
screen with no browser bars. An installed app keeps its own cookies, separate
from Safari, so sign in once inside it. Android Chrome offers to install the
app itself.

**Notifications.** In the installed app: person icon › Turn on notifications,
then Send a test. iOS only allows web push for a Home Screen app (iOS 16.4 or
later) and only over https, so this does not work from a Safari tab or a plain
`http://` dev server. To test it on a phone in development, tunnel the mobile
Vite server with ngrok.

The server works out alerts itself (`apps/api/src/push`), using the same rule as
the desktop alerts panel (`computeTagAlerts` in core): a tag is **still**, or has
**not been seen in 8h**, and only tags switched on for the organisation count.
It checks 30 s after new readings land and every `ALERT_CHECK_MINUTES` (10 by
default), since a tag going quiet sends nothing to react to.

- Each phone gets one notification when a tag *enters* an alert, not on every
  check while it stays there (`alert_state`).
- A tag flapping between moving and still notifies at most once every 6 h.
- Several new alerts in one check go out as a single notification.
- Opening the Alerts tab clears the app's notifications from the lock screen
  and Notification Centre. Tapping a notification opens that tab, so it clears
  them too. The home-screen badge keeps counting the alerts still active.

Each phone's subscription (`push_subscriptions`) follows one organisation, the
one chosen when notifications were turned on. It stops receiving alerts when
its owner leaves that organisation, and is deleted when the push service
reports it gone.

Web Push is implemented directly on `node:crypto` (VAPID plus RFC 8291
`aes128gcm`), not the `web-push` package. That package is CommonJS that
`require`s Node built-ins, which the single-file ESM server bundle cannot do.
The VAPID key pair comes from `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`. If both
are blank, a pair is generated on first boot and stored in the database. Keep
the pair stable: every phone's subscription is tied to it.

## Deploying

Same shape as the other services: build, attach a volume, point `DATA_DIR` at
it, and set `PUBLIC_BASE_URL` to the real https URL so the session cookie is
issued as Secure. `npm start` runs the built API, which serves the built web app
from the same origin — no separate static host, and no CORS.

### Railway

`railway.json` at the repo root already points Railway at `npm run build` /
`npm start` and `/api/health` for its healthcheck; `.nvmrc` pins the Node
version `node:sqlite` needs without `--experimental-sqlite`. What's still a
manual, per-project step:

1. **Create the service** from this repo (Railway auto-detects Node via
   Nixpacks; `railway.json` covers build/start/healthcheck).
2. **Attach a volume** to the service, mounted at e.g. `/data`. Without this
   the database lives on the container's own disk and is wiped on every
   redeploy.
3. **Set environment variables** (see `.env.example` for the full list —
   nothing in it is committed, all of it has to be set in Railway):
   - `DATA_DIR=/data` — wherever the volume is mounted.
   - `PUBLIC_BASE_URL=https://<the-railway-domain>` — required for the
     session cookie to be issued `Secure`; login silently does nothing over
     HTTP without it.
   - `FOUNDING_ADMIN_USERNAME` / `FOUNDING_ADMIN_PASSWORD` — the always-admin
     account created on first boot of a fresh database.
   - `SETTINGS_API_TOKEN` if device schedules should self-refresh from the
     Farmranger settings API; the logs API needs no key.
   - `BOT_PROVISION_TOKEN` — only if the Telegram bot connects here; set the same
     value on the bot's `WEB_PROVISION_TOKEN`. Leave unset to keep the
     provisioning API off.
   - `TTN_WEBHOOK_TOKEN` — only if frtag3 tags report over TTN; see
     *TTN LoRaWAN ingest*. Leave unset to keep `/api/ingest/ttn` off.
4. **Deploy**, then confirm `/api/health` returns `{"ok":true}` and login
   works with the founding admin.

### Carrying over the existing local database

A fresh volume starts with an empty database — the local one (wherever
`DATA_DIR` in `.env` points, gitignored, never pushed) has to be copied onto
the volume by hand once the service exists. Confirm the path first — see the
note on `DATA_DIR` above; a relative value can leave the real file somewhere
other than the plain `./data` it looks like at a glance.

1. Checkpoint the WAL into the main file first, so there is one clean file to
   copy rather than three (`tagexplore.db` / `-wal` / `-shm`). No `sqlite3`
   CLI needed — `node:sqlite` is already what the app itself uses:
   ```
   node -e "const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync(process.env.DB_PATH); db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); db.close();" DB_PATH=<path-to-tagexplore.db>
   ```
   (set `DB_PATH` however your shell does env vars for one command, e.g.
   `DB_PATH=... node -e ...` in bash, `$env:DB_PATH=...` then run it in
   PowerShell).
2. Copy it onto the volume. `railway ssh` opens a shell in the running
   container with the volume mounted; piping the file through it avoids
   needing any extra tooling in the image:
   ```
   railway ssh --service <service-name> -- "cat > /data/tagexplore.db" < <path-to-tagexplore.db>
   ```
   (`railway link` first if the CLI isn't already pointed at this project.)
3. Restart the service so it opens the copied file instead of whatever it
   created on first boot.

Do this before real traffic hits the new deploy — copying over a database
the live service already has open is asking for a corrupt file, not a
restore.
