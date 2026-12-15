/**
 * The wire contract between the API and the web app. Both import these from
 * core, so a field that changes shape breaks the type check on both sides at
 * once instead of at runtime in a browser.
 */

/**
 * Access levels.
 *
 * `client` and `dev` both see only their own organisation's whitelisted tags —
 * identical access today, kept as separate labels because they're expected to
 * diverge once the feature set that would separate them exists. `admin` has
 * that same org-scoped access, plus the admin panel: organisations, users,
 * devices, whitelists and pending access requests.
 */
export type UserRole = 'client' | 'dev' | 'admin';

export interface AuthUser {
  id: string;
  username: string;
  role: UserRole;
  /**
   * Every organisation this account is assigned to — a user can belong to
   * several. Empty for a non-admin not yet placed in any. An admin's own
   * membership here is irrelevant: admins see every organisation regardless
   * of what's listed, this is just their own explicit memberships if any.
   */
  orgs: Array<{ id: string; name: string }>;
}

/**
 * How an organisation's tags are discovered. The two are different products,
 * not settings of one: `advanced` is the mesh campaign a reader's primary runs
 * (hops, waves, links back to the reader), `basic` reports each tag's own
 * battery and fix with no mesh detail — over a reader's basic-mode campaign or
 * straight from the tag over LoRaWAN. An organisation runs one of them.
 */
export type DiscoveryMode = 'advanced' | 'basic';

export interface OrganisationRow {
  id: string;
  name: string;
  createdAt: number;
  userCount: number;
  deviceCount: number;
  tagCount: number;
  /**
   * The one discovery mode this organisation accepts. Data in the other mode
   * is refused and listed in `ModeMismatchRow`s. Null: not decided yet, so
   * both are accepted.
   */
  discoveryMode: DiscoveryMode | null;
}

/**
 * Something allocated to an organisation that reported in the mode the
 * organisation does not run, and was refused for it. One row per reader,
 * sender and mode, counted up on every refusal.
 */
export interface ModeMismatchRow {
  orgId: string;
  /** The reader (or `ttn:<application>` virtual reader) it arrived through. */
  deviceImei: string;
  deviceLabel: string | null;
  /**
   * What actually sent it, within that reader: the campaign's primary tag for
   * a pushed campaign, the tag itself for a LoRaWAN uplink, empty for a
   * scraped log block (which is the reader's own).
   */
  sender: string;
  /** Extra identification: the TTN end-device id and DevEUI, say. */
  detail: string | null;
  /** The mode it reported in — never the organisation's own. */
  mode: DiscoveryMode;
  source: DiscoverySource;
  firstSeenAt: number;
  lastSeenAt: number;
  /** Campaigns, log blocks or uplinks refused. */
  rejectedCount: number;
  /** Tag readings those carried, all refused with them. */
  readingCount: number;
}

/**
 * A LoRaWAN gateway on an organisation's map: one that heard its tags, one an
 * admin placed by hand, or both — a hand-placed gateway with a TTN gateway id
 * supplies the location for that gateway when it keeps its own private.
 */
export interface LoRaWanGateway {
  /** The TTN gateway id. Null for a hand-placed gateway not tied to one. */
  gatewayId: string | null;
  /** The hand-placed entry behind it, if any. */
  manualId: string | null;
  /** The name it was given when placed by hand. */
  name: string | null;
  eui: string | null;
  /** Null when the gateway does not publish its location and nobody placed it. */
  lat: number | null;
  lon: number | null;
  altitude: number | null;
  /** Null for a hand-placed gateway that has not heard anything in the window. */
  lastSeenAt: number | null;
  /** Uplinks from this organisation's tags it heard, in the window asked for. */
  uplinkCount: number;
  /** Distinct tags among those. */
  tagCount: number;
  bestRssi: number | null;
}

/**
 * A public LoRaWAN gateway from Packet Broker's Mapper API: anyone's gateway
 * whose owner publishes its location, whether or not it has heard our tags.
 */
