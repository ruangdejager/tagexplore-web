import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import type {
  BatterySeries,
  DeviceIdentityCandidate,
  DeviceRow,
  DiscoveryCountPoint,
  DiscoveryDetail,
  DiscoveryPostDetail,
  DiscoveryReadingDetail,
  DiscoveryRoundDetail,
  DiscoveryMode,
  DiscoverySource,
  AlertHistoryEntry,
  GatewayReception,
  TagGatewayLink,
  LoRaWanUplinkRow,
  LoRaWanGateway,
  ManualGatewayRow,
  ModeMismatchRow,
  HistoryReading,
  GeofenceRegion,
  GpsPoint,
  IdentitySource,
  IngestMode,
  IngestRunRow,
  LinkReading,
  OrgAccessRequestRow,
  OrgTagRow,
  OrganisationRow,
  TagPosition,
  TagSnapshot,
  TtnApplicationRow,
  UnclaimedTagRow,
  UserRole,
} from '@tagexplore/core';

/**
 * Storage.
 *
 * `node:sqlite` ships with Node itself, so there is no native module to
 * compile — `npm install` works the same on a Windows laptop as in a slim
 * Docker image, and the runtime image needs no toolchain.
 *
 * It is loaded through `createRequire` rather than a static import because
 * esbuild's built-in list predates `node:sqlite`: it strips the `node:` prefix
 * on the way out, and a bare `sqlite` specifier doesn't resolve, so the bundled
 * server builds cleanly and then dies on startup. Resolving it at runtime keeps
 * the specifier intact. The type import above is erased at compile time, so it
 * costs nothing and we keep full type checking.
 */
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: typeof DatabaseSyncType;
};

/**
 * Enough for every fixed query the Store runs, with headroom for the variants
 * built per request (an IN list sized to the excluded devices, say), which are
 * what the LRU eviction is there to keep from growing without bound.
 */
const STATEMENT_CACHE_SIZE = 500;

/**
 * Makes `db.prepare` hand back an already-compiled statement for SQL it has
 * seen before, instead of parsing and planning it again on every call. The
 * Store prepares inline everywhere, so caching at this one seam covers all of
 * it without touching each query.
 *
 * Reusing a StatementSync is safe here because node:sqlite runs each
 * `get`/`all`/`run` to completion synchronously and nothing in the Store
 * changes per-statement settings or holds an `iterate()` open. Calls that pass
 * options go straight through uncached, since those options belong to that
 * one statement.
 */
function withStatementCache(db: DatabaseSyncType, max: number): DatabaseSyncType {
  const prepare = db.prepare.bind(db);
  const cache = new Map<string, ReturnType<DatabaseSyncType['prepare']>>();
  db.prepare = ((sql: string, ...rest: unknown[]) => {
    if (rest.length > 0) return (prepare as (...args: unknown[]) => ReturnType<DatabaseSyncType['prepare']>)(sql, ...rest);
    const hit = cache.get(sql);
    if (hit) {
      // Re-insert so Map order tracks recency and the oldest entry is first.
      cache.delete(sql);
      cache.set(sql, hit);
      return hit;
    }
    const stmt = prepare(sql);
    cache.set(sql, stmt);
    if (cache.size > max) cache.delete(cache.keys().next().value as string);
    return stmt;
  }) as DatabaseSyncType['prepare'];
  return db;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS organisations (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  created_at  INTEGER NOT NULL
);

-- org_id is legacy -- a user now belongs to zero or more organisations via
-- user_orgs below, backfilled from this column on first boot after the
-- change (see migrateUserOrgs). Left in place rather than dropped: it's dead
-- weight, but node:sqlite has no clean ALTER TABLE DROP COLUMN path worth the
-- risk for a column nothing reads or writes any more.
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'client',
  org_id        TEXT REFERENCES organisations(id) ON DELETE SET NULL,
  created_at    INTEGER NOT NULL
);

-- A user can be assigned to several organisations (an admin implicitly sees
-- all of them regardless of what's listed here — this table is about which
-- organisations a *non-admin* account may pick from).
CREATE TABLE IF NOT EXISTS user_orgs (
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id   TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, org_id)
);

CREATE INDEX IF NOT EXISTS user_orgs_org ON user_orgs(org_id);

CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

-- A user with no organisation asks to be placed in one; an admin approves or
-- rejects it. The partial unique index (not a plain UNIQUE on user_id) is what
-- lets a rejected request be followed by a fresh one, while still stopping a
-- second pending request from piling up behind the first.
CREATE TABLE IF NOT EXISTS org_access_requests (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id       TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  status       TEXT NOT NULL DEFAULT 'pending',
  created_at   INTEGER NOT NULL,
  resolved_at  INTEGER,
  resolved_by  TEXT REFERENCES users(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS org_requests_one_pending_per_user
  ON org_access_requests(user_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS org_requests_status ON org_access_requests(status);

-- A reader device, keyed by the IMEI the logs API is addressed with.
--
-- The schedule columns mirror the settings API's daily report fields: the
-- device makes report_count_per_day reports a day, the first
-- report_start_minute minutes past local midnight and each one
-- report_interval_minutes after the last. poll_offset_minutes is how long
-- after a report we wait before reading the log it produced.
--
-- The defaults are the fleet's current setting (19 hourly reports from 04:10,
-- read 10 minutes later), so a device polls sensibly from the moment it is
-- registered, before its real settings have been read.
CREATE TABLE IF NOT EXISTS devices (
  imei                    TEXT PRIMARY KEY,
  org_id                  TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  label                   TEXT NOT NULL DEFAULT '',
  active                  INTEGER NOT NULL DEFAULT 1,
  report_start_minute     INTEGER NOT NULL DEFAULT 250,
  report_interval_minutes INTEGER NOT NULL DEFAULT 60,
  report_count_per_day    INTEGER NOT NULL DEFAULT 19,
  poll_offset_minutes     INTEGER NOT NULL DEFAULT 10,
  last_ingest_at          INTEGER,
  last_ingest_status      TEXT,
  -- How this reader's readings arrive: 'push' for a unit that POSTs its CBOR
  -- campaigns to us, 'scrape' for one we read the syslog of, 'auto' (the
  -- default) to decide from whether it has pushed recently. The schedule
  -- columns above exist only to time a scrape, so they are dead settings on a
  -- reader that is effectively 'push'.
  ingest_mode             TEXT NOT NULL DEFAULT 'auto',
  -- The mesh radio id this reader identifies itself as inside a tag's own
  -- RssiSrc column. Lets the link-view map draw a tag's line all the way back
  -- to the reader itself when a tag reached it directly, not through another
  -- tag. Learned from device_identity_candidates below, or typed by an admin.
  radio_id                TEXT,
  -- Where radio_id's value came from. 'manual' is a latch: inference may never
  -- write through it. 'auto' means inference chose it and may revise it. NULL
  -- means it has never been set, so inference is free to fill it in — which is
  -- also what clearing the field in the admin panel returns it to, and how a
  -- reader is handed back to the inference.
  --
  -- The latch is on the source, not the value, so 'manual' with a NULL id is a
  -- state in its own right: an admin saying there is no such id, which the
  -- inference is shut out of exactly as if a value had been typed.
  radio_id_source         TEXT,
  -- The ordinary tag carried by the same animal that carries this reader: the
  -- answer to "where was this reader during that discovery" whenever the
  -- reader's own fix is too old to apply. Most readers have one; a reader that
  -- demonstrably does not is recorded as such by latching this NULL, so the
  -- inference stops offering the strongest tag it happens to hear.
  carried_tag_id          TEXT,
  carried_tag_source      TEXT,
  -- Last time the identity inference ran for this reader, so a restart does
  -- not re-run the whole fleet at once.
  identity_checked_at     INTEGER,
  -- The reader's own position — not reported in the discovery logs at all,
  -- so it's read separately off the events API and cached here.
  gps_lat                 REAL,
  gps_lon                 REAL,
  gps_updated_at          INTEGER,
  created_at              INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS devices_org ON devices(org_id);

-- Every reader position ever read off the events API, not just the latest —
-- lets a past discovery round be shown with the reader where it actually was
-- at that time, instead of wherever it is now.
CREATE TABLE IF NOT EXISTS device_positions (
  device_imei  TEXT NOT NULL REFERENCES devices(imei) ON DELETE CASCADE,
  lat          REAL NOT NULL,
  lon          REAL NOT NULL,
  reported_at  INTEGER NOT NULL,
  PRIMARY KEY (device_imei, reported_at)
);

-- The evidence behind a reader's two learned identities: the mesh radio id it
-- names itself by inside a tag's RssiSrc column, and the ordinary tag carried
-- by the same animal. Both are accumulated here from whatever the ingest paths
-- saw and only then promoted onto devices — so a promotion can always be
-- explained, and an admin who disagrees can see exactly what it reasoned from.
--
-- exact separates the two grades of evidence. A pushed CBOR campaign reports
-- its own primaryDeviceId directly, which is not a guess at all; everything
-- read out of a syslog is inferred from a vote across rounds. A device with
-- two exact radio candidates has two primaries reporting through it, which is
-- surfaced rather than guessed at — see infer/identity.ts.
CREATE TABLE IF NOT EXISTS device_identity_candidates (
  device_imei    TEXT NOT NULL REFERENCES devices(imei) ON DELETE CASCADE,
  -- 'radio' | 'carried'
  kind           TEXT NOT NULL,
  -- A tag id, in the same form readings are stored as: 1-4 hex characters
  -- (legacy 16-bit id) or 8 zero-padded hex digits (frtag3 32-bit id).
  value          TEXT NOT NULL,
  exact          INTEGER NOT NULL DEFAULT 0,
  -- Distinct discovery rounds this candidate was supported by.
  rounds         INTEGER NOT NULL DEFAULT 0,
  -- 0..1. Its share of the rounds seen on an exact candidate; the weighted
  -- score described in infer/identity.ts on an inferred one.
  score          REAL NOT NULL DEFAULT 0,
  -- JSON: the numbers behind the score, so the admin panel can show its work.
  evidence       TEXT,
  first_seen_at  INTEGER NOT NULL,
  last_seen_at   INTEGER NOT NULL,
  PRIMARY KEY (device_imei, kind, value)
);

CREATE INDEX IF NOT EXISTS device_identity_candidates_pick
  ON device_identity_candidates(device_imei, kind, score DESC);

-- The per-organisation tag whitelist, and the only thing that decides which
-- organisation a tag belongs to. A reader is just the way a tag's reading
-- reaches the server: a tag listed here is visible to this organisation
-- whichever reader heard it, its own or another organisation's, and the same
-- tag may be listed by more than one organisation.
CREATE TABLE IF NOT EXISTS org_tags (
  org_id      TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  tag_id      TEXT NOT NULL,
  label       TEXT,
  -- Switched off for this organisation, by anyone in it. Not a per-viewer
  -- preference: the point of switching a tag off is usually that it is known
  -- to be inactive, and a count of 27/28 that is really 27/27 should read that
  -- way for everyone rather than only for whoever noticed. It drops the tag
  -- from the map, from the unique-tag count's denominator and from the alerts
  -- panel, exactly as the old per-user toggle did — for the whole org.
  hidden      INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (org_id, tag_id)
);

-- Which organisations list a tag: the reverse of the primary key, for a
-- reading coming in through any reader.
CREATE INDEX IF NOT EXISTS org_tags_tag ON org_tags(tag_id);

-- Geofence boundaries, read off a reader's own events feed (never the
-- discovery logs) and cached per-organisation. region_id is the Farmranger
-- platform's own id, not one of ours — kept as the natural key alongside
-- org_id so re-ingesting the same region is a plain replace.
CREATE TABLE IF NOT EXISTS geofences (
  org_id       TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  region_id    TEXT NOT NULL,
  name         TEXT NOT NULL,
  color        TEXT,
  -- [[lat, lon], ...] — a JSON-encoded polygon, since SQLite has nowhere else to put one.
  coordinates  TEXT NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (org_id, region_id)
);

-- Which reader reported each geofence. A reader's events feed carries the full
-- set of regions it currently knows, so each poll *replaces* that reader's
-- rows here; a geofence no reader reports any more (edited into a new region,
-- or deleted on the platform) is then pruned from geofences above instead of
-- lingering beside its replacement.
CREATE TABLE IF NOT EXISTS geofence_sources (
  org_id       TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  region_id    TEXT NOT NULL,
  device_imei  TEXT NOT NULL REFERENCES devices(imei) ON DELETE CASCADE,
  PRIMARY KEY (org_id, region_id, device_imei)
);

CREATE INDEX IF NOT EXISTS geofence_sources_device ON geofence_sources(device_imei);

-- One row per (discovery round, reading device, tag). The primary key is what
-- makes ingest idempotent: every poll re-reads an overlapping window, and a
-- row that was already written is simply replaced with the same values.
CREATE TABLE IF NOT EXISTS readings (
  bracket_at      INTEGER NOT NULL,
  device_imei     TEXT NOT NULL REFERENCES devices(imei) ON DELETE CASCADE,
  tag_id          TEXT NOT NULL,
  battery_mv      INTEGER,
  rssi            INTEGER,
  hops            INTEGER,
  wave_count      INTEGER,
  movement_state  INTEGER,
  lat             REAL,
  lon             REAL,
  has_gps         INTEGER NOT NULL DEFAULT 0,
  fw_patch        INTEGER,
  gps_age_s       INTEGER,
  link_id         TEXT,
  -- The tag's trigger value: the 12th item of a newer advanced-mode CBOR
  -- record. NULL on anything older or any path that does not report it.
  triggers        INTEGER,
  -- Which ingest path wrote this row: 'cbor' for a campaign the unit POSTed
  -- to us, 'log' for one scraped back out of its syslog. Both paths are live
  -- and write the same key, so this is what decides precedence: a scraped row
  -- never overwrites a pushed one (see writeReadings).
  source          TEXT NOT NULL DEFAULT 'log',
  PRIMARY KEY (bracket_at, device_imei, tag_id)
);

-- Per-tag lookups, newest first. device_imei rides along so the org check and
-- the per-tag round count read the index alone, never the table. It replaces
-- the older (tag_id, bracket_at) index, a prefix of this one.
DROP INDEX IF EXISTS readings_tag_time;
CREATE INDEX IF NOT EXISTS readings_tag_time_device ON readings(tag_id, bracket_at, device_imei);
-- The two seeks tagSnapshots makes besides the latest reading: a tag's newest
-- GPS fix, and the newest reading that ends its still streak. Partial, so a
-- tag that rarely gets a fix is found without walking past every reading
-- that had none.
CREATE INDEX IF NOT EXISTS readings_tag_gps ON readings(tag_id, bracket_at, device_imei) WHERE has_gps = 1;
CREATE INDEX IF NOT EXISTS readings_tag_not_still ON readings(tag_id, bracket_at, device_imei) WHERE movement_state IS NOT 1;
CREATE INDEX IF NOT EXISTS readings_device_time ON readings(device_imei, bracket_at);
CREATE INDEX IF NOT EXISTS readings_gps ON readings(has_gps, bracket_at);

-- Per-device health for one discovery round: how many tags it heard, how long
-- it took, its own supply voltage. Kept separate from readings because it
-- describes the reader, not any tag.
CREATE TABLE IF NOT EXISTS rounds (
  bracket_at        INTEGER NOT NULL,
  device_imei       TEXT NOT NULL REFERENCES devices(imei) ON DELETE CASCADE,
  tag_count         INTEGER NOT NULL,
  -- On a 'cbor' round this is the firmware's own on-air measurement of the
  -- campaign, sent in the POST body. On a 'log' round it is still the older
  -- inference: bracket boundary to the round's last good block.
  duration_seconds  INTEGER,
  unit_battery_mv   INTEGER,
  reader_fw         TEXT,
  timed_out         INTEGER NOT NULL DEFAULT 0,
  -- Same meaning as readings.source, and the same precedence rule.
  source            TEXT NOT NULL DEFAULT 'log',
  -- Exactly when the campaign reached the server, for a pushed round. Null on
  -- a scraped one, which has no arrival time of its own: the only time it
  -- carries is the 15-minute bracket its blocks were bucketed into.
  received_at       INTEGER,
  PRIMARY KEY (bracket_at, device_imei)
);

-- One row per tag-discovery campaign pushed to us over the CBOR endpoint, as
-- opposed to scraped out of a syslog. This exists purely to dedupe: when our
-- 200 is lost on the way back the unit retries and posts the identical
-- campaign again, so the natural key it can be recognised by is which unit
-- reported it, which primary tag ran the campaign, and the session clock it
-- was stamped with. The readings themselves go into the readings table beside the
-- scraped ones — this is a receipt, not a second copy of the data.
CREATE TABLE IF NOT EXISTS tag_discovery_posts (
  device_imei        TEXT NOT NULL,
  primary_device_id  INTEGER NOT NULL,
  session_utc        INTEGER NOT NULL,
  received_at        INTEGER NOT NULL,
  bracket_at         INTEGER NOT NULL,
  mode               INTEGER NOT NULL,
  primary_version    INTEGER NOT NULL,
  record_count       INTEGER NOT NULL,
  byte_count         INTEGER NOT NULL,
  PRIMARY KEY (device_imei, primary_device_id, session_utc)
);

CREATE INDEX IF NOT EXISTS tag_discovery_posts_received ON tag_discovery_posts(received_at DESC);

-- A The Things Stack (TTN v3) application whose LoRaWAN uplinks belong to one
-- organisation. An uplink names no reader IMEI -- each collar tag reports
-- itself over the network -- so the mapping owns a virtual reader,
-- 'ttn:<application_id>', created alongside it. Readings and rounds are stored
-- against that device exactly as against a real reader, which is what keeps
-- the map, battery history, whitelist and unclaimed-tag queue working
-- unchanged. The organisation is the device's own org_id, never a second copy
-- here, so moving a mapping to another organisation is moving its device.
CREATE TABLE IF NOT EXISTS ttn_applications (
  application_id  TEXT PRIMARY KEY,
  device_imei     TEXT NOT NULL UNIQUE REFERENCES devices(imei) ON DELETE CASCADE,
  label           TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL
);

-- One receipt per stored LoRaWAN uplink: the dedupe for a webhook delivered
-- twice. The key is the frame counter *within a slot* rather than the counter
-- alone, because an OTAA rejoin resets f_cnt to 0 and a counter seen days ago
-- is a new uplink, not a repeat; a genuine repeat carries the same
-- received_at and so lands in the same slot.
CREATE TABLE IF NOT EXISTS ttn_uplinks (
  dev_eui         TEXT NOT NULL,
  f_cnt           INTEGER NOT NULL,
  bracket_at      INTEGER NOT NULL,
  application_id  TEXT NOT NULL,
  device_id       TEXT NOT NULL,
  device_imei     TEXT NOT NULL,
  tag_id          TEXT NOT NULL,
  received_at     INTEGER NOT NULL,
  rssi            INTEGER,
  gateway_count   INTEGER NOT NULL,
  payload_hex     TEXT NOT NULL,
  PRIMARY KEY (dev_eui, f_cnt, bracket_at)
);

CREATE INDEX IF NOT EXISTS ttn_uplinks_device ON ttn_uplinks(device_imei, received_at DESC);
CREATE INDEX IF NOT EXISTS ttn_uplinks_tag ON ttn_uplinks(tag_id, received_at DESC);

-- Every LoRaWAN gateway that has passed on one of our uplinks, with the
-- location it publishes (null when it keeps it private). Not owned by any
-- organisation: a community gateway can hear several.
CREATE TABLE IF NOT EXISTS ttn_gateways (
  gateway_id    TEXT PRIMARY KEY,
  eui           TEXT,
  lat           REAL,
  lon           REAL,
  altitude      REAL,
  last_seen_at  INTEGER NOT NULL
);

-- Which gateways heard which stored uplink, keyed like ttn_uplinks. What puts
-- a basic-mode tag's reading next to the base station it came in through.
CREATE TABLE IF NOT EXISTS ttn_uplink_gateways (
  dev_eui      TEXT NOT NULL,
  f_cnt        INTEGER NOT NULL,
  bracket_at   INTEGER NOT NULL,
  gateway_id   TEXT NOT NULL,
  device_imei  TEXT NOT NULL,
  tag_id       TEXT NOT NULL,
  received_at  INTEGER NOT NULL,
  rssi         REAL,
  snr          REAL,
  PRIMARY KEY (dev_eui, f_cnt, bracket_at, gateway_id)
);

CREATE INDEX IF NOT EXISTS ttn_uplink_gateways_device ON ttn_uplink_gateways(device_imei, received_at DESC);
CREATE INDEX IF NOT EXISTS ttn_uplink_gateways_tag ON ttn_uplink_gateways(tag_id, received_at DESC);

-- Gateways an admin placed on an organisation's map by hand, by coordinates
-- or by right-clicking the map. gateway_id ties one to a TTN gateway, whose
-- location this then overrides -- the fix for a gateway that keeps its own
-- location private. Without one it is a plain landmark.
CREATE TABLE IF NOT EXISTS manual_gateways (
  id          TEXT PRIMARY KEY,
  org_id      TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  gateway_id  TEXT,
  lat         REAL NOT NULL,
  lon         REAL NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS manual_gateways_org_gateway
  ON manual_gateways(org_id, gateway_id) WHERE gateway_id IS NOT NULL;

-- Data refused because it arrived in the discovery mode its organisation does
-- not run (organisations.discovery_mode). Nothing of the data itself is kept:
-- this is the list that tells the organisation something allocated to it is
-- configured for the other mode. One row per reader, sender and mode.
CREATE TABLE IF NOT EXISTS mode_mismatches (
  org_id          TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  device_imei     TEXT NOT NULL REFERENCES devices(imei) ON DELETE CASCADE,
  -- Primary tag of a pushed campaign, the tag of a LoRaWAN uplink, '' for a
  -- scraped log block.
  sender          TEXT NOT NULL,
  mode            TEXT NOT NULL,
  source          TEXT NOT NULL,
  detail          TEXT,
  first_seen_at   INTEGER NOT NULL,
  last_seen_at    INTEGER NOT NULL,
  rejected_count  INTEGER NOT NULL DEFAULT 0,
  reading_count   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, device_imei, sender, mode)
);

CREATE TABLE IF NOT EXISTS ingest_runs (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  device_imei      TEXT NOT NULL,
  started_at       INTEGER NOT NULL,
  finished_at      INTEGER,
  status           TEXT NOT NULL,
  blocks_parsed    INTEGER NOT NULL DEFAULT 0,
  readings_written INTEGER NOT NULL DEFAULT 0,
  error            TEXT
);

CREATE INDEX IF NOT EXISTS ingest_runs_device ON ingest_runs(device_imei, started_at DESC);

-- Single-row-per-key store for anything site-wide an admin can change.
CREATE TABLE IF NOT EXISTS app_settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- One row per user: their own map toggles (which tags are switched off, which
-- marker colour legend is active), so a preference set on one device is still
-- there on the next login rather than resetting every session.
CREATE TABLE IF NOT EXISTS user_preferences (
  user_id  TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  prefs    TEXT NOT NULL
);

-- Access tokens for the Telegram bot process. Each token grants a single
-- Telegram worker bot read-only access to exactly one organisation, at a
-- fixed level (dev = full technical view, client = reduced). The bot presents
-- the raw token as a bearer credential; only its hash is stored here, so a
-- leak of this table can't be replayed. This is the *only* coupling between
-- the two projects: the web app populates every table above from the logs,
-- the bot reads through these tokens and never touches a log itself.
CREATE TABLE IF NOT EXISTS bot_tokens (
  id            TEXT PRIMARY KEY,
  token_hash    TEXT NOT NULL UNIQUE,
  org_id        TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  level         TEXT NOT NULL DEFAULT 'client',
  label         TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER
);

CREATE INDEX IF NOT EXISTS bot_tokens_org ON bot_tokens(org_id);

-- One row per phone (or browser) that switched alert notifications on in the
-- mobile app. The endpoint is the push service URL the browser handed us and
-- is unique per installation, so it is the natural key: enabling again on the
-- same phone just refreshes the row. Each subscription follows one
-- organisation, the one picked when it was switched on.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint         TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id           TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  p256dh           TEXT NOT NULL,
  auth             TEXT NOT NULL,
  user_agent       TEXT,
  created_at       INTEGER NOT NULL,
  last_success_at  INTEGER,
  last_error       TEXT
);

CREATE INDEX IF NOT EXISTS push_subscriptions_org ON push_subscriptions(org_id);

-- Which alerts each organisation's tags are in right now, as the server last
-- worked them out. A notification goes out when a tag *enters* an alert, not
-- on every check while it stays in one, and this table is what tells the two
-- apart. Rows are kept (active = 0) once an alert clears so last_notified_at
-- survives, which is what stops a tag flapping between moving and still from
-- notifying every round.
CREATE TABLE IF NOT EXISTS alert_state (
  org_id            TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  tag_id            TEXT NOT NULL,
  kind              TEXT NOT NULL,
  active            INTEGER NOT NULL DEFAULT 1,
  since             INTEGER NOT NULL,
  last_notified_at  INTEGER,
  PRIMARY KEY (org_id, tag_id, kind)
);

-- Every alert episode, kept after it clears: one row from the moment a tag
-- entered an alert until it left it. ended_at is NULL while the alert is still
-- active. Written by the alert notifier, alongside alert_state, so the history
-- is the same server-side judgement the push notifications come from.
CREATE TABLE IF NOT EXISTS alert_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id      TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  tag_id      TEXT NOT NULL,
  kind        TEXT NOT NULL,
  started_at  INTEGER NOT NULL,
  ended_at    INTEGER,
  -- Where the alert was, while it lasted: the fix behind it, if it had one.
  lat         REAL,
  lon         REAL,
  fix_at      INTEGER
);

