import { toApiDate, type GeofenceRegion } from '@tagexplore/core';
import type { Config } from '../config.js';

/**
 * The Farmranger logs API returns a device's syslog as an array of entries,
 * each carrying a chunk of log text. Joining them back together is what the
 * parser expects, and it is also what makes the undated-anchor date resolution
 * work — a bare discovery anchor takes its date from the dated lines around it,
 * which may well sit in a different entry.
 */
interface LogEntry {
  logText?: string;
}

export function buildLogsUrl(config: Config, imei: string, from: Date, to: Date): string {
  return `${config.logsApiBase}${imei}/logs?From=${toApiDate(from)}&To=${toApiDate(to)}`;
}

export async function fetchUnitLogText(config: Config, imei: string, from: Date, to: Date): Promise<string> {
  const url = buildLogsUrl(config, imei, from, to);
  const res = await fetch(url);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Logs API returned HTTP ${res.status} for ${imei}: ${body.slice(0, 200)}`);
  }
  const entries = (await res.json()) as unknown;
  if (!Array.isArray(entries)) {
    throw new Error(`Unexpected logs API response for ${imei} — expected a JSON array.`);
  }
  return (entries as LogEntry[]).map((e) => e.logText ?? '').join('\n');
}

/**
 * A device's daily report schedule, which is what decides when we read its log.
 *
 * The settings API describes it as a bounded series rather than an open-ended
 * repeat: `dailyReportCountPerDay` reports a day, the first at
 * `dailyReportStartTime`, each `dailyReportInterval` after the last. The fleet
 * currently runs 19 hourly reports from 04:10, i.e. 04:10 through 22:10 — after
 * which the device is quiet until the next morning.
 */
export interface DeviceSchedule {
  /** Minutes past local midnight of the first report. */
  reportStartMinute: number;
  reportIntervalMinutes: number;
  reportCountPerDay: number;
}

/**
 * Settings are a paged collection, newest first — the request asks for a single
 * item so the current settings are `items[0]`.
 */
export function buildSettingsUrl(config: Config, imei: string): string {
  return (
    `${config.settingsApiBase}${imei}/settings` +
    '?PageNumber=1&PageSize=1&Sort=auditInfo.createdTimestamp&Order=desc'
  );
}

export async function fetchDeviceSchedule(config: Config, imei: string): Promise<DeviceSchedule | null> {
  if (!config.settingsApiBase || !config.settingsApiToken) return null;

  const res = await fetch(buildSettingsUrl(config, imei), {
    headers: { authorization: `Bearer ${config.settingsApiToken}` },
  });
  if (!res.ok) {
    throw new Error(`Settings API returned HTTP ${res.status} for ${imei}.`);
  }
  return readSchedule((await res.json()) as unknown);
}

/** The reader itself, unlike every tag it hears, never reports its own position
 *  in the discovery logs — this is read off its most recent event instead. */
export interface DevicePosition {
  lat: number;
  lon: number;
  /** Epoch ms the reader itself reported this fix at. */
  reportedAt: number;
}

/**
 * Same host and version as the settings API (and the same bearer token), just
 * a different collection — the newest event on file, which is what carries
 * this reader's own GPS fix.
 */
export function buildEventsUrl(config: Config, imei: string): string {
  return `${config.settingsApiBase}${imei}/events?Deleted=false&PageNumber=1&PageSize=1&Sort=timestamp&Order=desc`;
}

/** Pulls `items[0]` out of the same `{ items: [...] }` paging envelope the settings API uses. */
function readLatestEvent(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object') return null;
  const items = (payload as { items?: unknown }).items;
  const event = Array.isArray(items) ? (items[0] as Record<string, unknown> | undefined) : undefined;
  return event ?? null;
}

function extractPosition(event: Record<string, unknown>): DevicePosition | null {
  const lat = Number(event['gpsLatitude']);
  const lon = Number(event['gpsLongitude']);
  const timestamp = typeof event['timestamp'] === 'string' ? Date.parse(event['timestamp']) : NaN;
  // (0, 0) is the same "no fix yet" sentinel the discovery logs use.
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) return null;
  return { lat, lon, reportedAt: Number.isFinite(timestamp) ? timestamp : Date.now() };
}

/**
 * The event also carries every geofence the reader currently knows about —
 * "regions" in the platform's own terms. A region missing a usable id, name
 * or at least a triangle of points isn't a boundary we can draw, so it's
 * dropped rather than stored malformed.
 */
function extractGeofences(event: Record<string, unknown>): GeofenceRegion[] | null {
  const regions = event['regions'];
  // No regions field at all says nothing about the reader's geofences, unlike
  // an empty list, which says it has none.
  if (!Array.isArray(regions)) return null;

  const out: GeofenceRegion[] = [];
  for (const raw of regions) {
    if (!raw || typeof raw !== 'object') continue;
    const region = raw as Record<string, unknown>;
    if (region['deleted'] === true) continue;

    const id = region['id'];
    const name = region['name'];
    if ((typeof id !== 'number' && typeof id !== 'string') || typeof name !== 'string') continue;

    const coordsRaw = region['coordinates'];
    if (!Array.isArray(coordsRaw)) continue;
    const coordinates: Array<[number, number]> = [];
    for (const point of coordsRaw) {
      if (!point || typeof point !== 'object') continue;
      const lat = Number((point as Record<string, unknown>)['latitude']);
      const lon = Number((point as Record<string, unknown>)['longitude']);
      if (Number.isFinite(lat) && Number.isFinite(lon)) coordinates.push([lat, lon]);
    }
    if (coordinates.length < 3) continue;

    out.push({
      regionId: String(id),
      name,
      color: typeof region['colour'] === 'string' ? region['colour'] : null,
      coordinates,
    });
  }
  return out;
}

export interface DeviceEventData {
  position: DevicePosition | null;
  /** Every region the reader reports, or null when the event carries no region list. */
  geofences: GeofenceRegion[] | null;
}

/** One fetch, two things read off it — the reader's own GPS fix and every
 *  geofence it currently reports, neither of which appear in the discovery logs. */
export async function fetchDeviceEventData(config: Config, imei: string): Promise<DeviceEventData> {
  if (!config.settingsApiBase || !config.settingsApiToken) return { position: null, geofences: null };

  const res = await fetch(buildEventsUrl(config, imei), {
    headers: { authorization: `Bearer ${config.settingsApiToken}` },
  });
  if (!res.ok) {
    throw new Error(`Events API returned HTTP ${res.status} for ${imei}.`);
  }
  const event = readLatestEvent((await res.json()) as unknown);
  if (!event) return { position: null, geofences: null };

  return { position: extractPosition(event), geofences: extractGeofences(event) };
}

/** `HH:MM:SS` (or `HH:MM`) to whole minutes. Null for anything else. */
function parseClock(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  // Seconds are ignored rather than rounded: the schedule is minute-grained and
  // a report at :10:00 is the only form the API has ever returned.
  return hours * 60 + minutes;
}

/**
 * Pulls the schedule out of a settings response.
 *
 * Returns null — leaving the device on its stored schedule — rather than
 * guessing when any of the three fields is missing or unusable, so a response
 * shape change shows up as "schedule unchanged" instead of a device that
 * silently stops being polled.
 */
export function readSchedule(payload: unknown): DeviceSchedule | null {
  if (!payload || typeof payload !== 'object') return null;
  const items = (payload as { items?: unknown }).items;
  const settings = Array.isArray(items) ? (items[0] as Record<string, unknown> | undefined) : undefined;
  if (!settings) return null;

  const reportStartMinute = parseClock(settings['dailyReportStartTime']);
  const reportIntervalMinutes = parseClock(settings['dailyReportInterval']);
  const count = Number(settings['dailyReportCountPerDay']);

  if (reportStartMinute === null) return null;
  // A zero interval would make the series infinite at one instant, and a count
  // below one would mean the device never reports at all — neither is a
  // schedule we can poll on.
  if (reportIntervalMinutes === null || reportIntervalMinutes < 1) return null;
  if (!Number.isFinite(count) || count < 1) return null;

  return { reportStartMinute, reportIntervalMinutes, reportCountPerDay: Math.round(count) };
}

/**
 * Where a pushed tag-discovery campaign is relayed on to — the Farmranger
 * services API, keyed by the unit's IMEI the same way the unit's own posts are.
 */
export function buildTagsTelemetryUrl(config: Config, imei: string): string {
  return `${config.tagsTelemetryApiBase}${imei}/tags-telemetry`;
}

/**
 * Relays a campaign's body to the Farmranger API untouched — the same bytes and
 * the same `Content-Type` the unit itself sends, and, like the unit, no auth
 * header. Bounded by a timeout so a hung upstream can never pile up requests.
 */
export async function forwardTagsTelemetry(config: Config, imei: string, body: Uint8Array): Promise<void> {
  const res = await fetch(buildTagsTelemetryUrl(config, imei), {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body,
    signal: AbortSignal.timeout(config.tagsTelemetryTimeoutMs),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Tags-telemetry API returned HTTP ${res.status} for ${imei}: ${text.slice(0, 200)}`);
  }
}