export interface PublicGateway {
  /** The gateway id within its network, e.g. `eui-b827ebfffe000000`. */
  id: string;
  eui: string | null;
  netId: string | null;
  /** `ttn` for The Things Network community; a company tenant otherwise. */
  tenantId: string | null;
  lat: number;
  lon: number;
  altitude: number | null;
  online: boolean;
  antennaPlacement: 'INDOOR' | 'OUTDOOR' | null;
  updatedAt: number | null;
}

/** A gateway an admin placed on an organisation's map by hand. */
export interface ManualGatewayRow {
  id: string;
  orgId: string;
  orgName: string | null;
  name: string;
  /** The TTN gateway id it stands for, when known. */
  gatewayId: string | null;
  lat: number;
  lon: number;
  createdAt: number;
}

/** One gateway's reception of one uplink. */
export interface GatewayReception {
  gatewayId: string;
  /** The hand-placed name, when an admin gave it one. */
  name: string | null;
  lat: number | null;
  lon: number | null;
  rssi: number | null;
  snr: number | null;
  receivedAt: number;
}

/**
 * A gateway that heard a tag's newest LoRaWAN uplink — what link view draws
 * from the tag to the gateway in a LoRaWAN organisation, where there is no
 * reader or mesh relay to draw from.
 */
export interface TagGatewayLink extends GatewayReception {
  tagId: string;
}

/**
 * One stored LoRaWAN uplink, uncollapsed: a LoRaWAN tag reports on its own
 * schedule rather than in a shared discovery round, so its count history lists
 * each message as it came in instead of grouping them.
 */
export interface LoRaWanUplinkRow {
  /** Unique per uplink: dev EUI, frame counter and slot. */
  key: string;
  receivedAt: number;
  /** The slot the reading was stored under — what the map browses to for this uplink. */
  bracketAt: number;
  tagId: string;
  label: string | null;
  rssi: number | null;
  gatewayCount: number;
}

/**
 * How a reader's readings arrive, as an admin sets it. `'auto'` decides from
 * whether the unit has actually pushed recently, which is what lets a fleet
 * migrate to push ingest without anyone visiting each device — and what makes
 * a unit whose modem goes quiet fall back to log scraping on its own.
 */
export type IngestMode = 'auto' | 'push' | 'scrape';

/**
 * Where the position on a `DeviceRow` came from, for the discovery it is being
 * shown with.
 *
 * - `own` — the reader's own fix, reported inside the applicability window
 * - `linked-tag` — no applicable own fix, so this is the position of the
 *   ordinary tag carried by the same animal, in that same discovery round
 * - `stale` — nothing applicable; this is the last position on record and must
 *   be rendered as not-applicable, never as current
 * - `none` — no position at all
 */
export type DevicePositionSource = 'own' | 'linked-tag' | 'stale' | 'none';

/** Where a learned identity's value came from. `'manual'` is a latch inference never writes through. */
export type IdentitySource = 'manual' | 'auto';