CREATE INDEX IF NOT EXISTS alert_history_org_ended ON alert_history(org_id, ended_at);
CREATE INDEX IF NOT EXISTS alert_history_open ON alert_history(org_id, tag_id, kind) WHERE ended_at IS NULL;
`;

export interface UserRow {
  id: string;
  username: string;
  passwordHash: string;
  role: UserRole;
  createdAt: number;
}

export interface SessionRow {
  id: string;
  userId: string;
  expiresAt: number;
}

/** A parsed reading, flattened to exactly what one `readings` row holds. */
export interface ReadingInput {
  bracketAt: number;
  deviceImei: string;
  tagId: string;
  batteryMv: number | null;
  rssi: number | null;
  hops: number | null;
  waveCount: number | null;
  movementState: number | null;
  lat: number | null;
  lon: number | null;
  hasGps: boolean;
  fwPatch: number | null;
  gpsAgeSeconds: number | null;
  linkId: string | null;
  /** The tag's trigger value; null when the ingest path or firmware has none. */
  triggers: number | null;
  /** Which ingest path produced this row — decides precedence on write. */
  source: DiscoverySource;
}

export interface RoundInput {
  bracketAt: number;
  deviceImei: string;
  tagCount: number;
  /**
   * The firmware's own on-air measurement on a `cbor` round; the older
   * bracket-to-last-block inference on a `log` one.
   */
  durationSeconds: number | null;
  unitBatteryMv: number | null;
  readerFw: string | null;
  timedOut: boolean;
  source: DiscoverySource;
  /** Exact server arrival time for a pushed round; null for a scraped one. */
  receivedAt: number | null;
}

export interface ReadingWindow {
  orgId: string;
  from: number;
  to: number;
}

/** One campaign pushed over the CBOR endpoint, ready to be written. */
export interface TagDiscoveryPostInput {
  deviceImei: string;
  primaryDeviceId: number;
  /**
   * `primaryDeviceId` in the hex form tag ids are stored as — which is exactly
   * what this reader's `radio_id` is, reported by the unit rather than guessed
   * at. Null when the raw value wasn't a usable id, in which case no identity
   * evidence is recorded.
   */
  primaryTagId: string | null;
  sessionUtc: number;
  receivedAt: number;
  /**
   * Where the round lands. With `anchorWindowMs` set this is only the
   * campaign's own moment, and the discovery it joins is resolved from it —
   * see `Store.resolveDiscoveryAnchor`. Without it, it is used verbatim.
   */
  bracketAt: number;
  /** How far either side of `bracketAt` an existing discovery may be joined. */
  anchorWindowMs?: number;
  mode: number;
  primaryVersion: number;
  byteCount: number;
  readings: ReadingInput[];
  round: RoundInput;
}

/** A stored receipt for one pushed campaign. */
export interface TagDiscoveryPostRow {
  deviceImei: string;
  primaryDeviceId: number;
  sessionUtc: number;
  receivedAt: number;
  bracketAt: number;
  mode: number;
  primaryVersion: number;
  recordCount: number;
  byteCount: number;
}

/** One decoded LoRaWAN uplink, ready to be written — see `Store.writeTtnUplink`. */
export interface TtnUplinkInput {
  applicationId: string;
  /** TTN's own end-device id — the name it was registered under in the console. */
  deviceId: string;
  /** Upper-case hex, as TTN reports it. */
  devEui: string;
  fCnt: number;
  receivedAt: number;
  gatewayCount: number;
  payloadHex: string;
  /** `bracketAt` is the slot, `deviceImei` the application's virtual reader. */
  reading: ReadingInput;
  /** Every gateway that heard it, as the network server listed them. */
  gateways?: TtnGatewayInput[];
}

export interface TtnGatewayInput {
  gatewayId: string;
  eui: string | null;
  lat: number | null;
  lon: number | null;
  altitude: number | null;
  rssi: number | null;
  snr: number | null;
}

/** A raw `readings` row, snake_case as SQLite returns it — what the bot API ships. */
export interface BotReadingRow {
  bracket_at: number;
  device_imei: string;
  tag_id: string;
  battery_mv: number | null;
  rssi: number | null;
  hops: number | null;
  wave_count: number | null;
  movement_state: number | null;
  lat: number | null;
  lon: number | null;
  has_gps: number;
  fw_patch: number | null;
  gps_age_s: number | null;
  link_id: string | null;
  triggers: number | null;
  /** Which ingest path wrote the row: `'cbor'` for a pushed campaign, `'log'` for a scraped one. */
  source: string;
}

/** A raw `rounds` row, snake_case as SQLite returns it. */
export interface BotRoundRow {
  bracket_at: number;
  device_imei: string;
  tag_count: number;
  duration_seconds: number | null;
  unit_battery_mv: number | null;
  reader_fw: string | null;
  timed_out: number;
  source: string;
  /** Exact server arrival time on a pushed round; null on a scraped one. */
  received_at: number | null;
}

/**
 * Make sure the site's one hard-coded admin is actually an admin, every boot.
 *
 * There is no invite flow or first-run wizard for the very first admin — it has
 * to come from somewhere — so this is that somewhere: idempotent, and it only
 * ever grants, never revokes, so demoting this account later (from the admin
 * panel, once there is a second admin to do the demoting) sticks instead of
 * being silently undone on the next restart.
 */
function bootstrapFoundingAdmin(db: DatabaseSyncType, username: string): void {
  const user = db
    .prepare('SELECT id, role FROM users WHERE username = ? COLLATE NOCASE')
    .get(username) as { id: string; role: string } | undefined;
  if (!user || user.role === 'admin') return;
  db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(user.id);
}

/**
 * `client` replaced the original role name `user` (now that `dev` exists
 * alongside it as a second non-admin label) — a one-line data fix for any
 * database created before the rename, since the schema's own `DEFAULT` only
 * affects rows inserted from here on.
 */
function migrateLegacyUserRole(db: DatabaseSyncType): void {
  db.exec("UPDATE users SET role = 'client' WHERE role = 'user'");
}

/**
 * One-time backfill from the old single `users.org_id` into `user_orgs`, for
 * a database that predates multi-org membership. `INSERT OR IGNORE` makes
 * this a no-op on every later boot once the row already exists.
 */
function migrateUserOrgs(db: DatabaseSyncType): void {
  db.exec(`
    INSERT OR IGNORE INTO user_orgs (user_id, org_id)
    SELECT id, org_id FROM users WHERE org_id IS NOT NULL
  `);
}

/**
 * Adds `readings.link_id` to a database created before newer firmware started
 * reporting it — `CREATE TABLE IF NOT EXISTS` above only shapes a brand-new
 * table, so an existing one needs its own `ALTER TABLE`, guarded by checking
 * `PRAGMA table_info` first since SQLite has no `ADD COLUMN IF NOT EXISTS`.
 */
function migrateReadingsLinkId(db: DatabaseSyncType): void {
  const columns = db.prepare('PRAGMA table_info(readings)').all() as Array<{ name: string }>;
  if (columns.some((c) => c.name === 'link_id')) return;
  db.exec('ALTER TABLE readings ADD COLUMN link_id TEXT');
}

/** Same idea as `migrateReadingsLinkId`, for the advanced record's appended `triggers` item. */
function migrateReadingsTriggers(db: DatabaseSyncType): void {
  const columns = db.prepare('PRAGMA table_info(readings)').all() as Array<{ name: string }>;
  if (columns.some((c) => c.name === 'triggers')) return;
  db.exec('ALTER TABLE readings ADD COLUMN triggers INTEGER');
}

/**
 * Same idea as `migrateReadingsLinkId`, for the two ingest paths telling
 * themselves apart. Every row that predates the column was written by the
 * log-scraping path, which is exactly what the `DEFAULT 'log'` backfills it
 * as — so no separate data fix is needed.
 */
/** `alert_history` gained a position after it first shipped. */
function migrateAlertHistoryPosition(db: DatabaseSyncType): void {
  const names = new Set((db.prepare('PRAGMA table_info(alert_history)').all() as Array<{ name: string }>).map((c) => c.name));
  if (!names.has('lat')) db.exec('ALTER TABLE alert_history ADD COLUMN lat REAL');
  if (!names.has('lon')) db.exec('ALTER TABLE alert_history ADD COLUMN lon REAL');
  if (!names.has('fix_at')) db.exec('ALTER TABLE alert_history ADD COLUMN fix_at INTEGER');
}

function migrateIngestSource(db: DatabaseSyncType): void {
  const readingColumns = db.prepare('PRAGMA table_info(readings)').all() as Array<{ name: string }>;
  if (!readingColumns.some((c) => c.name === 'source')) {
    db.exec("ALTER TABLE readings ADD COLUMN source TEXT NOT NULL DEFAULT 'log'");
  }
  const roundColumns = db.prepare('PRAGMA table_info(rounds)').all() as Array<{ name: string }>;
  const roundNames = new Set(roundColumns.map((c) => c.name));
  if (!roundNames.has('source')) db.exec("ALTER TABLE rounds ADD COLUMN source TEXT NOT NULL DEFAULT 'log'");
  if (!roundNames.has('received_at')) db.exec('ALTER TABLE rounds ADD COLUMN received_at INTEGER');
}

/** Same idea as `migrateReadingsLinkId`, for the reader's own radio id and cached position. */
function migrateDevicesRadioAndGps(db: DatabaseSyncType): void {
  const columns = db.prepare('PRAGMA table_info(devices)').all() as Array<{ name: string }>;
  const names = new Set(columns.map((c) => c.name));
  if (!names.has('radio_id')) db.exec('ALTER TABLE devices ADD COLUMN radio_id TEXT');
  if (!names.has('gps_lat')) db.exec('ALTER TABLE devices ADD COLUMN gps_lat REAL');
  if (!names.has('gps_lon')) db.exec('ALTER TABLE devices ADD COLUMN gps_lon REAL');
  if (!names.has('gps_updated_at')) db.exec('ALTER TABLE devices ADD COLUMN gps_updated_at INTEGER');
}

/**
 * Same idea again, for how a reader's readings arrive. Every device that
 * predates the column is left on `'auto'`, which decides from whether it has
 * pushed recently — so an existing fleet keeps scraping until the moment a
 * unit actually starts posting, with no separate data fix.
 */
function migrateDeviceIngestMode(db: DatabaseSyncType): void {
  const columns = db.prepare('PRAGMA table_info(devices)').all() as Array<{ name: string }>;
  if (columns.some((c) => c.name === 'ingest_mode')) return;
  db.exec("ALTER TABLE devices ADD COLUMN ingest_mode TEXT NOT NULL DEFAULT 'auto'");
}

/**
 * Moves the tag toggle from a per-user preference to a per-organisation one.
 *
 * The backfill matters as much as the column. Switching a tag off has always
 * meant "this one is known to be inactive, stop counting it" — a statement
 * about the tag, not a view preference — so the existing toggles are seeded
 * into the org rather than thrown away and left for someone to notice and
 * redo. A tag switched off by *anyone* in an organisation is switched off for
 * it: the union is the reading that loses no information, and any member can
 * switch one back on with a click.
 *
 * Guarded by a one-shot flag rather than by the column's absence, because the
 * seed must not re-run after someone deliberately switches a tag back on.
 */
function migrateOrgHiddenTags(db: DatabaseSyncType): void {
  const columns = db.prepare('PRAGMA table_info(org_tags)').all() as Array<{ name: string }>;
  if (!columns.some((c) => c.name === 'hidden')) {
    db.exec('ALTER TABLE org_tags ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0');
  }

  const done = db.prepare("SELECT value FROM app_settings WHERE key = 'orgHiddenTagsSeeded'").get() as
    | { value: string }
    | undefined;
  if (done) return;

  // `user_preferences.prefs` is a JSON blob; `json_each` over its
  // `hiddenTagIds` array is how each user's set is joined back to the
  // organisations they can actually see.
  db.exec(`
    UPDATE org_tags SET hidden = 1
     WHERE EXISTS (
       SELECT 1
         FROM user_preferences p
         JOIN user_orgs uo ON uo.user_id = p.user_id
         JOIN json_each(p.prefs, '$.hiddenTagIds') h
        WHERE uo.org_id = org_tags.org_id AND h.value = org_tags.tag_id
     )
  `);
  db.prepare("INSERT INTO app_settings (key, value) VALUES ('orgHiddenTagsSeeded', ?)").run(String(Date.now()));
}

/**
 * The two learned identities and where each one's value came from.
 *
 * The backfill at the end is the load-bearing part. Every `radio_id` already
 * in a database was typed by an admin, and without marking those `'manual'`
 * the first inference run would quietly overwrite the fleet's hand-set values.
 * It is safe to run on every boot rather than only alongside the ALTER,
 * because inference always writes its value and `'auto'` in the same
 * statement — so `radio_id IS NOT NULL AND radio_id_source IS NULL` can only
 * ever describe a hand-typed one.
 */
function migrateDeviceIdentity(db: DatabaseSyncType): void {
  const columns = db.prepare('PRAGMA table_info(devices)').all() as Array<{ name: string }>;
  const names = new Set(columns.map((c) => c.name));
  if (!names.has('radio_id_source')) db.exec('ALTER TABLE devices ADD COLUMN radio_id_source TEXT');
  if (!names.has('carried_tag_id')) db.exec('ALTER TABLE devices ADD COLUMN carried_tag_id TEXT');
  if (!names.has('carried_tag_source')) db.exec('ALTER TABLE devices ADD COLUMN carried_tag_source TEXT');
  if (!names.has('identity_checked_at')) db.exec('ALTER TABLE devices ADD COLUMN identity_checked_at INTEGER');
  db.exec("UPDATE devices SET radio_id_source = 'manual' WHERE radio_id IS NOT NULL AND radio_id_source IS NULL");
}

/**
 * Zero-pads every stored wide (32-bit) id to the 8 digits it is now always
 * written as (`formatTagId`, `normalizeTagId` in core).
 *
 * Before tag ids were widened, a value above `0xFFFF` was rendered unpadded
 * (`A1B2C3`, `1A2ABCD`). Readings never held one — every ingest path dropped
 * an id longer than 4 characters — but the columns that took an id straight
 * from the firmware did: a pushed campaign's primary as a radio-id candidate
 * (and so possibly `devices.radio_id`), and a tag's link id. Left unpadded
 * they would never match the same tag's padded id again. Only 5-7 character
 * all-hex values are touched, so a legacy 1-4 character id cannot be.
 *
 * One-shot, flagged in `app_settings`, because it scans the readings table.
 */
function migrateWideTagIds(db: DatabaseSyncType): void {
  const done = db.prepare("SELECT value FROM app_settings WHERE key = 'wideTagIdsPadded'").get();
  if (done) return;
  const unpadded = (column: string): string =>
    `length(${column}) BETWEEN 5 AND 7 AND ${column} NOT GLOB '*[^0-9A-F]*'`;
  const pad = (column: string): string => `substr('00000000' || ${column}, -8)`;
  db.exec('BEGIN');
  try {
    db.exec(`UPDATE readings SET link_id = ${pad('link_id')} WHERE ${unpadded('link_id')}`);
    db.exec(`UPDATE devices SET radio_id = ${pad('radio_id')} WHERE ${unpadded('radio_id')}`);
    db.exec(`UPDATE devices SET carried_tag_id = ${pad('carried_tag_id')} WHERE ${unpadded('carried_tag_id')}`);
    db.exec(`UPDATE OR IGNORE device_identity_candidates SET value = ${pad('value')} WHERE ${unpadded('value')}`);
    db.prepare("INSERT INTO app_settings (key, value) VALUES ('wideTagIdsPadded', ?)").run(String(Date.now()));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * The organisation's discovery mode, and its first value.
 *
 * Seeded once from what each organisation has actually received over the last
 * 30 days: an advanced-mode reading always carries a hop count, a basic-mode
 * one (a reader's basic campaign or a LoRaWAN uplink) never does. An
 * organisation that has only seen one is set to it; one that has seen both, or
 * nothing yet, is left unset for an admin to decide, and accepts both until
 * then.
 */
function migrateOrgDiscoveryMode(db: DatabaseSyncType): void {
  const columns = db.prepare('PRAGMA table_info(organisations)').all() as Array<{ name: string }>;
  if (!columns.some((c) => c.name === 'discovery_mode')) {
    db.exec('ALTER TABLE organisations ADD COLUMN discovery_mode TEXT');
  }

  const done = db.prepare("SELECT value FROM app_settings WHERE key = 'orgDiscoveryModeSeeded'").get();
  if (done) return;
  const since = Date.now() - 30 * 86_400_000;
  db.prepare(
    `UPDATE organisations SET discovery_mode = (
       SELECT CASE
                WHEN SUM(r.hops IS NOT NULL) > 0 AND SUM(r.hops IS NULL) = 0 THEN 'advanced'
                WHEN SUM(r.hops IS NULL) > 0 AND SUM(r.hops IS NOT NULL) = 0 THEN 'basic'
              END
         FROM readings r JOIN devices d ON d.imei = r.device_imei
        WHERE d.org_id = organisations.id AND r.bracket_at >= ?
     )
     WHERE discovery_mode IS NULL`,
  ).run(since);
  db.prepare("INSERT INTO app_settings (key, value) VALUES ('orgDiscoveryModeSeeded', ?)").run(String(Date.now()));
}

function asDiscoveryMode(value: unknown): DiscoveryMode | null {
  return value === 'advanced' || value === 'basic' ? value : null;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toBool(value: unknown): boolean {
  return Number(value) === 1;
}

/** Anything other than the values the two push paths write is the scraped path. */
function asDiscoverySource(value: unknown): DiscoverySource {
  return value === 'cbor' || value === 'ttn' ? value : 'log';
}

/** Anything unrecognised falls back to `'auto'`, the column's own default. */
function asIngestMode(value: unknown): IngestMode {
  return value === 'push' || value === 'scrape' ? value : 'auto';
}

/** Null means "never set", which is what leaves a field open to inference. */
function asIdentitySource(value: unknown): IdentitySource | null {
  return value === 'manual' || value === 'auto' ? value : null;
}

/**
 * A reading's reader, kept only when it is one of the organisation's own
 * devices, NULL otherwise.
 *
 * Which organisation a tag belongs to is decided by the whitelist alone: a
 * reader is only the way a tag's reading reached the server, and any reader,
 * whichever organisation it belongs to, can carry a tag another organisation
 * has whitelisted. Those readings are that other organisation's data. The
 * reader that carried them is not: its IMEI, and through it its position,
 * stay with the organisation that owns it. Every org-scoped query that
 * returns a reading's device goes through this, so the rule lives in one
 * place.
 */
function ownReaderSql(alias: string, orgParam = ':org'): string {
  return `CASE WHEN ${alias}.device_imei IN (SELECT imei FROM devices WHERE org_id = ${orgParam}) THEN ${alias}.device_imei END`;
}

export interface PushSubscriptionRow {
  endpoint: string;
  userId: string;
  orgId: string;
  p256dh: string;
  auth: string;
  userAgent: string | null;
  createdAt: number;
  lastSuccessAt: number | null;
  lastError: string | null;
}

interface RawPushSubscriptionRow {
  endpoint: string;
  user_id: string;
  org_id: string;
  p256dh: string;
  auth: string;
  user_agent: string | null;
  created_at: number;
  last_success_at: number | null;
  last_error: string | null;
}

function toPushSubscriptionRow(r: RawPushSubscriptionRow): PushSubscriptionRow {
  return {
    endpoint: r.endpoint,
    userId: r.user_id,
    orgId: r.org_id,
    p256dh: r.p256dh,
    auth: r.auth,
    userAgent: r.user_agent,
    createdAt: r.created_at,
    lastSuccessAt: r.last_success_at,
    lastError: r.last_error,
  };
}

export interface AlertStateRow {
  tagId: string;
  kind: string;
  active: boolean;
  since: number;
  lastNotifiedAt: number | null;
}

export class Store {
  private readonly db: DatabaseSyncType;

  constructor(dbPath: string, foundingAdminUsername: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = withStatementCache(new DatabaseSync(dbPath), STATEMENT_CACHE_SIZE);
    // WAL lets reads continue during a write, which matters because an ingest
    // run writes thousands of rows while people are panning the map.
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    // Under WAL, NORMAL only fsyncs at checkpoints: a power cut can lose the
    // last few commits but never corrupts the file, and every write stops
    // paying a full fsync. The rest trade a little memory for fewer disk reads
    // on the year-long snapshot scans; mmap is a ceiling, not an allocation.
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA cache_size = -65536;'); // 64 MiB
    this.db.exec('PRAGMA mmap_size = 268435456;'); // 256 MiB
    this.db.exec('PRAGMA temp_store = MEMORY;');
    this.db.exec(SCHEMA);
    migrateLegacyUserRole(this.db);
    migrateUserOrgs(this.db);
    migrateReadingsLinkId(this.db);
    migrateReadingsTriggers(this.db);
    migrateDevicesRadioAndGps(this.db);
    migrateDeviceIngestMode(this.db);
    migrateDeviceIdentity(this.db);
    migrateOrgHiddenTags(this.db);
    migrateIngestSource(this.db);
    migrateAlertHistoryPosition(this.db);
    migrateWideTagIds(this.db);
    migrateOrgDiscoveryMode(this.db);
    bootstrapFoundingAdmin(this.db, foundingAdminUsername);
  }

  close(): void {
    this.db.close();
  }

  // --- Organisations -------------------------------------------------------

  createOrg(id: string, name: string): void {
    this.db.prepare('INSERT INTO organisations (id, name, created_at) VALUES (?, ?, ?)').run(id, name, Date.now());
  }

  renameOrg(id: string, name: string): void {
    this.db.prepare('UPDATE organisations SET name = ? WHERE id = ?').run(name, id);
  }

  /** Cascades to that organisation's devices, their readings, and its tag whitelist. */
  deleteOrg(id: string): void {
    this.db.prepare('DELETE FROM organisations WHERE id = ?').run(id);
  }

  getOrg(id: string): { id: string; name: string } | null {
    const row = this.db.prepare('SELECT id, name FROM organisations WHERE id = ?').get(id) as
      | { id: string; name: string }
      | undefined;
    return row ?? null;
  }

  getOrgByName(name: string): { id: string; name: string } | null {
    const row = this.db.prepare('SELECT id, name FROM organisations WHERE name = ? COLLATE NOCASE').get(name) as
      | { id: string; name: string }
      | undefined;
    return row ?? null;
  }

  listOrgs(): OrganisationRow[] {
    const rows = this.db
      .prepare(
        `SELECT o.id, o.name, o.created_at, o.discovery_mode,
                (SELECT COUNT(*) FROM user_orgs uo WHERE uo.org_id = o.id) AS user_count,
                (SELECT COUNT(*) FROM devices d WHERE d.org_id = o.id)  AS device_count,
                (SELECT COUNT(*) FROM org_tags t WHERE t.org_id = o.id) AS tag_count
         FROM organisations o
         ORDER BY o.name COLLATE NOCASE ASC`,
      )
      .all() as Array<{
      id: string;
      name: string;
      created_at: number;
      discovery_mode: string | null;
      user_count: number;
      device_count: number;
      tag_count: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: r.created_at,
      userCount: r.user_count,
      deviceCount: r.device_count,
      tagCount: r.tag_count,
      discoveryMode: asDiscoveryMode(r.discovery_mode),
    }));
  }

  // --- Discovery mode ------------------------------------------------------

  getOrgDiscoveryMode(orgId: string): DiscoveryMode | null {
    const row = this.db.prepare('SELECT discovery_mode FROM organisations WHERE id = ?').get(orgId) as
      | { discovery_mode: string | null }
      | undefined;
    return asDiscoveryMode(row?.discovery_mode);
  }

  /**
   * Whether the organisation's tags report over LoRaWAN: it runs basic mode,
   * or it has a TTN application mapped to it.
   */
  isLoRaWanOrg(orgId: string): boolean {
    return this.getOrgDiscoveryMode(orgId) === 'basic' || this.hasTtnApplication(orgId);
  }

  /** Whether any TTN application feeds this organisation: its tags then report one uplink at a time. */
  hasTtnApplication(orgId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM ttn_applications a JOIN devices d ON d.imei = a.device_imei WHERE d.org_id = ? LIMIT 1`,
      )
      .get(orgId);
    return row !== undefined;
  }

  setOrgDiscoveryMode(orgId: string, mode: DiscoveryMode | null): void {
    this.db.prepare('UPDATE organisations SET discovery_mode = ? WHERE id = ?').run(mode, orgId);
  }

  /**
   * Counts one refused campaign, log block or uplink against its sender. `at`
   * is when it happened; one no newer than the last counted is a re-read and
   * is not counted again.
   */
  recordModeMismatch(input: {
    orgId: string;
    deviceImei: string;
    sender: string;
    detail: string | null;
    mode: DiscoveryMode;
    source: DiscoverySource;
    readingCount: number;
    at: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO mode_mismatches
           (org_id, device_imei, sender, mode, source, detail, first_seen_at, last_seen_at, rejected_count, reading_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT (org_id, device_imei, sender, mode) DO UPDATE SET
           source         = excluded.source,
           detail         = COALESCE(excluded.detail, mode_mismatches.detail),
           first_seen_at  = MIN(mode_mismatches.first_seen_at, excluded.first_seen_at),
           last_seen_at   = MAX(mode_mismatches.last_seen_at, excluded.last_seen_at),
           rejected_count = mode_mismatches.rejected_count + 1,
           reading_count  = mode_mismatches.reading_count + excluded.reading_count
         -- The log scrape re-reads an overlapping window on every poll; a block
         -- no newer than the last one counted has been counted already.
         WHERE excluded.last_seen_at > mode_mismatches.last_seen_at`,
      )
      .run(
        input.orgId,
        input.deviceImei,
        input.sender,
        input.mode,
        input.source,
        input.detail,
        input.at,
        input.at,
        input.readingCount,
      );
  }

  /** Newest first. Every organisation's when `orgId` is left out. */
  listModeMismatches(orgId?: string): ModeMismatchRow[] {
    const rows = this.db
      .prepare(
        `SELECT m.*, d.label AS device_label
           FROM mode_mismatches m LEFT JOIN devices d ON d.imei = m.device_imei
          ${orgId ? 'WHERE m.org_id = ?' : ''}
          ORDER BY m.last_seen_at DESC`,
      )
      .all(...(orgId ? [orgId] : [])) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      orgId: String(r['org_id']),
      deviceImei: String(r['device_imei']),
      deviceLabel: typeof r['device_label'] === 'string' && r['device_label'] !== '' ? r['device_label'] : null,
      sender: String(r['sender']),
      detail: typeof r['detail'] === 'string' ? r['detail'] : null,
      mode: asDiscoveryMode(r['mode']) ?? 'basic',
      source: asDiscoverySource(r['source']),
      firstSeenAt: Number(r['first_seen_at']),
      lastSeenAt: Number(r['last_seen_at']),
      rejectedCount: Number(r['rejected_count']),
      readingCount: Number(r['reading_count']),
    }));
  }

  /** An admin's "dealt with": the list starts again from the next refusal. */
  clearModeMismatches(orgId: string): void {
    this.db.prepare('DELETE FROM mode_mismatches WHERE org_id = ?').run(orgId);
  }

  // --- LoRaWAN gateways ----------------------------------------------------

  /**
   * The gateways that heard an organisation's LoRaWAN tags since `sinceMs`,
   * with where each one is (when it says): anything its own TTN applications
   * received, plus any uplink of a tag on its whitelist, whichever
   * organisation's application carried it.
   */
  listOrgGateways(orgId: string, sinceMs: number): LoRaWanGateway[] {
    // Heard gateways first, each with a hand-placed position overriding the
    // one it publishes (or fills in for none).
    const rows = this.db
      .prepare(
        `SELECT g.gateway_id, g.eui, g.altitude,
                COALESCE(m.lat, g.lat) AS lat, COALESCE(m.lon, g.lon) AS lon,
                m.id AS manual_id, m.name,
                MAX(ug.received_at) AS last_seen_at,
                COUNT(*) AS uplink_count,
                COUNT(DISTINCT ug.tag_id) AS tag_count,
                MAX(ug.rssi) AS best_rssi
           FROM ttn_uplink_gateways ug
           JOIN devices d ON d.imei = ug.device_imei
           JOIN ttn_gateways g ON g.gateway_id = ug.gateway_id
           LEFT JOIN manual_gateways m ON m.org_id = :org AND m.gateway_id = g.gateway_id
          WHERE ug.received_at >= :since
            AND (d.org_id = :org OR ug.tag_id IN (SELECT tag_id FROM org_tags WHERE org_id = :org))
          GROUP BY g.gateway_id
          ORDER BY uplink_count DESC`,
      )
      .all({ org: orgId, since: sinceMs }) as Array<Record<string, unknown>>;
    const heard: LoRaWanGateway[] = rows.map((r) => ({
      gatewayId: String(r['gateway_id']),
      manualId: typeof r['manual_id'] === 'string' ? r['manual_id'] : null,
      name: typeof r['name'] === 'string' ? r['name'] : null,
      eui: typeof r['eui'] === 'string' ? r['eui'] : null,
      lat: finiteOrNull(r['lat']),
      lon: finiteOrNull(r['lon']),
      altitude: r['manual_id'] ? null : finiteOrNull(r['altitude']),
      lastSeenAt: Number(r['last_seen_at']),
      uplinkCount: Number(r['uplink_count']),
      tagCount: Number(r['tag_count']),
      bestRssi: finiteOrNull(r['best_rssi']),
    }));

    // Then every hand-placed gateway that heard nothing in the window.
    const used = new Set(heard.map((g) => g.manualId).filter((id): id is string => id !== null));
    const placed = this.listManualGateways(orgId)
      .filter((m) => !used.has(m.id))
      .map(
        (m): LoRaWanGateway => ({
          gatewayId: m.gatewayId,
          manualId: m.id,
          name: m.name,
          eui: null,
          lat: m.lat,
          lon: m.lon,
          altitude: null,
          lastSeenAt: null,
          uplinkCount: 0,
          tagCount: 0,
          bestRssi: null,
        }),
      );
    return [...heard, ...placed];
  }

  // --- Hand-placed gateways ------------------------------------------------

  /** Every organisation's when `orgId` is left out, by organisation then name. */
  listManualGateways(orgId?: string): ManualGatewayRow[] {
    const rows = this.db
      .prepare(
        `SELECT m.*, o.name AS org_name
           FROM manual_gateways m LEFT JOIN organisations o ON o.id = m.org_id
          ${orgId ? 'WHERE m.org_id = ?' : ''}
          ORDER BY o.name COLLATE NOCASE, m.name COLLATE NOCASE`,
      )
      .all(...(orgId ? [orgId] : [])) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r['id']),
      orgId: String(r['org_id']),
      orgName: typeof r['org_name'] === 'string' ? r['org_name'] : null,
      name: String(r['name']),
      gatewayId: typeof r['gateway_id'] === 'string' ? r['gateway_id'] : null,
      lat: Number(r['lat']),
      lon: Number(r['lon']),
      createdAt: Number(r['created_at']),
    }));
  }

  getManualGateway(id: string): ManualGatewayRow | null {
    return this.listManualGateways().find((g) => g.id === id) ?? null;
  }

  /** Null when another of the organisation's gateways already stands for that TTN gateway id. */
  findManualGatewayByGatewayId(orgId: string, gatewayId: string): ManualGatewayRow | null {
    return this.listManualGateways(orgId).find((g) => g.gatewayId === gatewayId) ?? null;
  }

  createManualGateway(input: {
    id: string;
    orgId: string;
    name: string;
    gatewayId: string | null;
    lat: number;
    lon: number;
  }): void {
    this.db
      .prepare('INSERT INTO manual_gateways (id, org_id, name, gateway_id, lat, lon, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(input.id, input.orgId, input.name, input.gatewayId, input.lat, input.lon, Date.now());
  }

  updateManualGateway(
    id: string,
    patch: { name?: string; gatewayId?: string | null; lat?: number; lon?: number; orgId?: string },
  ): void {
    const current = this.getManualGateway(id);
    if (!current) return;
    const next = { ...current, ...patch };
    this.db
      .prepare('UPDATE manual_gateways SET org_id = ?, name = ?, gateway_id = ?, lat = ?, lon = ? WHERE id = ?')
      .run(next.orgId, next.name, next.gatewayId, next.lat, next.lon, id);
  }

  deleteManualGateway(id: string): void {
    this.db.prepare('DELETE FROM manual_gateways WHERE id = ?').run(id);
  }

  /**
   * Places a batch of gateways on one organisation's map in one transaction,
   * so importing the same list again moves and renames rather than
   * duplicates. A row matches an existing gateway by TTN gateway id, or, with
   * no id, by name among the organisation's gateways that have none.
   */
  importManualGateways(
    orgId: string,
    rows: Array<{ name: string; gatewayId: string | null; lat: number; lon: number }>,
    newId: () => string,
  ): { created: number; updated: number; unchanged: number } {
    const existing = this.listManualGateways(orgId);
    const counts = { created: 0, updated: 0, unchanged: 0 };
    const insert = this.db.prepare(
      'INSERT INTO manual_gateways (id, org_id, name, gateway_id, lat, lon, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const update = this.db.prepare('UPDATE manual_gateways SET name = ?, lat = ?, lon = ? WHERE id = ?');
    this.db.exec('BEGIN');
    try {
      for (const row of rows) {
        const match = existing.find((g) =>
          row.gatewayId ? g.gatewayId === row.gatewayId : g.gatewayId === null && g.name === row.name,
        );
        if (!match) {
          const id = newId();
          insert.run(id, orgId, row.name, row.gatewayId, row.lat, row.lon, Date.now());
          existing.push({ id, orgId, orgName: null, name: row.name, gatewayId: row.gatewayId, lat: row.lat, lon: row.lon, createdAt: 0 });
          counts.created++;
        } else if (match.name !== row.name || match.lat !== row.lat || match.lon !== row.lon) {
          update.run(row.name, row.lat, row.lon, match.id);
          Object.assign(match, { name: row.name, lat: row.lat, lon: row.lon });
          counts.updated++;
        } else {
          counts.unchanged++;
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return counts;
  }

  /**
   * Every gateway that heard the tag's newest stored uplink, strongest first:
   * one this organisation's own TTN applications received, or, when the tag
   * is on its whitelist, one any organisation's application carried.
   */
  listTagGatewayReceptions(orgId: string, tagId: string): GatewayReception[] {
    const latest = this.db
      .prepare(
        `SELECT ug.dev_eui, ug.f_cnt, ug.bracket_at
           FROM ttn_uplink_gateways ug JOIN devices d ON d.imei = ug.device_imei
          WHERE ug.tag_id = :tag
            AND (d.org_id = :org OR EXISTS (SELECT 1 FROM org_tags t WHERE t.org_id = :org AND t.tag_id = ug.tag_id))
          ORDER BY ug.received_at DESC LIMIT 1`,
      )
      .get({ org: orgId, tag: tagId }) as { dev_eui: string; f_cnt: number; bracket_at: number } | undefined;
    if (!latest) return [];
    const rows = this.db
      .prepare(
        `SELECT ug.gateway_id, ug.rssi, ug.snr, ug.received_at, m.name,
                COALESCE(m.lat, g.lat) AS lat, COALESCE(m.lon, g.lon) AS lon
           FROM ttn_uplink_gateways ug
           LEFT JOIN ttn_gateways g ON g.gateway_id = ug.gateway_id
           LEFT JOIN manual_gateways m ON m.org_id = ? AND m.gateway_id = ug.gateway_id
          WHERE ug.dev_eui = ? AND ug.f_cnt = ? AND ug.bracket_at = ?
          ORDER BY ug.rssi DESC`,
      )
      .all(orgId, latest.dev_eui, latest.f_cnt, latest.bracket_at) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      gatewayId: String(r['gateway_id']),
      name: typeof r['name'] === 'string' ? r['name'] : null,
      lat: finiteOrNull(r['lat']),
      lon: finiteOrNull(r['lon']),
      rssi: finiteOrNull(r['rssi']),
      snr: finiteOrNull(r['snr']),
      receivedAt: Number(r['received_at']),
    }));
  }

  /**
   * For each tag, the gateways that heard its newest uplink received in
   * [`from`, `to`] — what link view draws a LoRaWAN tag's pulse to. Browsing
   * a past round passes that round as `to`, so the lines are the ones that
   * stood then. Covers what this organisation's own TTN applications received,
   * plus any uplink of a tag on its whitelist, whichever application carried it.
   */
  listTagGatewayLinks(orgId: string, from: number, to: number): TagGatewayLink[] {
    const rows = this.db
      .prepare(
        `WITH latest AS (
           SELECT tag_id, dev_eui, f_cnt, bracket_at FROM (
             SELECT ug.tag_id, ug.dev_eui, ug.f_cnt, ug.bracket_at,
                    ROW_NUMBER() OVER (PARTITION BY ug.tag_id ORDER BY ug.received_at DESC) rn
               FROM ttn_uplink_gateways ug JOIN devices d ON d.imei = ug.device_imei
              WHERE ug.received_at BETWEEN :from AND :to
                AND (d.org_id = :org OR ug.tag_id IN (SELECT tag_id FROM org_tags WHERE org_id = :org))
           ) WHERE rn = 1
         )
         SELECT ug.tag_id, ug.gateway_id, ug.rssi, ug.snr, ug.received_at, m.name,
                COALESCE(m.lat, g.lat) AS lat, COALESCE(m.lon, g.lon) AS lon
           FROM latest l
           JOIN ttn_uplink_gateways ug
             ON ug.dev_eui = l.dev_eui AND ug.f_cnt = l.f_cnt AND ug.bracket_at = l.bracket_at
           LEFT JOIN ttn_gateways g ON g.gateway_id = ug.gateway_id
           LEFT JOIN manual_gateways m ON m.org_id = :org AND m.gateway_id = ug.gateway_id
          ORDER BY ug.tag_id, ug.rssi DESC`,
      )
      .all({ org: orgId, from, to }) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      tagId: String(r['tag_id']),
      gatewayId: String(r['gateway_id']),
      name: typeof r['name'] === 'string' ? r['name'] : null,
      lat: finiteOrNull(r['lat']),
      lon: finiteOrNull(r['lon']),
      rssi: finiteOrNull(r['rssi']),
      snr: finiteOrNull(r['snr']),
      receivedAt: Number(r['received_at']),
    }));
  }

  /**
   * Stored LoRaWAN uplinks of the organisation's whitelisted tags, whichever
   * organisation's application carried them, newest first, one row each.
   * `before` (a `receivedAt`) pages further back.
   */
  listLoRaWanUplinks(orgId: string, limit = 50, before?: number): LoRaWanUplinkRow[] {
    const rows = this.db
      .prepare(
        `SELECT u.dev_eui, u.f_cnt, u.bracket_at, u.tag_id, u.received_at, u.rssi, u.gateway_count, ot.label
           FROM org_tags ot
           JOIN ttn_uplinks u ON u.tag_id = ot.tag_id
          WHERE ot.org_id = :org AND (:before IS NULL OR u.received_at < :before)
          ORDER BY u.received_at DESC, u.tag_id ASC
          LIMIT :limit`,
      )
      .all({ org: orgId, before: before ?? null, limit }) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      key: `${String(r['dev_eui'])}:${Number(r['f_cnt'])}:${Number(r['bracket_at'])}`,
      receivedAt: Number(r['received_at']),
      bracketAt: Number(r['bracket_at']),
      tagId: String(r['tag_id']),
      label: typeof r['label'] === 'string' && r['label'] !== '' ? r['label'] : null,
      rssi: finiteOrNull(r['rssi']),
      gatewayCount: Number(r['gateway_count']),
    }));
  }

  // --- Users ---------------------------------------------------------------

  /** New accounts always start at 'client' with no organisation — an admin places them. */
  createUser(id: string, username: string, passwordHash: string): void {
    this.db
      .prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, 'client', ?)")
      .run(id, username, passwordHash, Date.now());
  }

  private static toUserRow(row: {
    id: string;
    username: string;
    password_hash: string;
    role: string;
    created_at: number;
  }): UserRow {
    return {
      id: row.id,
      username: row.username,
      passwordHash: row.password_hash,
      role: row.role as UserRole,
      createdAt: row.created_at,
    };
  }

  private static readonly USER_COLUMNS = 'id, username, password_hash, role, created_at';

  getUserByUsername(username: string): UserRow | null {
    const row = this.db
      .prepare(`SELECT ${Store.USER_COLUMNS} FROM users WHERE username = ? COLLATE NOCASE`)
      .get(username) as Parameters<typeof Store.toUserRow>[0] | undefined;
    return row ? Store.toUserRow(row) : null;
  }

  getUserById(id: string): UserRow | null {
    const row = this.db.prepare(`SELECT ${Store.USER_COLUMNS} FROM users WHERE id = ?`).get(id) as
      | Parameters<typeof Store.toUserRow>[0]
      | undefined;
    return row ? Store.toUserRow(row) : null;
  }

  /** For the admin panel: every account, each with the full list of organisations it belongs to. */
  listUsers(): Array<{ id: string; username: string; role: UserRole; orgs: Array<{ id: string; name: string }>; createdAt: number }> {
    const users = this.db.prepare('SELECT id, username, role, created_at FROM users ORDER BY created_at ASC').all() as Array<{
      id: string;
      username: string;
      role: string;
      created_at: number;
    }>;
    const memberships = this.db
      .prepare(
        `SELECT uo.user_id, o.id AS org_id, o.name AS org_name
         FROM user_orgs uo JOIN organisations o ON o.id = uo.org_id
         ORDER BY o.name COLLATE NOCASE ASC`,
      )
      .all() as Array<{ user_id: string; org_id: string; org_name: string }>;

    const orgsByUser = new Map<string, Array<{ id: string; name: string }>>();
    for (const m of memberships) {
      const list = orgsByUser.get(m.user_id);
      const entry = { id: m.org_id, name: m.org_name };
      if (list) list.push(entry);
      else orgsByUser.set(m.user_id, [entry]);
    }

    return users.map((u) => ({
      id: u.id,
      username: u.username,
      role: u.role as UserRole,
      orgs: orgsByUser.get(u.id) ?? [],
      createdAt: u.created_at,
    }));
  }

  setUserRole(userId: string, role: UserRole): void {
    this.db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, userId);
  }

  setUserPassword(userId: string, passwordHash: string): void {
    this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, userId);
  }

  /** Every organisation this user belongs to — irrelevant for an admin, who sees all of them regardless. */
  listOrgsForUser(userId: string): Array<{ id: string; name: string }> {
    return this.db
      .prepare(
        `SELECT o.id, o.name FROM user_orgs uo
         JOIN organisations o ON o.id = uo.org_id
         WHERE uo.user_id = ? ORDER BY o.name COLLATE NOCASE ASC`,
      )
      .all(userId) as Array<{ id: string; name: string }>;
  }

  userHasOrg(userId: string, orgId: string): boolean {
    const row = this.db.prepare('SELECT 1 FROM user_orgs WHERE user_id = ? AND org_id = ?').get(userId, orgId);
    return row !== undefined;
  }

  addUserOrg(userId: string, orgId: string): void {
    this.db.prepare('INSERT OR IGNORE INTO user_orgs (user_id, org_id) VALUES (?, ?)').run(userId, orgId);
  }

  removeUserOrg(userId: string, orgId: string): void {
    this.db.prepare('DELETE FROM user_orgs WHERE user_id = ? AND org_id = ?').run(userId, orgId);
  }

  /** Replaces the user's whole set of organisation memberships in one transaction. */
  setUserOrgs(userId: string, orgIds: string[]): void {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM user_orgs WHERE user_id = ?').run(userId);
      const stmt = this.db.prepare('INSERT INTO user_orgs (user_id, org_id) VALUES (?, ?)');
      for (const orgId of orgIds) stmt.run(userId, orgId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  deleteUser(userId: string): void {
    this.db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  }

  countAdmins(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get() as { n: number };
    return row.n;
  }

  /** Bare id/name list — what a user with no organisation yet picks a request from. */
  listOrgNames(): Array<{ id: string; name: string }> {
    return this.db.prepare('SELECT id, name FROM organisations ORDER BY name COLLATE NOCASE ASC').all() as Array<{
      id: string;
      name: string;
    }>;
  }

  // --- Organisation access requests -----------------------------------------

  /** Throws (a UNIQUE-constraint error) if this user already has a pending request. */
  createOrgRequest(userId: string, orgId: string): void {
    this.db
      .prepare("INSERT INTO org_access_requests (user_id, org_id, status, created_at) VALUES (?, ?, 'pending', ?)")
      .run(userId, orgId, Date.now());
  }

  private static toOrgRequestRow(row: {
    id: number;
    user_id: string;
    username: string;
    org_id: string;
    org_name: string | null;
    status: string;
    created_at: number;
  }): OrgAccessRequestRow {
    return {
      id: row.id,
      userId: row.user_id,
      username: row.username,
      orgId: row.org_id,
      orgName: row.org_name,
      status: row.status as OrgAccessRequestRow['status'],
      createdAt: row.created_at,
    };
  }

  private static readonly ORG_REQUEST_SELECT = `
    SELECT r.id, r.user_id, u.username, r.org_id, o.name AS org_name, r.status, r.created_at
    FROM org_access_requests r
    JOIN users u ON u.id = r.user_id
    LEFT JOIN organisations o ON o.id = r.org_id`;

  /** For the admin queue — every request still awaiting a decision. */
  listPendingOrgRequests(): OrgAccessRequestRow[] {
    const rows = this.db
      .prepare(`${Store.ORG_REQUEST_SELECT} WHERE r.status = 'pending' ORDER BY r.created_at ASC`)
      .all() as Array<Parameters<typeof Store.toOrgRequestRow>[0]>;
    return rows.map(Store.toOrgRequestRow);
  }

  /** For the requesting user's own screen — so a pending ask shows as pending, not as nothing. */
  getOrgRequestForUser(userId: string): OrgAccessRequestRow | null {
    const row = this.db
      .prepare(`${Store.ORG_REQUEST_SELECT} WHERE r.user_id = ? ORDER BY r.created_at DESC LIMIT 1`)
      .get(userId) as Parameters<typeof Store.toOrgRequestRow>[0] | undefined;
    return row ? Store.toOrgRequestRow(row) : null;
  }

  getOrgRequest(id: number): OrgAccessRequestRow | null {
    const row = this.db.prepare(`${Store.ORG_REQUEST_SELECT} WHERE r.id = ?`).get(id) as
      | Parameters<typeof Store.toOrgRequestRow>[0]
      | undefined;
    return row ? Store.toOrgRequestRow(row) : null;
  }

  /** Approving also places the user in the org, in one transaction — the two must never disagree. */
  approveOrgRequest(id: number, resolvedBy: string): void {
    const request = this.db.prepare('SELECT user_id, org_id FROM org_access_requests WHERE id = ?').get(id) as
      | { user_id: string; org_id: string }
      | undefined;
    if (!request) throw new Error(`No org request with id ${id}`);

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare("UPDATE org_access_requests SET status = 'approved', resolved_at = ?, resolved_by = ? WHERE id = ?")
        .run(Date.now(), resolvedBy, id);
      // Adds to the user's memberships — approving one request never removes
      // another organisation they already belong to.
      this.db.prepare('INSERT OR IGNORE INTO user_orgs (user_id, org_id) VALUES (?, ?)').run(request.user_id, request.org_id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  rejectOrgRequest(id: number, resolvedBy: string): void {
    this.db
      .prepare("UPDATE org_access_requests SET status = 'rejected', resolved_at = ?, resolved_by = ? WHERE id = ?")
      .run(Date.now(), resolvedBy, id);
  }

  // --- Sessions ------------------------------------------------------------

  createSession(id: string, userId: string, expiresAt: number): void {
    this.db
      .prepare('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(id, userId, Date.now(), expiresAt);
  }

  getSession(id: string): SessionRow | null {
    const row = this.db.prepare('SELECT id, user_id, expires_at FROM sessions WHERE id = ?').get(id) as
      | { id: string; user_id: string; expires_at: number }
      | undefined;
    return row ? { id: row.id, userId: row.user_id, expiresAt: row.expires_at } : null;
  }

  deleteSession(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  // --- Devices -------------------------------------------------------------

  /**
   * Registers a reader with neither identity known. Anything an admin typed at
   * creation is written straight after with `setRadioId` / `setCarriedTag`, so
   * that the rule about how a value pairs with its `*_source` lives in one
   * place rather than being spelled out again here.
   */
  createDevice(imei: string, orgId: string, label: string): void {
    this.db
      .prepare('INSERT INTO devices (imei, org_id, label, created_at) VALUES (?, ?, ?, ?)')
      .run(imei, orgId, label, Date.now());
  }

  private static toDeviceRow(row: {
    imei: string;
    org_id: string;
    org_name: string | null;
    label: string;
    active: number;
    report_start_minute: number;
    report_interval_minutes: number;
    report_count_per_day: number;
    poll_offset_minutes: number;
    last_ingest_at: number | null;
    last_ingest_status: string | null;
    ingest_mode: string;
    last_push_at: number | null;
    radio_id: string | null;
    radio_id_source: string | null;
    carried_tag_id: string | null;
    carried_tag_source: string | null;
    identity_checked_at: number | null;
    gps_lat: number | null;
    gps_lon: number | null;
    gps_updated_at: number | null;
    reader_fw: string | null;
    created_at: number;
  }): DeviceRow {
    return {
      imei: row.imei,
      orgId: row.org_id,
      orgName: row.org_name,
      label: row.label,
      active: toBool(row.active),
      reportStartMinute: row.report_start_minute,
      reportIntervalMinutes: row.report_interval_minutes,
      reportCountPerDay: row.report_count_per_day,
      pollOffsetMinutes: row.poll_offset_minutes,
      lastIngestAt: row.last_ingest_at,
      lastIngestStatus: row.last_ingest_status,
      ingestMode: asIngestMode(row.ingest_mode),
      lastPushAt: row.last_push_at,
      // Resolved per request by the routes, which have the clock and the grace
      // period. `'scrape'` is the safe placeholder: it is what the fleet did
      // before push ingest existed, so a caller that forgets to resolve it
      // keeps scraping rather than silently stopping.
      effectiveIngestMode: 'scrape',
      radioId: row.radio_id,
      radioIdSource: asIdentitySource(row.radio_id_source),
      carriedTagId: row.carried_tag_id,
      carriedTagSource: asIdentitySource(row.carried_tag_source),
      identityCheckedAt: row.identity_checked_at,
      lat: row.gps_lat,
      lon: row.gps_lon,
      gpsUpdatedAt: row.gps_updated_at,
      // Nothing has judged this position against a discovery yet, so it is
      // reported as not-applicable and `resolveDevicePosition` promotes it.
      // Defaulting the other way would mean any caller that skips the resolver
      // renders a possibly-hours-old fix as current.
      positionSource: row.gps_lat === null || row.gps_lon === null ? 'none' : 'stale',
      positionAt: row.gps_updated_at,
      positionTagId: null,
      discoveryAt: null,
      readerFw: row.reader_fw,
      createdAt: row.created_at,
    };
  }

  private static readonly DEVICE_SELECT = `
    SELECT d.imei, d.org_id, o.name AS org_name, d.label, d.active,
           d.report_start_minute, d.report_interval_minutes, d.report_count_per_day,
           d.poll_offset_minutes, d.last_ingest_at, d.last_ingest_status,
           d.ingest_mode, d.radio_id, d.radio_id_source, d.carried_tag_id, d.carried_tag_source,
           d.identity_checked_at, d.gps_lat, d.gps_lon, d.gps_updated_at,
           (SELECT reader_fw FROM rounds WHERE device_imei = d.imei AND reader_fw IS NOT NULL
             ORDER BY bracket_at DESC LIMIT 1) AS reader_fw,
           (SELECT MAX(received_at) FROM tag_discovery_posts WHERE device_imei = d.imei) AS last_push_at,
           d.created_at
    FROM devices d LEFT JOIN organisations o ON o.id = d.org_id`;

  listDevices(orgId?: string): DeviceRow[] {
    const sql = orgId
      ? `${Store.DEVICE_SELECT} WHERE d.org_id = ? ORDER BY d.created_at ASC`
      : `${Store.DEVICE_SELECT} ORDER BY o.name COLLATE NOCASE ASC, d.created_at ASC`;
    const stmt = this.db.prepare(sql);
    const rows = (orgId ? stmt.all(orgId) : stmt.all()) as Array<Parameters<typeof Store.toDeviceRow>[0]>;
    return rows.map(Store.toDeviceRow);
  }

  getDevice(imei: string): DeviceRow | null {
    const row = this.db.prepare(`${Store.DEVICE_SELECT} WHERE d.imei = ?`).get(imei) as
      | Parameters<typeof Store.toDeviceRow>[0]
      | undefined;
    return row ? Store.toDeviceRow(row) : null;
  }

  updateDevice(
    imei: string,
    patch: Partial<
      Pick<
        DeviceRow,
        | 'orgId'
        | 'label'
        | 'active'
        | 'reportStartMinute'
        | 'reportIntervalMinutes'
        | 'reportCountPerDay'
        | 'pollOffsetMinutes'
        | 'ingestMode'
      >
    >,
  ): void {
    // `radioId` and `carriedTagId` are deliberately not here. Each has exactly
    // one write path — `setRadioId` / `setCarriedTag` for an admin, the
    // `applyInferred*` pair for the inference — because both have to keep the
    // matching `*_source` column in step, and a generic patch would quietly
    // leave it saying the wrong thing.
    const columns: Record<string, string> = {
      orgId: 'org_id',
      label: 'label',
      active: 'active',
      reportStartMinute: 'report_start_minute',
      reportIntervalMinutes: 'report_interval_minutes',
      reportCountPerDay: 'report_count_per_day',
      pollOffsetMinutes: 'poll_offset_minutes',
      ingestMode: 'ingest_mode',
    };
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    for (const [key, column] of Object.entries(columns)) {
      const value = patch[key as keyof typeof patch];
      if (value === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(typeof value === 'boolean' ? (value ? 1 : 0) : value);
    }
    if (sets.length === 0) return;
    values.push(imei);
    this.db.prepare(`UPDATE devices SET ${sets.join(', ')} WHERE imei = ?`).run(...values);
  }

  deleteDevice(imei: string): void {
    this.db.prepare('DELETE FROM devices WHERE imei = ?').run(imei);
  }

  markDeviceIngest(imei: string, at: number, status: string): void {
    this.db.prepare('UPDATE devices SET last_ingest_at = ?, last_ingest_status = ? WHERE imei = ?').run(at, status, imei);
  }

  /** Caches the reader's own position, read separately off the events API — the discovery logs never carry it. */
  setDevicePosition(imei: string, lat: number, lon: number, updatedAt: number): void {
    this.db
      .prepare('UPDATE devices SET gps_lat = ?, gps_lon = ?, gps_updated_at = ? WHERE imei = ?')
      .run(lat, lon, updatedAt, imei);
    this.db
      .prepare(
        'INSERT INTO device_positions (device_imei, lat, lon, reported_at) VALUES (?, ?, ?, ?) ON CONFLICT (device_imei, reported_at) DO UPDATE SET lat = excluded.lat, lon = excluded.lon',
      )
      .run(imei, lat, lon, updatedAt);
  }

  /**
   * Where a reader was as of `at` — the newest position reported no later than
   * that time — or null if it had none yet (too early, or never positioned).
   */
  getDevicePositionAt(imei: string, at: number): { lat: number; lon: number; reportedAt: number } | null {
    const row = this.db
      .prepare(
        'SELECT lat, lon, reported_at AS reportedAt FROM device_positions WHERE device_imei = ? AND reported_at <= ? ORDER BY reported_at DESC LIMIT 1',
      )
      .get(imei, at) as { lat: number; lon: number; reportedAt: number } | undefined;
    return row ?? null;
  }

  /**
   * The reader's position *nearest* to `at`, within `windowMs` either side —
   * the question "where was this reader during that discovery", as opposed to
   * `getDevicePositionAt`'s "where was it last known to be". A fix three
   * minutes after the round is a better answer than one nine minutes before,
   * which is why this sorts by distance rather than taking the newest.
   *
   * The `BETWEEN` is a range scan on the primary key, so the `ABS()` sort only
   * ever sees the handful of rows actually inside the window.
   */
  getDevicePositionNear(imei: string, at: number, windowMs: number): { lat: number; lon: number; reportedAt: number } | null {
    const row = this.db
      .prepare(
        `SELECT lat, lon, reported_at AS reportedAt
           FROM device_positions
          WHERE device_imei = ? AND reported_at BETWEEN ? AND ?
          ORDER BY ABS(reported_at - ?) ASC
          LIMIT 1`,
      )
      .get(imei, at - windowMs, at + windowMs, at) as { lat: number; lon: number; reportedAt: number } | undefined;
    return row ?? null;
  }

  /**
   * When one device's round actually happened. A pushed round carries the
   * moment it reached the server; a scraped one has only the 15-minute bracket
   * its blocks were bucketed into, which is why the caller widens its window
   * for that case.
   */
  roundTimeFor(imei: string, bracketAt: number): { bracketAt: number; receivedAt: number | null } | null {
    const row = this.db
      .prepare('SELECT bracket_at AS bracketAt, received_at AS receivedAt FROM rounds WHERE device_imei = ? AND bracket_at = ?')
      .get(imei, bracketAt) as { bracketAt: number; receivedAt: number | null } | undefined;
    return row ?? null;
  }

  /** The newest round this device reported, for judging its live position against. */
  latestRoundTimeFor(imei: string): { bracketAt: number; receivedAt: number | null } | null {
    const row = this.db
      .prepare(
        `SELECT bracket_at AS bracketAt, received_at AS receivedAt
           FROM rounds WHERE device_imei = ? ORDER BY bracket_at DESC LIMIT 1`,
      )
      .get(imei) as { bracketAt: number; receivedAt: number | null } | undefined;
    return row ?? null;
  }

  /**
   * One tag's own fix inside one discovery round — the carried tag standing in
   * for the reader it rides with.
   *
   * `preferImei`'s own reading wins a tie, because a tag on the same animal as
   * that reader is heard by it first-hand; another org device's reading of the
   * same tag in the same round is still accepted, since it describes the same
   * tag at the same moment. Deliberately not filtered by the `org_tags`
   * whitelist: a carried tag exists to locate a reader and need not be a tag
   * anyone has asked to see.
   */
  tagPositionInBracket(
    orgId: string,
    tagId: string,
    bracketAt: number,
    preferImei: string,
  ): { lat: number; lon: number; gpsAgeSeconds: number | null } | null {
    const row = this.db
      .prepare(
        `SELECT r.lat, r.lon, r.gps_age_s AS gpsAgeSeconds
           FROM readings r JOIN devices d ON d.imei = r.device_imei
          WHERE d.org_id = ? AND r.tag_id = ? AND r.bracket_at = ?
            AND r.has_gps = 1 AND r.lat IS NOT NULL AND r.lon IS NOT NULL
          ORDER BY (r.device_imei = ?) DESC
          LIMIT 1`,
      )
      .get(orgId, tagId, bracketAt, preferImei) as
      | { lat: number; lon: number; gpsAgeSeconds: number | null }
      | undefined;
    return row ?? null;
  }

  // --- Learned device identities -------------------------------------------

  /**
   * The admin's way in. Passing null clears both columns, which hands the
   * field back to the inference.
   */
  /**
   * An admin's only way in, for either identity.
   *
   * There are three states, not two, and `latched` is what separates the two
   * that look alike. A null value that is latched says "this reader has no
   * such id" — an answer, held against the inference exactly as a typed one
   * is. A null value that is not latched says "nobody knows yet", and hands
   * the field back. Defaulting `latched` from the value keeps the ordinary
   * case — typing a value, or clearing it — reading the way it always did.
   */
  setRadioId(imei: string, radioId: string | null, latched: boolean = radioId !== null): void {
    this.db
      .prepare('UPDATE devices SET radio_id = ?, radio_id_source = ? WHERE imei = ?')
      .run(radioId, latched ? 'manual' : null, imei);
  }

  setCarriedTag(imei: string, tagId: string | null, latched: boolean = tagId !== null): void {
    this.db
      .prepare('UPDATE devices SET carried_tag_id = ?, carried_tag_source = ? WHERE imei = ?')
      .run(tagId, latched ? 'manual' : null, imei);
  }

  /**
   * Inference's only way in. The `WHERE` clause is the whole point: a value an
   * admin typed is never written through, whatever the evidence says. Doing it
   * in SQL rather than as a read-then-write means there is no window for a
   * manual entry to land between the check and the update.
   */
  applyInferredRadioId(imei: string, radioId: string): void {
    this.db
      .prepare(
        `UPDATE devices SET radio_id = ?, radio_id_source = 'auto'
          WHERE imei = ? AND COALESCE(radio_id_source, '') <> 'manual'`,
      )
      .run(radioId, imei);
  }

  applyInferredCarriedTag(imei: string, tagId: string): void {
    this.db
      .prepare(
        `UPDATE devices SET carried_tag_id = ?, carried_tag_source = 'auto'
          WHERE imei = ? AND COALESCE(carried_tag_source, '') <> 'manual'`,
      )
      .run(tagId, imei);
  }

  markIdentityChecked(imei: string, at: number): void {
    this.db.prepare('UPDATE devices SET identity_checked_at = ? WHERE imei = ?').run(at, imei);
  }

  /**
   * Records one more round's worth of support for an exactly-reported
   * candidate. Called from inside the push receipt's own transaction, after
   * the dedupe — so a retried POST doesn't count the same round twice.
   */
  bumpExactIdentityCandidate(imei: string, kind: 'radio' | 'carried', value: string, at: number): void {
    this.db
      .prepare(
        `INSERT INTO device_identity_candidates
           (device_imei, kind, value, exact, rounds, score, evidence, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, 1, 1, 0, NULL, ?, ?)
         ON CONFLICT (device_imei, kind, value) DO UPDATE SET
           rounds = device_identity_candidates.rounds + 1,
           exact = 1,
           last_seen_at = excluded.last_seen_at`,
      )
      .run(imei, kind, value, at, at);
  }

  /**
   * Replaces one device's inferred candidates of a kind with a freshly scored
   * set, leaving `exact` ones alone — those are accumulated counts that a
   * re-score has no business resetting.
   *
   * One value gets one row, so a vote for a value that *also* has exact
   * evidence is simply dropped rather than merged in: the unit reporting its
   * own id outright beats any number of votes, and letting the vote's round
   * count overwrite the receipt count would lose the only thing gating that
   * evidence from being applied.
   */
  replaceInferredCandidates(
    imei: string,
    kind: 'radio' | 'carried',
    candidates: Array<{ value: string; rounds: number; score: number; evidence: Record<string, number> | null }>,
    at: number,
  ): void {
    const del = this.db.prepare('DELETE FROM device_identity_candidates WHERE device_imei = ? AND kind = ? AND exact = 0');
    const ins = this.db.prepare(
      `INSERT INTO device_identity_candidates
         (device_imei, kind, value, exact, rounds, score, evidence, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)
       ON CONFLICT (device_imei, kind, value) DO UPDATE SET
         rounds = excluded.rounds,
         score = excluded.score,
         evidence = excluded.evidence,
         last_seen_at = excluded.last_seen_at
       WHERE device_identity_candidates.exact = 0`,
    );

    this.db.exec('BEGIN');
    try {
      del.run(imei, kind);
      for (const c of candidates) {
        ins.run(imei, kind, c.value, c.rounds, c.score, c.evidence ? JSON.stringify(c.evidence) : null, at, at);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** One device's candidates, best first. `rejectedFor` is filled in by the caller that knows the thresholds. */
  listIdentityCandidates(imei: string, kind?: 'radio' | 'carried'): DeviceIdentityCandidate[] {
    const sql =
      `SELECT kind, value, exact, rounds, score, evidence, first_seen_at, last_seen_at
         FROM device_identity_candidates
        WHERE device_imei = ?` +
      (kind ? ' AND kind = ?' : '') +
      ' ORDER BY kind ASC, exact DESC, score DESC, rounds DESC';
    const stmt = this.db.prepare(sql);
    const rows = (kind ? stmt.all(imei, kind) : stmt.all(imei)) as Array<{
      kind: string;
      value: string;
      exact: number;
      rounds: number;
      score: number;
      evidence: string | null;
      first_seen_at: number;
      last_seen_at: number;
    }>;

    return rows.map((r) => ({
      kind: r.kind === 'carried' ? 'carried' : 'radio',
      value: r.value,
      exact: toBool(r.exact),
      rounds: r.rounds,
      score: r.score,
      evidence: r.evidence ? (JSON.parse(r.evidence) as Record<string, number>) : null,
      firstSeenAt: r.first_seen_at,
      lastSeenAt: r.last_seen_at,
      rejectedFor: null,
    }));
  }

  /**
   * The wave-one vote behind an inferred radio id: everything heard on the
   * first wave reached the reader directly, so its `RssiSrc` names the reader.
   *
   * `alsoHeard` is the discriminator that separates a reader from a busy relay
   * tag — the reader never appears in its own discovery list, so a `link_id`
   * that is also a `tag_id` this device heard is a relay and is disqualified.
   */
  radioIdVotes(imei: string, since: number): Array<{ value: string; votes: number; rounds: number; alsoHeard: boolean }> {
    const rows = this.db
      .prepare(
        `WITH wave1 AS (
           SELECT bracket_at, link_id FROM readings
            WHERE device_imei = :imei AND bracket_at >= :since
              AND link_id IS NOT NULL AND wave_count = 1
         ), heard AS (
           SELECT DISTINCT tag_id FROM readings
            WHERE device_imei = :imei AND bracket_at >= :since
         )
         SELECT w.link_id AS value,
                COUNT(*) AS votes,
                COUNT(DISTINCT w.bracket_at) AS rounds,
                EXISTS (SELECT 1 FROM heard h WHERE h.tag_id = w.link_id) AS also_heard
           FROM wave1 w
          GROUP BY w.link_id
          ORDER BY votes DESC`,
      )
      .all({ imei, since }) as Array<{ value: string; votes: number; rounds: number; also_heard: number }>;

    return rows.map((r) => ({ value: r.value, votes: r.votes, rounds: r.rounds, alsoHeard: toBool(r.also_heard) }));
  }

  /**
   * Per-tag evidence for the carried-tag inference, over one device's trailing
   * window. SQLite has no `STDDEV`, so the variance comes out of
   * `AVG(x²) − AVG(x)²` in the same pass.
   *
   * `rssiOther` is the best mean any *other* device in the organisation gets
   * on the same tag — the exclusivity gate. Without it, two readers sharing a
   * paddock would both claim the same tag.
   */
  carriedTagEvidence(
    imei: string,
    orgId: string,
    since: number,
  ): {
    totalRounds: number;
    tags: Array<{
      tagId: string;
      roundsSeen: number;
      directShare: number;
      rssiMean: number;
      rssiVariance: number;
      viaReaderShare: number;
      rssiOther: number | null;
    }>;
  } {
    const total = this.db
      .prepare('SELECT COUNT(DISTINCT bracket_at) AS n FROM rounds WHERE device_imei = ? AND bracket_at >= ?')
      .get(imei, since) as { n: number } | undefined;
    const totalRounds = total?.n ?? 0;
    if (totalRounds === 0) return { totalRounds: 0, tags: [] };

    const rows = this.db
      .prepare(
        `WITH per_tag AS (
           SELECT r.tag_id,
                  COUNT(DISTINCT r.bracket_at) AS rounds_seen,
                  AVG(CASE WHEN r.wave_count = 1 AND (r.hops IS NULL OR r.hops <= 1) THEN 1.0 ELSE 0.0 END) AS direct_share,
                  AVG(r.rssi) AS rssi_mean,
                  AVG(CAST(r.rssi AS REAL) * r.rssi) - AVG(r.rssi) * AVG(r.rssi) AS rssi_var,
                  AVG(CASE WHEN r.link_id IS NOT NULL AND r.link_id = (SELECT radio_id FROM devices WHERE imei = :imei)
                           THEN 1.0 ELSE 0.0 END) AS via_reader_share
             FROM readings r
            WHERE r.device_imei = :imei AND r.bracket_at >= :since AND r.rssi IS NOT NULL
            GROUP BY r.tag_id
         ), best_other AS (
           SELECT tag_id, MAX(m) AS rssi_other FROM (
             SELECT r.tag_id, r.device_imei, AVG(r.rssi) AS m
               FROM readings r JOIN devices d ON d.imei = r.device_imei
              WHERE d.org_id = :org AND r.device_imei <> :imei
                AND r.bracket_at >= :since AND r.rssi IS NOT NULL
              GROUP BY r.tag_id, r.device_imei
           ) GROUP BY tag_id
         )
         SELECT p.tag_id, p.rounds_seen, p.direct_share, p.rssi_mean, p.rssi_var, p.via_reader_share,
                b.rssi_other
           FROM per_tag p LEFT JOIN best_other b ON b.tag_id = p.tag_id`,
      )
      .all({ imei, org: orgId, since }) as Array<{
      tag_id: string;
      rounds_seen: number;
      direct_share: number;
      rssi_mean: number;
      rssi_var: number | null;
      via_reader_share: number;
      rssi_other: number | null;
    }>;

    return {
      totalRounds,
      tags: rows.map((r) => ({
        tagId: r.tag_id,
        roundsSeen: r.rounds_seen,
        directShare: r.direct_share,
        rssiMean: r.rssi_mean,
        // Floating-point error can make the single-pass variance very slightly
        // negative when every reading is identical, which is exactly the case
        // a carried tag produces.
        rssiVariance: Math.max(0, r.rssi_var ?? 0),
        viaReaderShare: r.via_reader_share,
        rssiOther: r.rssi_other,
      })),
    };
  }

  /** Every radio id currently set across the fleet — the "that's a reader, not a tag" gate. */
  allRadioIds(): Set<string> {
    const rows = this.db.prepare('SELECT radio_id FROM devices WHERE radio_id IS NOT NULL').all() as Array<{
      radio_id: string;
    }>;
    return new Set(rows.map((r) => r.radio_id));
  }

  // --- Tag whitelist -------------------------------------------------------

  /** Adds tag IDs to an organisation's whitelist, ignoring ones already there. */
  addOrgTags(orgId: string, tagIds: string[]): number {
    const stmt = this.db.prepare(
      'INSERT INTO org_tags (org_id, tag_id, label, created_at) VALUES (?, ?, NULL, ?) ON CONFLICT DO NOTHING',
    );
    const now = Date.now();
    let added = 0;
    this.db.exec('BEGIN');
    try {
      for (const tagId of tagIds) {
        added += Number(stmt.run(orgId, tagId, now).changes ?? 0);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return added;
  }

  setOrgTagLabel(orgId: string, tagId: string, label: string | null): void {
    this.db.prepare('UPDATE org_tags SET label = ? WHERE org_id = ? AND tag_id = ?').run(label, orgId, tagId);
  }

  removeOrgTag(orgId: string, tagId: string): void {
    this.db.prepare('DELETE FROM org_tags WHERE org_id = ? AND tag_id = ?').run(orgId, tagId);
  }

  /**
   * Every organisation whose whitelist lists a tag this reader heard in
   * [`from`, `to`] — who else a batch of readings matters to, beyond the
   * reader's own organisation, so their open screens can be told.
   */
  orgsListingTagsHeardBy(imei: string, from: number, to: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT t.org_id FROM readings r
           JOIN org_tags t ON t.tag_id = r.tag_id
          WHERE r.device_imei = ? AND r.bracket_at BETWEEN ? AND ?`,
      )
      .all(imei, from, to) as Array<{ org_id: string }>;
    return rows.map((r) => r.org_id);
  }

  /** The whitelist plus, for each entry, when that tag was last heard by any reader. */
  listOrgTags(orgId: string): OrgTagRow[] {
    const rows = this.db
      .prepare(
        `SELECT t.org_id, t.tag_id, t.label, t.hidden, t.created_at,
                (SELECT MAX(r.bracket_at) FROM readings r WHERE r.tag_id = t.tag_id) AS last_seen_at
         FROM org_tags t WHERE t.org_id = ?
         ORDER BY t.tag_id ASC`,
      )
      .all(orgId) as Array<{
      org_id: string;
      tag_id: string;
      label: string | null;
      hidden: number;
      created_at: number;
      last_seen_at: number | null;
    }>;
    return rows.map((r) => ({
      orgId: r.org_id,
      tagId: r.tag_id,
      label: r.label,
      hidden: toBool(r.hidden),
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
    }));
  }

  /**
   * Switches one tag off (or back on) for the whole organisation. Any member
   * may do this — it records something about the tag, not about the viewer, so
   * gating it behind admin would mean the person who notices a dead tag cannot
   * be the one to act on it.
   */
  setOrgTagHidden(orgId: string, tagId: string, hidden: boolean): void {
    this.db.prepare('UPDATE org_tags SET hidden = ? WHERE org_id = ? AND tag_id = ?').run(hidden ? 1 : 0, orgId, tagId);
  }

  // --- Geofences -------------------------------------------------------------

  /**
   * Stores the full set of regions one reader currently reports, replacing
   * whatever that reader reported before. A region it no longer reports loses
   * this reader as a source, and a region left with no source at all (and any
   * row from before sources were tracked) is deleted — which is what stops an
   * edited geofence showing beside its old shape. Returns how many regions
   * were pruned.
   */
  replaceDeviceGeofences(orgId: string, imei: string, regions: GeofenceRegion[]): number {
    const upsert = this.db.prepare(
      `INSERT OR REPLACE INTO geofences (org_id, region_id, name, color, coordinates, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const addSource = this.db.prepare(
      'INSERT OR IGNORE INTO geofence_sources (org_id, region_id, device_imei) VALUES (?, ?, ?)',
    );
    const prune = this.db.prepare(
      `DELETE FROM geofences
        WHERE org_id = ?
          AND NOT EXISTS (SELECT 1 FROM geofence_sources s
                           WHERE s.org_id = geofences.org_id AND s.region_id = geofences.region_id)`,
    );
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      // Every org this reader fed before, as well as its current one: a reader
      // moved to another organisation stops vouching for the old one's regions.
      const orgs = new Set<string>([orgId]);
      const previous = this.db
        .prepare('SELECT DISTINCT org_id FROM geofence_sources WHERE device_imei = ?')
        .all(imei) as Array<{ org_id: string }>;
      for (const r of previous) orgs.add(r.org_id);

      this.db.prepare('DELETE FROM geofence_sources WHERE device_imei = ?').run(imei);
      for (const r of regions) {
        upsert.run(orgId, r.regionId, r.name, r.color, JSON.stringify(r.coordinates), now);
        addSource.run(orgId, r.regionId, imei);
      }
      let pruned = 0;
      for (const org of orgs) pruned += Number(prune.run(org).changes);
      this.db.exec('COMMIT');
      return pruned;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  listGeofences(orgId: string): GeofenceRegion[] {
    const rows = this.db
      .prepare('SELECT region_id, name, color, coordinates FROM geofences WHERE org_id = ? ORDER BY name COLLATE NOCASE ASC')
      .all(orgId) as Array<{ region_id: string; name: string; color: string | null; coordinates: string }>;
    return rows.map((r) => ({
      regionId: r.region_id,
      name: r.name,
      color: r.color,
      coordinates: JSON.parse(r.coordinates) as Array<[number, number]>,
    }));
  }

  /**
   * Tag IDs a device actually heard that nobody has whitelisted yet — the queue
   * an admin works from when a new batch of tags is deployed into the field.
   * "Nobody" means no organisation at all: a tag another organisation has
   * whitelisted is already that organisation's, whichever reader heard it.
   */
  listUnclaimedTags(sinceMs: number, orgId?: string): UnclaimedTagRow[] {
    const where = orgId ? 'AND d.org_id = ?' : '';
    const stmt = this.db.prepare(
      `SELECT r.tag_id, r.device_imei, d.org_id, o.name AS org_name,
              MAX(r.bracket_at) AS last_seen_at, COUNT(*) AS reading_count
       FROM readings r
       JOIN devices d ON d.imei = r.device_imei
       LEFT JOIN organisations o ON o.id = d.org_id
       WHERE r.bracket_at >= ? ${where}
         AND NOT EXISTS (SELECT 1 FROM org_tags t WHERE t.tag_id = r.tag_id)
       GROUP BY r.tag_id, r.device_imei, d.org_id
       ORDER BY last_seen_at DESC`,
    );
    const rows = (orgId ? stmt.all(sinceMs, orgId) : stmt.all(sinceMs)) as Array<{
      tag_id: string;
      device_imei: string;
      org_id: string;
      org_name: string | null;
      last_seen_at: number;
      reading_count: number;
    }>;
    return rows.map((r) => ({
      tagId: r.tag_id,
      deviceImei: r.device_imei,
      orgId: r.org_id,
      orgName: r.org_name,
      lastSeenAt: r.last_seen_at,
      readingCount: r.reading_count,
    }));
  }

  // --- TTN LoRaWAN applications --------------------------------------------

  private static readonly TTN_APP_SELECT = `
    SELECT a.application_id, a.device_imei, a.label, a.created_at,
           d.org_id, o.name AS org_name,
           (SELECT MAX(u.received_at) FROM ttn_uplinks u WHERE u.device_imei = a.device_imei) AS last_uplink_at,
           (SELECT COUNT(*) FROM ttn_uplinks u WHERE u.device_imei = a.device_imei) AS uplink_count
      FROM ttn_applications a
      JOIN devices d ON d.imei = a.device_imei
      LEFT JOIN organisations o ON o.id = d.org_id`;

  private static toTtnApplicationRow(r: {
    application_id: string;
    device_imei: string;
    label: string;
    created_at: number;
    org_id: string;
    org_name: string | null;
    last_uplink_at: number | null;
    uplink_count: number;
  }): TtnApplicationRow {
    return {
      applicationId: r.application_id,
      orgId: r.org_id,
      orgName: r.org_name,
      deviceImei: r.device_imei,
      label: r.label,
      createdAt: r.created_at,
      lastUplinkAt: r.last_uplink_at,
      uplinkCount: Number(r.uplink_count),
    };
  }

  /**
   * Maps a TTN application to an organisation, creating (or reclaiming) its
   * virtual reader `deviceImei` in the same transaction. The device is pinned
   * to `push`: there is no syslog behind it to scrape.
   *
   * Reclaiming is what makes delete-then-re-add lossless: removing a mapping
   * leaves its device and history in place (see `deleteTtnApplication`), and
   * mapping the same application again picks that device back up, moved to
   * whichever organisation it is now mapped to.
   */
  createTtnApplication(applicationId: string, deviceImei: string, orgId: string, label: string): void {
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      const existing = this.db.prepare('SELECT imei FROM devices WHERE imei = ?').get(deviceImei);
      if (existing) {
        this.db
          .prepare("UPDATE devices SET org_id = ?, label = ?, ingest_mode = 'push' WHERE imei = ?")
          .run(orgId, label, deviceImei);
      } else {
        this.db
          .prepare("INSERT INTO devices (imei, org_id, label, ingest_mode, created_at) VALUES (?, ?, ?, 'push', ?)")
          .run(deviceImei, orgId, label, now);
      }
      this.db
        .prepare('INSERT INTO ttn_applications (application_id, device_imei, label, created_at) VALUES (?, ?, ?, ?)')
        .run(applicationId, deviceImei, label, now);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getTtnApplication(applicationId: string): TtnApplicationRow | null {
    const row = this.db.prepare(`${Store.TTN_APP_SELECT} WHERE a.application_id = ?`).get(applicationId) as
      | Parameters<typeof Store.toTtnApplicationRow>[0]
      | undefined;
    return row ? Store.toTtnApplicationRow(row) : null;
  }

  listTtnApplications(): TtnApplicationRow[] {
    const rows = this.db
      .prepare(`${Store.TTN_APP_SELECT} ORDER BY o.name COLLATE NOCASE ASC, a.application_id ASC`)
      .all() as Array<Parameters<typeof Store.toTtnApplicationRow>[0]>;
    return rows.map(Store.toTtnApplicationRow);
  }

  /** The label is written to both rows so the virtual reader reads the same in the device list. */
  updateTtnApplication(applicationId: string, patch: { orgId?: string; label?: string }): void {
    const app = this.getTtnApplication(applicationId);
    if (!app) return;
    this.db.exec('BEGIN');
    try {
      if (patch.label !== undefined) {
        this.db.prepare('UPDATE ttn_applications SET label = ? WHERE application_id = ?').run(patch.label, applicationId);
        this.db.prepare('UPDATE devices SET label = ? WHERE imei = ?').run(patch.label, app.deviceImei);
      }
      if (patch.orgId !== undefined) {
        this.db.prepare('UPDATE devices SET org_id = ? WHERE imei = ?').run(patch.orgId, app.deviceImei);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Unmaps the application, so its uplinks are refused from then on. The
   * virtual reader and everything stored against it stay, the same way
   * removing a tag from a whitelist drops the claim and not the readings;
   * deleting that device in Admin → Devices is what removes the history.
   */
  deleteTtnApplication(applicationId: string): void {
    this.db.prepare('DELETE FROM ttn_applications WHERE application_id = ?').run(applicationId);
  }

  /**
   * Stores one decoded LoRaWAN uplink — receipt, reading and the slot's round —
   * in one transaction.
   *
   * The receipt is the dedupe, keyed `(dev_eui, f_cnt, bracket_at)` (see the
   * table for why the slot is part of it). A repeat writes nothing at all.
   *
   * There is one round per virtual reader per slot, shared by every tag that
   * uplinked into it: the first uplink creates it and each later one recounts
   * its tags. `received_at` keeps the *earliest* arrival, which is what the
   * count history shows as the moment the slot's data began to land.
   */
  writeTtnUplink(input: TtnUplinkInput): { duplicate: boolean; newRound: boolean; tagCount: number } {
    const receiptStmt = this.db.prepare(
      `INSERT INTO ttn_uplinks
         (dev_eui, f_cnt, bracket_at, application_id, device_id, device_imei, tag_id, received_at, rssi, gateway_count, payload_hex)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (dev_eui, f_cnt, bracket_at) DO NOTHING`,
    );
    const readingStmt = this.db.prepare(
      `INSERT OR REPLACE INTO readings
       (bracket_at, device_imei, tag_id, battery_mv, rssi, hops, wave_count, movement_state, lat, lon, has_gps, fw_patch, gps_age_s, link_id, triggers, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const roundExistsStmt = this.db.prepare('SELECT 1 FROM rounds WHERE bracket_at = ? AND device_imei = ?');
    const roundStmt = this.db.prepare(
      `INSERT INTO rounds
         (bracket_at, device_imei, tag_count, duration_seconds, unit_battery_mv, reader_fw, timed_out, source, received_at)
       VALUES (?, ?, (SELECT COUNT(*) FROM readings WHERE bracket_at = ? AND device_imei = ?), NULL, NULL, NULL, 0, 'ttn', ?)
       ON CONFLICT (bracket_at, device_imei) DO UPDATE SET
         tag_count   = excluded.tag_count,
         source      = 'ttn',
         received_at = MIN(COALESCE(rounds.received_at, excluded.received_at), excluded.received_at)`,
    );
    const countStmt = this.db.prepare('SELECT tag_count FROM rounds WHERE bracket_at = ? AND device_imei = ?');

    const r = input.reading;
    this.db.exec('BEGIN');
    try {
      const inserted = receiptStmt.run(
        input.devEui,
        input.fCnt,
        r.bracketAt,
        input.applicationId,
        input.deviceId,
        r.deviceImei,
        r.tagId,
        input.receivedAt,
        r.rssi,
        input.gatewayCount,
        input.payloadHex,
      );
      if (Number(inserted.changes) === 0) {
        this.db.exec('COMMIT');
        return { duplicate: true, newRound: false, tagCount: 0 };
      }

      const newRound = roundExistsStmt.get(r.bracketAt, r.deviceImei) === undefined;
      readingStmt.run(
        r.bracketAt,
        r.deviceImei,
        r.tagId,
        r.batteryMv,
        r.rssi,
        r.hops,
        r.waveCount,
        r.movementState,
        r.lat,
        r.lon,
        r.hasGps ? 1 : 0,
        r.fwPatch,
        r.gpsAgeSeconds,
        r.linkId,
        // `?? null`: fixtures and older callers build readings without the
        // field, and node:sqlite refuses to bind `undefined`.
        r.triggers ?? null,
        r.source,
      );
      roundStmt.run(r.bracketAt, r.deviceImei, r.bracketAt, r.deviceImei, input.receivedAt);
      const count = countStmt.get(r.bracketAt, r.deviceImei) as { tag_count: number };

      if (input.gateways && input.gateways.length > 0) {
        // A gateway's last published location wins; one that stops publishing
        // keeps the last one it did.
        const gatewayStmt = this.db.prepare(
          `INSERT INTO ttn_gateways (gateway_id, eui, lat, lon, altitude, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (gateway_id) DO UPDATE SET
             eui          = COALESCE(excluded.eui, ttn_gateways.eui),
             lat          = COALESCE(excluded.lat, ttn_gateways.lat),
             lon          = COALESCE(excluded.lon, ttn_gateways.lon),
             altitude     = COALESCE(excluded.altitude, ttn_gateways.altitude),
             last_seen_at = MAX(ttn_gateways.last_seen_at, excluded.last_seen_at)`,
        );
        const heardStmt = this.db.prepare(
          `INSERT OR IGNORE INTO ttn_uplink_gateways
             (dev_eui, f_cnt, bracket_at, gateway_id, device_imei, tag_id, received_at, rssi, snr)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const g of input.gateways) {
          gatewayStmt.run(g.gatewayId, g.eui, g.lat, g.lon, g.altitude, input.receivedAt);
          heardStmt.run(input.devEui, input.fCnt, r.bracketAt, g.gatewayId, r.deviceImei, r.tagId, input.receivedAt, g.rssi, g.snr);
        }
      }
      this.db.exec('COMMIT');
      return { duplicate: false, newRound, tagCount: Number(count.tag_count) };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // --- Readings ------------------------------------------------------------

  /**
   * Writes a poll's worth of readings and rounds in one transaction — the
   * log-scraping path's only way in.
   *
   * An upsert rather than a plain `INSERT`: every poll deliberately re-reads an
   * overlapping window (a device can upload a bracket late), so the same row
   * arriving twice has to be a no-op rather than a constraint error.
   *
   * It is an upsert *with a condition* rather than `INSERT OR REPLACE`, because
   * the same campaign also arrives by the push path for units on firmware that
   * can POST it, and **a pushed row wins**. The two paths describe the same
   * discovery, but not equally well: the push carries the firmware's own on-air
   * duration and the exact moment the data reached us, while a scrape has only
   * a duration inferred from the bracket boundary and no arrival time at all.
   * So a scraped row is written only over another scraped row, never over a
   * pushed one.
   *
   * The one thing a scrape knows that a push does not is the reader's own
   * supply voltage, printed on the log's time marks and absent from the CBOR
   * body — so that single column is still filled in on a pushed round, which is
   * what the `COALESCE` below is for. Nothing else of a pushed round is touched.
   *
   * With `anchorWindowMs` set, each round's bracket is first resolved to the
   * discovery it belongs to (`resolveDiscoveryAnchor`) — which is how a scraped
   * round finds a pushed one whose key is its exact session time rather than a
   * 15-minute slot. Without it, brackets are written verbatim.
   */
  writeReadings(readings: ReadingInput[], rounds: RoundInput[], opts: { anchorWindowMs?: number } = {}): number {
    const readingStmt = this.db.prepare(
      `INSERT INTO readings
       (bracket_at, device_imei, tag_id, battery_mv, rssi, hops, wave_count, movement_state, lat, lon, has_gps, fw_patch, gps_age_s, link_id, triggers, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (bracket_at, device_imei, tag_id) DO UPDATE SET
         battery_mv = excluded.battery_mv, rssi = excluded.rssi, hops = excluded.hops,
         wave_count = excluded.wave_count, movement_state = excluded.movement_state,
         lat = excluded.lat, lon = excluded.lon, has_gps = excluded.has_gps,
         fw_patch = excluded.fw_patch, gps_age_s = excluded.gps_age_s,
         link_id = excluded.link_id, triggers = excluded.triggers, source = excluded.source
       WHERE readings.source <> 'cbor'`,
    );
    const roundStmt = this.db.prepare(
      `INSERT INTO rounds
       (bracket_at, device_imei, tag_count, duration_seconds, unit_battery_mv, reader_fw, timed_out, source, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (bracket_at, device_imei) DO UPDATE SET
         tag_count        = CASE WHEN rounds.source = 'cbor' THEN rounds.tag_count ELSE excluded.tag_count END,
         duration_seconds = CASE WHEN rounds.source = 'cbor' THEN rounds.duration_seconds ELSE excluded.duration_seconds END,
         reader_fw        = CASE WHEN rounds.source = 'cbor' THEN rounds.reader_fw ELSE excluded.reader_fw END,
         timed_out        = CASE WHEN rounds.source = 'cbor' THEN rounds.timed_out ELSE excluded.timed_out END,
         source           = CASE WHEN rounds.source = 'cbor' THEN rounds.source ELSE excluded.source END,
         received_at      = CASE WHEN rounds.source = 'cbor' THEN rounds.received_at ELSE excluded.received_at END,
         -- The exception: only the log ever sees the reader's own supply
         -- voltage, so this column is filled in even on a pushed round.
         unit_battery_mv  = COALESCE(excluded.unit_battery_mv, rounds.unit_battery_mv)`,
    );

    this.db.exec('BEGIN');
    try {
      // Resolved inside the transaction so a push landing mid-poll can't slip
      // a competing anchor in between the lookup and the write. Keyed by
      // device and the bracket the caller computed; a reading follows its
      // round there.
      const anchors = new Map<string, number>();
      if (opts.anchorWindowMs !== undefined) {
        for (const r of rounds) {
          const key = `${r.deviceImei}|${r.bracketAt}`;
          if (!anchors.has(key)) {
            anchors.set(key, this.resolveDiscoveryAnchor(r.deviceImei, r.bracketAt, opts.anchorWindowMs, 'log'));
          }
        }
      }
      const anchorOf = (imei: string, bracketAt: number): number => anchors.get(`${imei}|${bracketAt}`) ?? bracketAt;

      for (const r of readings) {
        readingStmt.run(
          anchorOf(r.deviceImei, r.bracketAt),
          r.deviceImei,
          r.tagId,
          r.batteryMv,
          r.rssi,
          r.hops,
          r.waveCount,
          r.movementState,
          r.lat,
          r.lon,
          r.hasGps ? 1 : 0,
          r.fwPatch,
          r.gpsAgeSeconds,
          r.linkId,
          r.triggers ?? null,
          r.source,
        );
      }
      for (const r of rounds) {
        roundStmt.run(
          anchorOf(r.deviceImei, r.bracketAt),
          r.deviceImei,
          r.tagCount,
          r.durationSeconds,
          r.unitBatteryMv,
          r.readerFw,
          r.timedOut ? 1 : 0,
          r.source,
          r.receivedAt,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return readings.length;
  }

  /**
   * Writes one pushed tag-discovery campaign — receipt, readings and round —
   * in a single transaction.
   *
   * The receipt is the dedupe: the unit retries a failed POST once inside the
   * same session, so if our 200 was lost on the way back the identical
   * campaign arrives again and the second one has nothing to do. Only a
   * campaign that isn't a retry has its discovery resolved
   * (`resolveDiscoveryAnchor`, when `anchorWindowMs` is given) — the returned
   * `bracketAt` is where it landed, or where the original did for a retry.
   *
   * **This path takes precedence over the log-scraping one**, in whichever
   * order the two arrive. A scraped row describes the same discovery more
   * poorly: its duration is inferred from the bracket boundary rather than
   * measured on air by the firmware, and it has no arrival time at all. So the
   * round is written over whatever is there, and `writeReadings` refuses to
   * write back over it afterwards.
   *
   * `unit_battery_mv` is the single exception, in both directions: the reader's
   * own supply voltage is printed on the log's time marks and is not in the
   * CBOR body at all, so this path must not blank a value the scrape already
   * found (the `COALESCE` below), and the scrape is still allowed to fill it in
   * later on a round this path wrote.
   */
  writeTagDiscoveryPost(input: TagDiscoveryPostInput): { duplicate: boolean; readingsWritten: number; bracketAt: number } {
    const existingStmt = this.db.prepare(
      `SELECT bracket_at FROM tag_discovery_posts
        WHERE device_imei = ? AND primary_device_id = ? AND session_utc = ?`,
    );
    const postStmt = this.db.prepare(
      `INSERT INTO tag_discovery_posts
       (device_imei, primary_device_id, session_utc, received_at, bracket_at, mode, primary_version, record_count, byte_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (device_imei, primary_device_id, session_utc) DO NOTHING`,
    );
    const readingStmt = this.db.prepare(
      `INSERT OR REPLACE INTO readings
       (bracket_at, device_imei, tag_id, battery_mv, rssi, hops, wave_count, movement_state, lat, lon, has_gps, fw_patch, gps_age_s, link_id, triggers, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const roundStmt = this.db.prepare(
      `INSERT INTO rounds
       (bracket_at, device_imei, tag_count, duration_seconds, unit_battery_mv, reader_fw, timed_out, source, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (bracket_at, device_imei) DO UPDATE SET
         tag_count        = excluded.tag_count,
         duration_seconds = excluded.duration_seconds,
         reader_fw        = excluded.reader_fw,
         timed_out        = excluded.timed_out,
         source           = excluded.source,
         received_at      = excluded.received_at,
         -- Never blanked: only the scraped path ever learns this one.
         unit_battery_mv  = COALESCE(excluded.unit_battery_mv, rounds.unit_battery_mv)`,
    );
    // Same statement as `bumpExactIdentityCandidate`, prepared here so it can
    // run inside this method's own transaction rather than opening a second one.
    const candidateStmt = this.db.prepare(
      `INSERT INTO device_identity_candidates
         (device_imei, kind, value, exact, rounds, score, evidence, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, 1, 1, 0, NULL, ?, ?)
       ON CONFLICT (device_imei, kind, value) DO UPDATE SET
         rounds = device_identity_candidates.rounds + 1,
         exact = 1,
         last_seen_at = excluded.last_seen_at`,
    );

    let bracketAt = input.bracketAt;
    this.db.exec('BEGIN');
    try {
      // The dedupe is checked before the anchor is resolved: a retry must
      // report the discovery its first copy landed on, and resolving it
      // afresh would skip that one — it is this device's own pushed round.
      const existing = existingStmt.get(input.deviceImei, input.primaryDeviceId, input.sessionUtc) as
        | { bracket_at: number }
        | undefined;
      if (existing) {
        this.db.exec('COMMIT');
        return { duplicate: true, readingsWritten: 0, bracketAt: existing.bracket_at };
      }

      if (input.anchorWindowMs !== undefined) {
        bracketAt = this.resolveDiscoveryAnchor(input.deviceImei, input.bracketAt, input.anchorWindowMs, 'cbor');
      }

      const inserted = postStmt.run(
        input.deviceImei,
        input.primaryDeviceId,
        input.sessionUtc,
        input.receivedAt,
        bracketAt,
        input.mode,
        input.primaryVersion,
        input.readings.length,
        input.byteCount,
      );
      if (Number(inserted.changes) === 0) {
        this.db.exec('COMMIT');
        return { duplicate: true, readingsWritten: 0, bracketAt };
      }

      // Inside the transaction so a receipt and its evidence can never
      // diverge, and after the dedupe so the firmware's retry-on-lost-200
      // doesn't count the same round twice.
      // `!= null` rather than `!== null`: the field is required by the type,
      // but a caller that predates it passes nothing at all, and an absent id
      // means the same thing as an unusable one — no evidence to record.
      if (input.primaryTagId != null) {
        candidateStmt.run(input.deviceImei, 'radio', input.primaryTagId, input.receivedAt, input.receivedAt);
      }

      for (const r of input.readings) {
        readingStmt.run(
          bracketAt,
          r.deviceImei,
          r.tagId,
          r.batteryMv,
          r.rssi,
          r.hops,
          r.waveCount,
          r.movementState,
          r.lat,
          r.lon,
          r.hasGps ? 1 : 0,
          r.fwPatch,
          r.gpsAgeSeconds,
          r.linkId,
          r.triggers ?? null,
          r.source,
        );
      }
      const round = input.round;
      roundStmt.run(
        bracketAt,
        round.deviceImei,
        round.tagCount,
        round.durationSeconds,
        round.unitBatteryMv,
        round.readerFw,
        round.timedOut ? 1 : 0,
        round.source,
        round.receivedAt,
      );
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return { duplicate: false, readingsWritten: input.readings.length, bracketAt };
  }

  /**
   * Picks the `bracket_at` a new round should land on — which discovery it is
   * part of. Run inside the writer's own transaction.
   *
   * A discovery used to be "one 15-minute bracket", which merged across
   * readers for free but also merged one reader's back-to-back campaigns into
   * a single row, each overwriting the last. Now the key is an anchor: the
   * first round of a discovery sets it, and later rounds within `windowMs` of
   * it join it. The rules, nearest candidate winning at each step:
   *
   * 1. This device's own round in the window — but for a push, only a scraped
   *    one. A push replaces the scrape of the same campaign; another pushed
   *    round from this device is a different campaign (the receipt dedupe has
   *    already caught a true retry), so it must not be joined.
   *    A scrape joins any of its own rounds, which is what keeps re-reading the
   *    same log idempotent and what lets it meet a push of the same campaign.
   * 2. Another device's discovery this device has no round in yet — the
   *    cross-reader merge.
   * 3. Otherwise `atMs` itself starts a new discovery.
   */
  resolveDiscoveryAnchor(imei: string, atMs: number, windowMs: number, source: DiscoverySource): number {
    const own = this.db
      .prepare(
        `SELECT bracket_at FROM rounds
          WHERE device_imei = ? AND bracket_at BETWEEN ? AND ?` +
          (source === 'cbor' ? ` AND source <> 'cbor'` : '') +
          ` ORDER BY ABS(bracket_at - ?) ASC, bracket_at ASC LIMIT 1`,
      )
      .get(imei, atMs - windowMs, atMs + windowMs, atMs) as { bracket_at: number } | undefined;
    if (own) return own.bracket_at;

    const other = this.db
      .prepare(
        `SELECT DISTINCT o.bracket_at FROM rounds o
          WHERE o.device_imei <> ? AND o.bracket_at BETWEEN ? AND ?
            AND NOT EXISTS (SELECT 1 FROM rounds m WHERE m.device_imei = ? AND m.bracket_at = o.bracket_at)
          ORDER BY ABS(o.bracket_at - ?) ASC, o.bracket_at ASC LIMIT 1`,
      )
      .get(imei, atMs - windowMs, atMs + windowMs, imei, atMs) as { bracket_at: number } | undefined;
    if (other) return other.bracket_at;

    return atMs;
  }

  /** Receipts for one device's pushed campaigns, newest first — an admin/debug view. */
  listTagDiscoveryPosts(imei?: string, limit = 50): TagDiscoveryPostRow[] {
    const sql =
      `SELECT device_imei, primary_device_id, session_utc, received_at, bracket_at, mode,
              primary_version, record_count, byte_count
         FROM tag_discovery_posts` +
      (imei ? ' WHERE device_imei = ?' : '') +
      ' ORDER BY received_at DESC LIMIT ?';
    const stmt = this.db.prepare(sql);
    const rows = (imei ? stmt.all(imei, limit) : stmt.all(limit)) as Array<Record<string, number | string>>;
    return rows.map((r) => ({
      deviceImei: String(r['device_imei']),
      primaryDeviceId: Number(r['primary_device_id']),
      sessionUtc: Number(r['session_utc']),
      receivedAt: Number(r['received_at']),
      bracketAt: Number(r['bracket_at']),
      mode: Number(r['mode']),
      primaryVersion: Number(r['primary_version']),
      recordCount: Number(r['record_count']),
      byteCount: Number(r['byte_count']),
    }));
  }

  /**
   * Every GPS-carrying reading for the organisation's whitelisted tags in the
   * window — raw points, one per fix, for a density heatmap. Unlike
   * `tagSnapshots` this deliberately does not collapse to "latest per tag": the
   * whole point of a heatmap is to show where a tag has actually been.
   */
  gpsPoints({ orgId, from, to }: ReadingWindow): GpsPoint[] {
    // Driven from the whitelist, whichever reader heard the tag (see
    // `ownReaderSql`), so each tag is a seek into the (tag, time) index.
    const rows = this.db
      .prepare(
        `SELECT r.lat, r.lon FROM org_tags t
           JOIN readings r ON r.tag_id = t.tag_id
          WHERE t.org_id = ? AND r.bracket_at BETWEEN ? AND ? AND r.has_gps = 1`,
      )
      .all(orgId, from, to) as Array<{ lat: number; lon: number }>;
    return rows;
  }

  /**
   * Every GPS-carrying reading for the given tags in the window, one row per
   * fix — the raw material for the movement map's replay. Unlike `gpsPoints`
   * this keeps `tagId` and `t` so positions can be grouped and stepped through
   * per tag instead of pooled into a single density cloud.
   */
  tagPositions({ orgId, from, to }: ReadingWindow, tagIds: string[]): TagPosition[] {
    if (tagIds.length === 0) return [];
    const placeholders = tagIds.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT r.tag_id, r.lat, r.lon, r.bracket_at AS t FROM org_tags t
           JOIN readings r ON r.tag_id = t.tag_id
          WHERE t.org_id = ? AND r.bracket_at BETWEEN ? AND ? AND r.has_gps = 1
            AND t.tag_id IN (${placeholders})
          ORDER BY r.tag_id ASC, r.bracket_at ASC`,
      )
      .all(orgId, from, to, ...tagIds) as Array<{ tag_id: string; lat: number; lon: number; t: number }>;
    return rows.map((r) => ({ tagId: r.tag_id, lat: r.lat, lon: r.lon, t: r.t }));
  }

  /**
   * Unique-tag count per discovery round, newest first: for each round, how
   * many distinct tags on the organisation's whitelist any reader heard.
   * Readers only deliver discovery rows; which organisation a tag counts for
   * is the whitelist's call alone, so a tag carried in by another
   * organisation's reader counts here exactly as one this organisation's own
   * reader heard. The count is deduped across readers (a tag two readers both
   * heard in the same round counts once), unlike `rounds.tag_count`, which is
   * per reader. The most recent row is "the latest discovery"; the rest is
   * what the count-history list scrolls through.
   *
   * A round is listed when any reader heard a whitelisted tag in it, or when
   * one of the organisation's own readers reported it. The second half is
   * what puts a zero on the list: a discovery that heard nothing, or heard
   * only tags this organisation has not whitelisted, writes a round row and
   * no readings, and driving this off the readings alone made that campaign
   * vanish as though the reader had never reported. A reader that ran and
   * found nothing is a result, and a gap in the history is a different claim
   * entirely: that nothing ran.
   *
   * The timing columns come from the rounds that contributed: the
   * organisation's own readers' rounds, plus the round of any other reader
   * that heard one of its tags. They follow the same precedence the writes
   * do: if any of those rounds was pushed to us, the bracket is reported as
   * `cbor` and only the pushed rounds are consulted for its timing; otherwise
   * it falls back to the scraped ones.
   *
   * - `receivedAt` is when the campaign's data actually reached the server, and
   *   exists only on a pushed round. Earliest wins when several readers pushed
   *   into the same bracket — that is when the round's data started landing.
   *   Null on a scraped bracket, which has no arrival time of its own.
   * - `durationSeconds` is the firmware's own on-air measurement on a pushed
   *   bracket. On a scraped one it stays the old inference: the slowest
   *   device's `rounds.duration_seconds`, how long after the bracket boundary
   *   (discovery is assumed to start exactly on it) the round's last good
   *   block landed. Null when no contributing round row exists (older data).
   *
   * `before` pages the list: only brackets strictly older than it are
   * returned, so passing the oldest `bracketAt` already shown fetches the next
   * page back without repeating or skipping a row.
   */
  listDiscoveryCounts(orgId: string, limit = 200, before?: number): DiscoveryCountPoint[] {
    // One correlated subquery over the bracket's contributing rounds, shaped
    // four ways: `pushed` picks the rounds this path is allowed to look at, so
    // "pushed if there are any, scraped otherwise" is a COALESCE of two of them
    // rather than a second pass over the table.
    const roundAgg = (aggregate: string, pushed: boolean): string =>
      `(SELECT ${aggregate} FROM rounds ro
         WHERE ro.bracket_at = r.bracket_at
           AND ro.source ${pushed ? '<>' : '='} 'log'
           AND (ro.device_imei IN (SELECT imei FROM devices WHERE org_id = :org)
                OR EXISTS (SELECT 1 FROM readings x JOIN org_tags xt ON xt.tag_id = x.tag_id
                            WHERE xt.org_id = :org AND x.bracket_at = ro.bracket_at
                              AND x.device_imei = ro.device_imei)))`;
    // The bracket list is a union of the two sources so that a round with no
    // whitelisted readings still gets a row; the count is then a lookup back
    // into the readings, which yields 0 for exactly those brackets. `r` stays
    // the alias the `roundAgg` subqueries correlate on.
    const rows = this.db
      .prepare(
        `WITH r AS (
           SELECT bracket_at FROM (
             SELECT rd.bracket_at AS bracket_at
               FROM org_tags t
               JOIN readings rd ON rd.tag_id = t.tag_id
              WHERE t.org_id = :org
             UNION
             SELECT ro2.bracket_at AS bracket_at
               FROM rounds ro2
               JOIN devices d ON d.imei = ro2.device_imei
              WHERE d.org_id = :org
           )
           WHERE :before IS NULL OR bracket_at < :before
           ORDER BY bracket_at DESC
           LIMIT :limit
         )
         SELECT r.bracket_at AS bracket_at,
                (SELECT COUNT(DISTINCT rd.tag_id)
                   FROM readings rd
                  WHERE rd.bracket_at = r.bracket_at
                    AND rd.tag_id IN (SELECT tag_id FROM org_tags WHERE org_id = :org)) AS count,
                COALESCE(
                  ${roundAgg('MAX(ro.duration_seconds)', true)},
                  ${roundAgg('MAX(ro.duration_seconds)', false)}
                ) AS duration_seconds,
                ${roundAgg('MIN(ro.received_at)', true)} AS received_at,
                ${roundAgg('COUNT(*)', true)} AS pushed_rounds,
                ${roundAgg('MIN(ro.source)', true)} AS pushed_source
           FROM r
          ORDER BY r.bracket_at DESC`,
      )
      .all({ org: orgId, limit, before: before ?? null }) as Array<{
      bracket_at: number;
      count: number;
      duration_seconds: number | null;
      received_at: number | null;
      pushed_rounds: number | null;
      pushed_source: string | null;
    }>;
    return rows.map((r) => ({
      bracketAt: r.bracket_at,
      count: r.count,
      durationSeconds: r.duration_seconds,
      receivedAt: r.received_at,
      // 'cbor' sorts before 'ttn', so a bracket both a CBOR reader and the
      // LoRaWAN network reported at is labelled by the reader's campaign.
      source: Number(r.pushed_rounds ?? 0) > 0 ? asDiscoverySource(r.pushed_source) : 'log',
    }));
  }

  /**
   * Everything stored behind one count-history row: each reader's own round for
   * the bracket, the CBOR receipt for the readers that pushed theirs, and every
   * individual reading, uncollapsed.
   *
   * Unlike `listDiscoveryCounts` this is not deduped or aggregated in any way —
   * the point of it is to show what actually landed, including two readers'
   * separate rows for the same tag and including tags that are not on the
   * organisation's whitelist, since "why is this tag not showing up" is one of
   * the questions it exists to answer. The route restricts it to `dev` and
   * `admin` accounts for exactly that reason.
   *
   * The rounds are the organisation's own readers' only. The readings are
   * everything its own readers heard, plus any other reader's readings of a
   * tag on its whitelist — those count towards its rounds too (see
   * `listDiscoveryCounts`) — with that other reader's IMEI withheld.
   */
  discoveryDetail(orgId: string, bracketAt: number): DiscoveryDetail {
    const roundRows = this.db
      .prepare(
        `SELECT ro.device_imei, d.label AS device_label, ro.tag_count, ro.duration_seconds,
                ro.unit_battery_mv, ro.reader_fw, ro.timed_out, ro.source, ro.received_at,
                p.primary_device_id, p.session_utc, p.mode, p.primary_version, p.record_count, p.byte_count
           FROM rounds ro
           JOIN devices d ON d.imei = ro.device_imei
           LEFT JOIN tag_discovery_posts p
             ON p.device_imei = ro.device_imei AND p.bracket_at = ro.bracket_at
          WHERE d.org_id = :org AND ro.bracket_at = :bracket
          ORDER BY d.label COLLATE NOCASE ASC, ro.device_imei ASC`,
      )
      .all({ org: orgId, bracket: bracketAt }) as Array<{
      device_imei: string;
      device_label: string | null;
      tag_count: number;
      duration_seconds: number | null;
      unit_battery_mv: number | null;
      reader_fw: string | null;
      timed_out: number;
      source: string;
      received_at: number | null;
      primary_device_id: number | null;
      session_utc: number | null;
      mode: number | null;
      primary_version: number | null;
      record_count: number | null;
      byte_count: number | null;
    }>;

    const readingRows = this.db
      .prepare(
        `SELECT ${ownReaderSql('r')} AS device_imei, r.tag_id, r.battery_mv, r.rssi, r.hops, r.wave_count,
                r.movement_state, r.lat, r.lon, r.has_gps, r.fw_patch, r.gps_age_s, r.link_id, r.triggers, r.source
           FROM readings r
          WHERE r.bracket_at = :bracket
            AND (r.device_imei IN (SELECT imei FROM devices WHERE org_id = :org)
                 OR r.tag_id IN (SELECT tag_id FROM org_tags WHERE org_id = :org))
          -- Wave first, then hops: the two columns that say where a tag sat in
          -- the mesh, so the table reads outward from the primary. The
          -- IS NULL terms push basic-mode rows (which report neither) to the
          -- bottom rather than letting SQLite sort their nulls to the top as
          -- if they were the lowest value.
          ORDER BY r.wave_count IS NULL, r.wave_count ASC,
                   r.hops IS NULL, r.hops ASC,
                   r.tag_id ASC, r.device_imei ASC`,
      )
      .all({ org: orgId, bracket: bracketAt }) as Array<{
      device_imei: string | null;
      tag_id: string;
      battery_mv: number | null;
      rssi: number | null;
      hops: number | null;
      wave_count: number | null;
      movement_state: number | null;
      lat: number | null;
      lon: number | null;
      has_gps: number;
      fw_patch: number | null;
      gps_age_s: number | null;
      link_id: string | null;
      triggers: number | null;
      source: string;
    }>;

    const rounds: DiscoveryRoundDetail[] = roundRows.map((r) => {
      // The receipt is only there for a reader that pushed; a scraped round
      // has no CBOR envelope to show.
      const post: DiscoveryPostDetail | null =
        r.primary_device_id === null
          ? null
          : {
              primaryDeviceId: r.primary_device_id,
              sessionUtc: Number(r.session_utc),
              mode: Number(r.mode),
              primaryVersion: Number(r.primary_version),
              recordCount: Number(r.record_count),
              byteCount: Number(r.byte_count),
            };
      return {
        deviceImei: r.device_imei,
        deviceLabel: r.device_label && r.device_label.length > 0 ? r.device_label : null,
        tagCount: r.tag_count,
        durationSeconds: r.duration_seconds,
        unitBatteryMv: r.unit_battery_mv,
        readerFw: r.reader_fw,
        timedOut: toBool(r.timed_out),
        source: asDiscoverySource(r.source),
        receivedAt: r.received_at,
        post,
      };
    });

    const readings: DiscoveryReadingDetail[] = readingRows.map((r) => ({
      deviceImei: r.device_imei,
      tagId: r.tag_id,
      batteryMv: r.battery_mv,
      rssi: r.rssi,
      hops: r.hops,
      waveCount: r.wave_count,
      movementState: r.movement_state,
      lat: r.lat,
      lon: r.lon,
      hasGps: toBool(r.has_gps),
      fwVersionPatch: r.fw_patch,
      gpsAgeSeconds: r.gps_age_s,
      linkId: r.link_id,
      triggers: r.triggers,
      source: asDiscoverySource(r.source),
    }));

    return { bracketAt, rounds, readings };
  }

  /** The most recent bracket this device has any reading for, or null if it has never reported. */
  latestBracketFor(imei: string): number | null {
    const row = this.db.prepare('SELECT MAX(bracket_at) AS t FROM readings WHERE device_imei = ?').get(imei) as
      | { t: number | null }
      | undefined;
    return row?.t ?? null;
  }

  /**
   * Latest known state of every whitelisted tag the organisation heard in the
   * window. Two separate "latest" passes, because the newest reading of a tag
   * frequently carries no fix while an older one does — the position is a
   * property of the tag, not of the scan that happened to mention it.
   *
   * Every reader's readings count, whichever organisation owns the reader:
   * the whitelist alone decides whose tag it is. `sourceDeviceImei` is null
   * when the latest reading came in through another organisation's reader.
   */
  tagSnapshots({ orgId, from, to }: ReadingWindow): TagSnapshot[] {
    const scope = `r.bracket_at BETWEEN :from AND :to`;
    const rows = this.db
      .prepare(
        // Driven from the whitelist, one handful of index seeks per tag,
        // rather than gathering every reading in the window and ranking them:
        // the window is a year, so that grew with the org's whole history
        // while this grows only with its tag count. Every subquery scopes
        // `r` the same way — in the window, read by any reader — so they all
        // agree on what "the tag's readings" are. Only the round count still walks the window, and it
        // does so in the (tag, time, device) index without touching the table.
        `WITH picks AS (
           SELECT t.tag_id, t.label,
                  (SELECT r.rowid FROM readings r
                    WHERE r.tag_id = t.tag_id AND ${scope}
                    ORDER BY r.bracket_at DESC, r.device_imei DESC LIMIT 1) AS latest_id,
                  (SELECT r.rowid FROM readings r
                    WHERE r.tag_id = t.tag_id AND r.has_gps = 1 AND ${scope}
                    ORDER BY r.bracket_at DESC, r.device_imei DESC LIMIT 1) AS gps_id,
                  -- Where the current still streak starts from: the tag's
                  -- last reading that wasn't still (moving, or no state at all).
                  (SELECT MAX(r.bracket_at) FROM readings r
                    WHERE r.tag_id = t.tag_id AND r.movement_state IS NOT 1 AND ${scope}) AS not_still_at,
                  (SELECT COUNT(DISTINCT r.bracket_at) FROM readings r
                    WHERE r.tag_id = t.tag_id AND ${scope}) AS reading_count
             FROM org_tags t
            WHERE t.org_id = :org
         )
         SELECT p.tag_id, p.label, l.bracket_at AS last_seen_at, l.battery_mv, l.rssi, l.hops,
                l.wave_count, l.movement_state, l.fw_patch, l.link_id, l.triggers,
                ${ownReaderSql('l')} AS source_device_imei,
                g.lat, g.lon, g.bracket_at AS fix_at, g.gps_age_s, p.reading_count,
                -- The first still reading after that. Two readers disagreeing
                -- in the latest round can leave no streak to measure; the
                -- latest reading itself is the start then.
                CASE WHEN l.movement_state = 1 THEN COALESCE(
                  (SELECT MIN(r.bracket_at) FROM readings r
                    WHERE r.tag_id = p.tag_id AND r.movement_state = 1 AND ${scope}
                      AND r.bracket_at > COALESCE(p.not_still_at, :from - 1)),
                  l.bracket_at) END AS still_since
           FROM picks p
           JOIN readings l ON l.rowid = p.latest_id
           LEFT JOIN readings g ON g.rowid = p.gps_id
          ORDER BY l.bracket_at DESC, p.tag_id ASC`,
      )
      .all({ org: orgId, from, to }) as Array<{
      tag_id: string;
      label: string | null;
      last_seen_at: number;
      battery_mv: number | null;
      rssi: number | null;
      hops: number | null;
      wave_count: number | null;
      movement_state: number | null;
      fw_patch: number | null;
      link_id: string | null;
      triggers: number | null;
      source_device_imei: string | null;
      lat: number | null;
      lon: number | null;
      fix_at: number | null;
      gps_age_s: number | null;
      reading_count: number;
      still_since: number | null;
    }>;

    return rows.map((r) => ({
      tagId: r.tag_id,
      label: r.label,
      lastSeenAt: r.last_seen_at,
      batteryMv: r.battery_mv,
      rssi: r.rssi,
      hops: r.hops,
      waveCount: r.wave_count,
      movementState: r.movement_state,
      fwVersionPatch: r.fw_patch,
      linkId: r.link_id,
      triggers: r.triggers,
      sourceDeviceImei: r.source_device_imei,
      lat: r.lat,
      lon: r.lon,
      fixAt: r.fix_at,
      gpsAgeSeconds: r.gps_age_s,
      readingCount: r.reading_count,
      stillSince: r.still_since,
    }));
  }

  /**
   * Every raw reading of a whitelisted tag in the window, oldest first — what
   * `snapshotsAt` in core rolls forward to show any past round in the browser.
   * `from` is exclusive, `to` inclusive, to sit right after a `tagSnapshots`
   * taken `to: from`.
   */
  historyReadings({ orgId, from, to }: ReadingWindow): HistoryReading[] {
    const rows = this.db
      .prepare(
        `SELECT r.bracket_at, ${ownReaderSql('r')} AS device_imei, r.tag_id, r.battery_mv, r.rssi, r.hops,
                r.wave_count, r.movement_state, r.lat, r.lon, r.has_gps, r.fw_patch, r.gps_age_s, r.link_id,
                r.triggers
           FROM org_tags t
           JOIN readings r ON r.tag_id = t.tag_id
          WHERE t.org_id = :org AND r.bracket_at > :from AND r.bracket_at <= :to
          ORDER BY r.bracket_at ASC, r.device_imei ASC`,
      )
      .all({ org: orgId, from, to }) as Array<{
      bracket_at: number;
      device_imei: string | null;
      tag_id: string;
      battery_mv: number | null;
      rssi: number | null;
      hops: number | null;
      wave_count: number | null;
      movement_state: number | null;
      lat: number | null;
      lon: number | null;
      has_gps: number;
      fw_patch: number | null;
      gps_age_s: number | null;
      link_id: string | null;
      triggers: number | null;
    }>;
    return rows.map((r) => ({
      bracketAt: r.bracket_at,
      deviceImei: r.device_imei,
      tagId: r.tag_id,
      batteryMv: r.battery_mv,
      rssi: r.rssi,
      hops: r.hops,
      waveCount: r.wave_count,
      movementState: r.movement_state,
      lat: r.lat,
      lon: r.lon,
      hasGps: toBool(r.has_gps),
      fwVersionPatch: r.fw_patch,
      gpsAgeSeconds: r.gps_age_s,
      linkId: r.link_id,
      triggers: r.triggers,
    }));
  }

  /**
   * Every device's own reading of every tag in the org's single most recent
   * discovery bracket — unlike `tagSnapshots`, which keeps only one row per
   * tag org-wide, this keeps one row per (tag, device) so a tag two readers
   * both heard that round yields a link line from each, not just one.
   */
  linkReadings({ orgId, from, to }: ReadingWindow): LinkReading[] {
    const rows = this.db
      .prepare(
        `WITH scoped AS (
           SELECT r.* FROM org_tags t
             JOIN readings r ON r.tag_id = t.tag_id
            WHERE t.org_id = :org AND r.bracket_at BETWEEN :from AND :to
         ),
         latest_bracket AS (SELECT MAX(bracket_at) AS b FROM scoped)
         SELECT s.tag_id, ${ownReaderSql('s')} AS source_device_imei, s.link_id, s.wave_count
           FROM scoped s, latest_bracket b
          WHERE s.bracket_at = b.b`,
      )
      .all({ org: orgId, from, to }) as Array<{
      tag_id: string;
      source_device_imei: string | null;
      link_id: string | null;
      wave_count: number | null;
    }>;

    return rows.map((r) => ({
      tagId: r.tag_id,
      sourceDeviceImei: r.source_device_imei,
      linkId: r.link_id,
      waveCount: r.wave_count,
    }));
  }

  /**
   * Battery over time, one series per tag.
   *
   * A tag reporting every 15 minutes for a month is ~2,900 points; several tags
   * of that would be megabytes of JSON to draw a few hundred pixels wide. When
   * `bucketMinutes` is set, readings are averaged into fixed buckets in SQL, so
   * the response size follows the chart's width rather than the fleet's chattiness.
   */
  batterySeries(
    { orgId, from, to }: ReadingWindow,
    tagIds: string[],
    bucketMinutes: number,
  ): BatterySeries[] {
    if (tagIds.length === 0) return [];
    const placeholders = tagIds.map(() => '?').join(', ');
    const bucketMs = Math.max(1, Math.round(bucketMinutes)) * 60_000;

    const rows = this.db
      .prepare(
        `SELECT r.tag_id,
                (r.bracket_at / ${bucketMs}) * ${bucketMs} AS t,
                CAST(ROUND(AVG(r.battery_mv)) AS INTEGER)  AS mv
           FROM org_tags ot
           JOIN readings r ON r.tag_id = ot.tag_id
          WHERE ot.org_id = ? AND r.bracket_at BETWEEN ? AND ?
            AND r.battery_mv IS NOT NULL
            AND ot.tag_id IN (${placeholders})
          GROUP BY r.tag_id, t
          ORDER BY r.tag_id ASC, t ASC`,
      )
      .all(orgId, from, to, ...tagIds) as Array<{ tag_id: string; t: number; mv: number }>;

    const labels = new Map(this.listOrgTags(orgId).map((t) => [t.tagId, t.label]));
    const byTag = new Map<string, BatterySeries>();
    for (const row of rows) {
      let series = byTag.get(row.tag_id);
      if (!series) {
        series = { tagId: row.tag_id, label: labels.get(row.tag_id) ?? null, points: [] };
        byTag.set(row.tag_id, series);
      }
      series.points.push({ t: row.t, mv: row.mv });
    }
    return [...byTag.values()];
  }

  // --- Ingest bookkeeping --------------------------------------------------

  startIngestRun(imei: string): number {
    const result = this.db
      .prepare("INSERT INTO ingest_runs (device_imei, started_at, status) VALUES (?, ?, 'running')")
      .run(imei, Date.now());
    return Number(result.lastInsertRowid);
  }

  finishIngestRun(
    id: number,
    status: 'ok' | 'error',
    counts: { blocksParsed: number; readingsWritten: number },
    error: string | null = null,
  ): void {
    this.db
      .prepare(
        `UPDATE ingest_runs SET finished_at = ?, status = ?, blocks_parsed = ?, readings_written = ?, error = ?
         WHERE id = ?`,
      )
      .run(Date.now(), status, counts.blocksParsed, counts.readingsWritten, error, id);
  }

  listIngestRuns(limit = 50, imei?: string): IngestRunRow[] {
    const stmt = this.db.prepare(
      `SELECT id, device_imei, started_at, finished_at, status, blocks_parsed, readings_written, error
       FROM ingest_runs ${imei ? 'WHERE device_imei = ?' : ''}
       ORDER BY started_at DESC LIMIT ?`,
    );
    const rows = (imei ? stmt.all(imei, limit) : stmt.all(limit)) as Array<{
      id: number;
      device_imei: string;
      started_at: number;
      finished_at: number | null;
      status: string;
      blocks_parsed: number;
      readings_written: number;
      error: string | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      deviceImei: r.device_imei,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      status: r.status,
      blocksParsed: r.blocks_parsed,
      readingsWritten: r.readings_written,
      error: r.error,
    }));
  }

  // --- App settings --------------------------------------------------------

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  // --- User preferences ------------------------------------------------------

  /** Raw JSON, or null if this user has never saved a preference. */
  getUserPreferences(userId: string): string | null {
    const row = this.db.prepare('SELECT prefs FROM user_preferences WHERE user_id = ?').get(userId) as
      | { prefs: string }
      | undefined;
    return row?.prefs ?? null;
  }

  setUserPreferences(userId: string, prefsJson: string): void {
    this.db
      .prepare(
        'INSERT INTO user_preferences (user_id, prefs) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET prefs = excluded.prefs',
      )
      .run(userId, prefsJson);
  }

  // --- Bot access tokens ----------------------------------------------------

  createBotToken(id: string, tokenHash: string, orgId: string, level: string, label: string, createdAt: number): void {
    this.db
      .prepare('INSERT INTO bot_tokens (id, token_hash, org_id, level, label, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, tokenHash, orgId, level, label, createdAt);
  }

  /** Resolve a presented token (by its hash) to the org + level it grants, or null. */
  getBotTokenByHash(tokenHash: string): { id: string; orgId: string; level: string } | null {
    const row = this.db
      .prepare('SELECT id, org_id, level FROM bot_tokens WHERE token_hash = ?')
      .get(tokenHash) as { id: string; org_id: string; level: string } | undefined;
    return row ? { id: row.id, orgId: row.org_id, level: row.level } : null;
  }

  touchBotToken(id: string, at: number): void {
    this.db.prepare('UPDATE bot_tokens SET last_used_at = ? WHERE id = ?').run(at, id);
  }

  setBotTokenLevel(id: string, level: string): boolean {
    const info = this.db.prepare('UPDATE bot_tokens SET level = ? WHERE id = ?').run(level, id);
    return info.changes > 0;
  }

  /** All tokens, newest first — never the hash, only what an admin needs to see. */
  listBotTokens(): Array<{
    id: string;
    orgId: string;
    orgName: string | null;
    level: string;
    label: string;
    createdAt: number;
    lastUsedAt: number | null;
  }> {
    const rows = this.db
      .prepare(
        `SELECT t.id, t.org_id, o.name AS org_name, t.level, t.label, t.created_at, t.last_used_at
           FROM bot_tokens t LEFT JOIN organisations o ON o.id = t.org_id
          ORDER BY t.created_at DESC`,
      )
      .all() as Array<{
      id: string;
      org_id: string;
      org_name: string | null;
      level: string;
      label: string;
      created_at: number;
      last_used_at: number | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      orgId: r.org_id,
      orgName: r.org_name,
      level: r.level,
      label: r.label,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    }));
  }

  deleteBotToken(id: string): boolean {
    const info = this.db.prepare('DELETE FROM bot_tokens WHERE id = ?').run(id);
    return info.changes > 0;
  }

  // --- Push subscriptions (mobile app alerts) -------------------------------

  /** Saves or refreshes one phone's subscription. Re-enabling on the same phone moves it to the new user/org. */
  upsertPushSubscription(input: {
    endpoint: string;
    userId: string;
    orgId: string;
    p256dh: string;
    auth: string;
    userAgent: string | null;
    now: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO push_subscriptions (endpoint, user_id, org_id, p256dh, auth, user_agent, created_at)
         VALUES (:endpoint, :userId, :orgId, :p256dh, :auth, :userAgent, :now)
         ON CONFLICT(endpoint) DO UPDATE SET
           user_id = excluded.user_id, org_id = excluded.org_id, p256dh = excluded.p256dh,
           auth = excluded.auth, user_agent = excluded.user_agent, last_error = NULL`,
      )
      .run(input);
  }

  getPushSubscription(endpoint: string): PushSubscriptionRow | null {
    const row = this.db.prepare('SELECT * FROM push_subscriptions WHERE endpoint = ?').get(endpoint) as
      | RawPushSubscriptionRow
      | undefined;
    return row ? toPushSubscriptionRow(row) : null;
  }

  deletePushSubscription(endpoint: string): boolean {
    return this.db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint).changes > 0;
  }

  /**
   * Every subscription following this organisation whose owner can still see
   * it: an admin always can, anyone else only while still a member. Someone
   * removed from an organisation stops getting its alerts without their phone
   * having to do anything.
   */
  listPushSubscriptionsForOrg(orgId: string): PushSubscriptionRow[] {
    const rows = this.db
      .prepare(
        `SELECT s.* FROM push_subscriptions s
           JOIN users u ON u.id = s.user_id
          WHERE s.org_id = :org
            AND (u.role = 'admin' OR EXISTS (SELECT 1 FROM user_orgs uo WHERE uo.user_id = u.id AND uo.org_id = :org))`,
      )
      .all({ org: orgId }) as unknown as RawPushSubscriptionRow[];
    return rows.map(toPushSubscriptionRow);
  }

  markPushResult(endpoint: string, at: number, error: string | null): void {
    if (error === null) {
      this.db.prepare('UPDATE push_subscriptions SET last_success_at = ?, last_error = NULL WHERE endpoint = ?').run(at, endpoint);
    } else {
      this.db.prepare('UPDATE push_subscriptions SET last_error = ? WHERE endpoint = ?').run(error, endpoint);
    }
  }

  // --- Alert state (what has already been notified) ------------------------

  listAlertState(orgId: string): AlertStateRow[] {
    const rows = this.db
      .prepare('SELECT tag_id, kind, active, since, last_notified_at FROM alert_state WHERE org_id = ?')
      .all(orgId) as Array<{ tag_id: string; kind: string; active: number; since: number; last_notified_at: number | null }>;
    return rows.map((r) => ({
      tagId: r.tag_id,
      kind: r.kind,
      active: toBool(r.active),
      since: r.since,
      lastNotifiedAt: r.last_notified_at,
    }));
  }

  /** Marks an alert as having just started (or still running, if it already was — `since` is kept then). */
  setAlertActive(orgId: string, tagId: string, kind: string, now: number): void {
    this.db
      .prepare(
        `INSERT INTO alert_state (org_id, tag_id, kind, active, since) VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(org_id, tag_id, kind) DO UPDATE SET
           since = CASE WHEN alert_state.active = 1 THEN alert_state.since ELSE excluded.since END,
           active = 1`,
      )
      .run(orgId, tagId, kind, now);
  }

  setAlertCleared(orgId: string, tagId: string, kind: string): void {
    this.db.prepare('UPDATE alert_state SET active = 0 WHERE org_id = ? AND tag_id = ? AND kind = ?').run(orgId, tagId, kind);
  }

  markAlertNotified(orgId: string, tagId: string, kind: string, at: number): void {
    this.db
      .prepare('UPDATE alert_state SET last_notified_at = ? WHERE org_id = ? AND tag_id = ? AND kind = ?')
      .run(at, orgId, tagId, kind);
  }

  // --- Alert history (every episode, active and past) ----------------------

  /**
   * Records that an alert is active, having started at `startedAt`. A no-op
   * while the same episode is still open. When the alert's own start has moved
   * on (the tag recovered and went back into the same alert between two
   * checks), the open episode is closed at the new start and a fresh one opened.
   */
  recordAlertActive(
    orgId: string,
    tagId: string,
    kind: string,
    startedAt: number,
    position: { lat: number | null; lon: number | null; fixAt: number | null } = { lat: null, lon: null, fixAt: null },
  ): void {
    const open = this.db
      .prepare('SELECT id, started_at FROM alert_history WHERE org_id = ? AND tag_id = ? AND kind = ? AND ended_at IS NULL')
      .get(orgId, tagId, kind) as { id: number; started_at: number } | undefined;
    const hasFix = position.lat !== null && position.lon !== null;
    if (open && startedAt <= open.started_at) {
      // Same episode: keep its position current, so a fix that arrives while
      // the alert is still open is what the history row ends up with.
      if (hasFix) {
        this.db
          .prepare('UPDATE alert_history SET lat = ?, lon = ?, fix_at = ? WHERE id = ?')
          .run(position.lat, position.lon, position.fixAt, open.id);
      }
      return;
    }
    if (open) this.db.prepare('UPDATE alert_history SET ended_at = ? WHERE id = ?').run(startedAt, open.id);
    this.db
      .prepare('INSERT INTO alert_history (org_id, tag_id, kind, started_at, lat, lon, fix_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(orgId, tagId, kind, startedAt, hasFix ? position.lat : null, hasFix ? position.lon : null, hasFix ? position.fixAt : null);
  }

  /** Closes the open episode of an alert that has cleared. */
  recordAlertEnded(orgId: string, tagId: string, kind: string, endedAt: number): void {
    this.db
      .prepare('UPDATE alert_history SET ended_at = ? WHERE org_id = ? AND tag_id = ? AND kind = ? AND ended_at IS NULL')
      .run(endedAt, orgId, tagId, kind);
  }

  /**
   * Alert episodes for the organisation, newest first. `status` picks the open
   * ones, the closed ones (newest cleared first), or both; `before` pages back
   * by that same ordering column.
   */
  listAlertHistory(
    orgId: string,
    opts: { status?: 'active' | 'past' | 'all'; limit?: number; before?: number } = {},
  ): AlertHistoryEntry[] {
    const status = opts.status ?? 'all';
    const where = status === 'active' ? 'AND h.ended_at IS NULL' : status === 'past' ? 'AND h.ended_at IS NOT NULL' : '';
    const col = status === 'past' ? 'h.ended_at' : 'h.started_at';
    const rows = this.db
      .prepare(
        `SELECT h.id, h.tag_id, h.kind, h.started_at, h.ended_at, h.lat, h.lon, h.fix_at, t.label
           FROM alert_history h
           LEFT JOIN org_tags t ON t.org_id = h.org_id AND t.tag_id = h.tag_id
          WHERE h.org_id = ? ${where} AND ${col} < ?
          ORDER BY ${col} DESC, h.id DESC
          LIMIT ?`,
      )
      .all(orgId, opts.before ?? Number.MAX_SAFE_INTEGER, Math.max(1, Math.min(opts.limit ?? 100, 500))) as Array<{
      id: number;
      tag_id: string;
      kind: string;
      started_at: number;
      ended_at: number | null;
      lat: number | null;
      lon: number | null;
      fix_at: number | null;
      label: string | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      tagId: r.tag_id,
      label: r.label,
      kind: r.kind as AlertHistoryEntry['kind'],
      startedAt: r.started_at,
      endedAt: r.ended_at,
      lat: r.lat,
      lon: r.lon,
      fixAt: r.fix_at,
    }));
  }

  // --- Raw readings for the bot ---------------------------------------------

  /**
   * Every raw reading for the organisation's devices in the window — NOT
   * whitelist-filtered, deliberately: the dev bot's raw discovery tables must
   * show exactly what the readers reported, and the bot applies the whitelist
   * itself for its client-facing views. This is the workhorse the bot rebuilds
   * all of its "sessions" from; everything else it shows derives from these
   * rows plus `listRoundsWindow`.
   */
  listReadingsWindow(orgId: string, from: number, to: number): BotReadingRow[] {
    const rows = this.db
      .prepare(
        `SELECT r.bracket_at, r.device_imei, r.tag_id, r.battery_mv, r.rssi, r.hops, r.wave_count,
                r.movement_state, r.lat, r.lon, r.has_gps, r.fw_patch, r.gps_age_s, r.link_id, r.triggers, r.source
           FROM readings r
           JOIN devices d ON d.imei = r.device_imei
          WHERE d.org_id = ? AND r.bracket_at BETWEEN ? AND ?
          ORDER BY r.bracket_at ASC`,
      )
      .all(orgId, from, to) as unknown as BotReadingRow[];
    return rows;
  }

  /** Per-device round health in the window, for the org — supplies fw/duration/timeout. */
  listRoundsWindow(orgId: string, from: number, to: number): BotRoundRow[] {
    const rows = this.db
      .prepare(
        `SELECT ro.bracket_at, ro.device_imei, ro.tag_count, ro.duration_seconds,
                ro.unit_battery_mv, ro.reader_fw, ro.timed_out, ro.source, ro.received_at
           FROM rounds ro
           JOIN devices d ON d.imei = ro.device_imei
          WHERE d.org_id = ? AND ro.bracket_at BETWEEN ? AND ?
          ORDER BY ro.bracket_at ASC`,
      )
      .all(orgId, from, to) as unknown as BotRoundRow[];
    return rows;
  }

  // --- Housekeeping --------------------------------------------------------

  /** Drops expired sessions and ingest-run rows older than a fortnight. */
  prune(): void {
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    this.db.prepare('DELETE FROM ingest_runs WHERE started_at < ?').run(Date.now() - 14 * 86_400_000);
    // Refreshes the planner's statistics where they have drifted as tables
    // grew; cheap when nothing has changed, which is most hours.
    this.db.exec('PRAGMA optimize;');
  }
}