export interface DeviceRow {
  /** The device IMEI — its identity everywhere, including in the logs API. */
  imei: string;
  orgId: string;
  orgName: string | null;
  label: string;
  active: boolean;
  /**
   * The device's own daily report schedule, as the settings API describes it:
   * a bounded series of `reportCountPerDay` reports, the first at
   * `reportStartMinute` minutes past local midnight and each one
   * `reportIntervalMinutes` after the last. The defaults describe the fleet's
   * current setting — 19 reports from 04:10, hourly, so 04:10 through 22:10.
   */
  reportStartMinute: number;
  reportIntervalMinutes: number;
  reportCountPerDay: number;
  /** How long after a report to wait before reading the log it produced. */
  pollOffsetMinutes: number;
  lastIngestAt: number | null;
  lastIngestStatus: string | null;
  /**
   * What an admin set. `effectiveIngestMode` is what it currently resolves
   * to — the two differ only while this is `'auto'`.
   */
  ingestMode: IngestMode;
  /** Newest pushed campaign's arrival time, or null if this reader has never pushed. */
  lastPushAt: number | null;
  /**
   * What `ingestMode` resolves to right now. Computed per request rather than
   * stored, because it depends on the clock and on the configured grace period.
   */
  effectiveIngestMode: 'push' | 'scrape';
  /** The mesh radio id this reader identifies itself as inside a tag's `RssiSrc` column. */
  radioId: string | null;
  radioIdSource: IdentitySource | null;
  /** The ordinary tag carried by the same animal as this reader. */
  carriedTagId: string | null;
  carriedTagSource: IdentitySource | null;
  /** Last time the identity inference ran for this reader — its own rate limit, across restarts. */
  identityCheckedAt: number | null;
  /**
   * The reader's own position, read off the events API rather than the
   * discovery logs (which never carry it) — or, when `positionSource` says so,
   * the carried tag's position standing in for it. Null until there has been
   * one of either.
   */
  lat: number | null;
  lon: number | null;
  gpsUpdatedAt: number | null;
  /**
   * Whether the position above actually applies to the discovery being shown.
   * A row that has not been through `resolveDevicePosition` reports `'stale'`
   * (or `'none'`), so an un-validated position renders greyed rather than
   * confidently wrong.
   */
  positionSource: DevicePositionSource;
  /** When the shown position was reported. Mirrors `gpsUpdatedAt`, kept separate so the two can diverge later. */
  positionAt: number | null;
  /** The carried tag the position came from, when `positionSource` is `'linked-tag'`. */
  positionTagId: string | null;
  /** The discovery time the position was judged against — what "±10 minutes of what?" resolved to. */
  discoveryAt: number | null;
  /** This reader's own firmware version, off its most recent round — null until it has reported one. */
  readerFw: string | null;
  createdAt: number;
}

/**
 * One accumulated guess at a reader's identity, with the evidence behind it —
 * what the admin panel shows when it is asked why a value was chosen, or why
 * none was.
 */
export interface DeviceIdentityCandidate {
  kind: 'radio' | 'carried';
  value: string;
  /** True only for a CBOR-reported `primaryDeviceId`, which is not a guess at all. */
  exact: boolean;
  rounds: number;
  score: number;
  /** The numbers behind the score. */
  evidence: Record<string, number> | null;
  firstSeenAt: number;
  lastSeenAt: number;
  /**
   * Why this candidate was not chosen — `'also-heard'`, `'too-few-rounds'`,
   * `'share-below-threshold'`, `'score-below-threshold'`, `'no-margin'`,
   * `'heard-better-elsewhere'`, `'is-a-radio-id'`, `'outranked-by-report'`,
   * `'implausible-rssi'` — or null when it was.
   */
  rejectedFor: string | null;
}

export interface OrgTagRow {
  orgId: string;
  tagId: string;
  label: string | null;
  /**
   * Switched off for the whole organisation — dropped from the map, from the
   * unique-tag count's denominator and from the alerts panel, for everyone who
   * looks at this org. Usually says "this one is known to be inactive", which
   * is a fact about the tag rather than a preference of whoever noticed.
   */
  hidden: boolean;
  createdAt: number;
  /** Last time this tag appeared in any of the org's devices' logs, if ever. */
  lastSeenAt: number | null;
}

/** A tag ID seen in the logs that is not on any organisation's whitelist. */
export interface UnclaimedTagRow {
  tagId: string;
  deviceImei: string;
  orgId: string;
  orgName: string | null;
  lastSeenAt: number;
  readingCount: number;
}

export type OrgAccessRequestStatus = 'pending' | 'approved' | 'rejected';

/** A user's ask to be placed in an organisation, and an admin's answer to it. */
export interface OrgAccessRequestRow {
  id: number;
  userId: string;
  username: string;
  orgId: string;
  orgName: string | null;
  status: OrgAccessRequestStatus;
  createdAt: number;
}

/** One point of a stored GPS fix, for the density heatmap. */
export interface GpsPoint {
  lat: number;
  lon: number;
}

/** One tag's GPS fix at a point in time, for the movement-map replay. */
export interface TagPosition {
  tagId: string;
  lat: number;
  lon: number;
  t: number;
}

/**
 * A geofence boundary, read off a reader's own events feed (the discovery
 * logs never carry these) and cached per-organisation. `regionId` is the
 * Farmranger platform's own id for the region, not one of ours.
 */
export interface GeofenceRegion {
  regionId: string;
  name: string;
  /** Hex colour as the platform reports it, or null if it didn't send one. */
  color: string | null;
  /** `[lat, lon]` per vertex, in order — a closed polygon is implied. */
  coordinates: Array<[number, number]>;
}

/**
 * How a round's data reached us.
 *
 * `cbor` is the unit POSTing the campaign to us directly, `log` is us pulling
 * its syslog afterwards and scraping the same campaign back out of the text.
 * The two carry different quality of the same facts — an exact arrival clock
 * and a firmware-measured duration against a 15-minute bracket and an
 * inferred one — so which path a round came by is worth showing, not just
 * worth recording.
 *
 * `ttn` is a LoRaWAN uplink delivered by The Things Stack's webhook: each
 * collar tag reports itself, and the round is the 15-minute UTC slot the
 * uplinks fall in rather than one reader's campaign. Like `cbor` it is pushed
 * and carries an exact arrival time.
 */
export type DiscoverySource = 'log' | 'cbor' | 'ttn';

/**
 * A The Things Stack application mapped to an organisation. Every uplink from
 * that application is stored against `deviceImei`, a virtual reader created
 * with the mapping (`ttn:<applicationId>`), so the readings, rounds, whitelist
 * and unclaimed-tag queue all work exactly as they do for a real reader.
 */
export interface TtnApplicationRow {
  applicationId: string;
  orgId: string;
  orgName: string | null;
  deviceImei: string;
  label: string;
  createdAt: number;
  /** Server arrival time of the newest stored uplink, or null before the first one. */
  lastUplinkAt: number | null;
  uplinkCount: number;
}

/** One discovery round's unique-tag count — one row per bracket the org's devices reported at. */
export interface DiscoveryCountPoint {
  bracketAt: number;
  count: number;
  /**
   * How long the discovery campaign took.
   *
   * On a `cbor` round this is the firmware's own on-air measurement, reported
   * in the POST body. On a `log` round it is the older inference: how long
   * after `bracketAt` the round's slowest device finished, the round being
   * assumed to start exactly on the bracket. Null when no round timing is on
   * record for the bracket at all.
   */
  durationSeconds: number | null;
  /**
   * Exactly when the campaign's data reached the server, for a round that was
   * pushed to us. Null on a scraped round, which has no arrival time of its
   * own — all it has is the bracket its blocks were bucketed into.
   */
  receivedAt: number | null;
  /** `cbor` when any of the bracket's rounds was pushed — a push takes precedence. */
  source: DiscoverySource;
}

/** One reader's side of one discovery round, as stored. */
export interface DiscoveryRoundDetail {
  deviceImei: string;
  deviceLabel: string | null;
  tagCount: number;
  durationSeconds: number | null;
  unitBatteryMv: number | null;
  readerFw: string | null;
  timedOut: boolean;
  source: DiscoverySource;
  receivedAt: number | null;
  /** The pushed campaign's own receipt, when this reader's round came by CBOR. */
  post: DiscoveryPostDetail | null;
}

/** The CBOR body's own envelope, off the push receipt — not any one reading. */
export interface DiscoveryPostDetail {
  /** The reporting primary tag's LoRa id, as the firmware sent it (decimal). */
  primaryDeviceId: number;
  /** Unix seconds off the unit's own RTC when it accepted the campaign. */
  sessionUtc: number;
  /** 0 = advanced, 1 = basic. */
  mode: number;
  /** Packed `major*10000 + minor*100 + patch`; 0 when the primary predates the field. */
  primaryVersion: number;
  recordCount: number;
  byteCount: number;
}

/** One stored `readings` row of a discovery round, unaggregated. */
export interface DiscoveryReadingDetail {
  /** Null when another organisation's reader heard this tag: a reader stays with its own organisation. */
  deviceImei: string | null;
  tagId: string;
  batteryMv: number | null;
  rssi: number | null;
  hops: number | null;
  waveCount: number | null;
  movementState: number | null;
  lat: number | null;
  lon: number | null;
  hasGps: boolean;
  fwVersionPatch: number | null;
  gpsAgeSeconds: number | null;
  linkId: string | null;
  /** The tag's trigger value; null on firmware or modes that do not report it. */
  triggers: number | null;
  source: DiscoverySource;
}

/**
 * Everything stored about one discovery round, per reader and per reading —
 * the raw material behind a single count-history row. Restricted to `dev` and
 * `admin` accounts: it is a diagnostic view of how the data arrived, not
 * something a client has any use for.
 */
export interface DiscoveryDetail {
  bracketAt: number;
  rounds: DiscoveryRoundDetail[];
  readings: DiscoveryReadingDetail[];
}

/** Latest known state of one tag — one row in the sidebar, one pin on the map. */
export interface TagSnapshot {
  tagId: string;
  label: string | null;
  /** Most recent reading of any kind, GPS or not. */
  lastSeenAt: number;
  batteryMv: number | null;
  rssi: number | null;
  hops: number | null;
  waveCount: number | null;
  movementState: number | null;
  fwVersionPatch: number | null;
  /** The id of the tag this reading relayed through to reach the reader — the
   *  mesh's real next hop. Only on newer firmware; null when there was none. */
  linkId: string | null;
  /** The tag's trigger value at its latest reading; null when that reading carried none. */
  triggers: number | null;
  /**
   * The reader whose log carried the most recent reading. Null when that
   * reader belongs to another organisation: the whitelist alone decides whose
   * tag it is, so any reader can carry it in, but a reader is never shown
   * outside its own organisation.
   */
  sourceDeviceImei: string | null;
  /** Most recent GPS-carrying reading. Null when the tag has never reported a fix. */
  lat: number | null;
  lon: number | null;
  /** When that fix was reported. Null when there has never been one. */
  fixAt: number | null;
  /** Seconds between the fix being taken and reported, when the firmware says. */
  gpsAgeSeconds: number | null;
  /** Distinct discovery rounds this tag appeared in, over the requested window. */
  readingCount: number;
  /**
   * When the tag's current still streak began: the first reading reporting
   * still after its last reading that didn't. Null unless the latest reading
   * is still. A streak that began before the requested window starts at the
   * window's first reading.
   */
  stillSince: number | null;
}

/**
 * One device's raw reading of one tag in the org's single most recent
 * discovery bracket — unlike `TagSnapshot`, which collapses a tag down to one
 * row org-wide, this keeps every reader that heard the tag that round, so a
 * tag overlapping two readers' range gets a link line drawn from each.
 */
export interface LinkReading {
  tagId: string;
  /** Null when the reader belongs to another organisation (see `TagSnapshot`). */
  sourceDeviceImei: string | null;
  linkId: string | null;
  waveCount: number | null;
}

export interface BatteryPoint {
  t: number;
  mv: number;
}

export interface BatterySeries {
  tagId: string;
  label: string | null;
  points: BatteryPoint[];
}

export interface IngestRunRow {
  id: number;
  deviceImei: string;
  startedAt: number;
  finishedAt: number | null;
  /** `ok`, `error`, or `running`. */
  status: string;
  blocksParsed: number;
  readingsWritten: number;
  error: string | null;
}

/**
 * A user's own map toggles — saved against their account so they carry over to
 * the next login rather than resetting every session.
 *
 * Which *tags* are switched off is deliberately not here any more: that turned
 * out to be a statement about the tag ("this one is dead, stop counting it")
 * rather than about the viewer, so it lives on `OrgTagRow.hidden` and is
 * shared by everyone looking at that organisation. Which *devices* are
 * switched off is still per-user — that one really is "what I want to look at
 * right now".
 */
export interface UserPreferences {
  colorMode: 'age' | 'latestGps' | 'discovery';
  /** The organisation this user was last looking at — null if they've never picked one. */
  lastOrgId: string | null;
  /** Whether geofence boundaries are drawn on the map — off by default, unlike
   *  the heatmap and link-view toggles, this one is remembered. */
  geofencesView: boolean;
  /** Devices switched off in the main list — every reading that came in
   *  through one of these is excluded everywhere: the map, the tag list,
   *  the count fraction, and the count history. */
  hiddenDeviceImeis: string[];
}
