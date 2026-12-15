/**
 * LoRaWAN ingest: The Things Stack (TTN v3) delivers each frtag3 collar tag's
 * own uplink to us as a webhook, and it is stored as a basic-mode tag reading
 * — the same row a fr9 reader's basic-mode campaign would have written for
 * that tag — so the map, battery history and whitelists work unchanged.
 *
 * In LoRaWAN mode a tag no longer waits to be collected over the mesh by a
 * primary on a reader; it reports itself every 15 minutes, aligned to UTC
 * 15-minute boundaries, in the ~100 s before each boundary (GPS fix from
 * B-120 s, uplink start no later than B-20 s — see the firmware's
 * `fr_app/Worker/LoRaWan/LoRaWan.h`). So there is no campaign and no reader:
 * the uplinks of one slot are grouped into one round, keyed by the slot's
 * boundary, against the virtual reader of the TTN application they came from
 * (see `ttn_applications` in the store).
 *
 * The payload is decoded here, not by a TTN payload formatter: the console
 * formatter in `docs/ttn-uplink-formatter.js` is for looking at traffic only,
 * and nothing here depends on `decoded_payload` being present or right.
 *
 * FPort 2 carries an LSM100A GNSS tracker's report instead — another tag
 * entirely, stored the same way; see `lsm100a.ts`.
 *
 * Payload, FPort 1, big endian, 8 or 20 bytes:
 *
 *   [0..3]   deviceId   uint32  the tag's mesh/LoRa id
 *   [4..5]   batMv      uint16
 *   [6]      flags      bit0 STILL (1 = still), bit1 GPS_VALID
 *   [7]      fwPatch    uint8
 *   [8..11]  lat        int32 microdegrees  } only with GPS_VALID,
 *   [12..15] lon        int32 microdegrees  } which is exactly when
 *   [16..19] gpsAgeS    uint32              } the payload is 20 bytes
 */

import { formatTagId, type TagReading } from '@tagexplore/core';
import type { ReadingInput, Store, TtnGatewayInput } from '../db/index.js';
import type { LiveBus } from '../events/bus.js';
import { publishReadings } from '../events/readings.js';
import { admitDiscovery } from './discoveryMode.js';
import { decodeLsm100aReport, LSM100A_FPORT, lsm100aToTagReading } from './lsm100a.js';

export const TTN_REPORT_FPORT = 1;
const LEN_BASE = 8;
const LEN_GPS = 20;
const FLAG_STILL = 0x01;
const FLAG_GPS_VALID = 0x02;

/** The firmware's uplink period, which is also the slot a round covers. */
export const TTN_SLOT_MS = 15 * 60_000;

/** Every application's virtual reader is `ttn:<application_id>` — see `ttn_applications`. */
export const TTN_DEVICE_PREFIX = 'ttn:';

export function ttnDeviceImei(applicationId: string): string {
  return `${TTN_DEVICE_PREFIX}${applicationId}`;
}

/** True for a TTN application's virtual reader, which has no modem, syslog or events feed behind it. */
export function isTtnDevice(imei: string): boolean {
  return imei.startsWith(TTN_DEVICE_PREFIX);
}

/**
 * TTS's own rule for an application id: 3-36 lowercase alphanumerics and
 * single dashes, not starting or ending with a dash.
 */
export const TTN_APPLICATION_ID_PATTERN = /^[a-z0-9](?:[-]?[a-z0-9]){2,35}$/;

export interface LoRaWanReport {
  deviceId: number;
  batMv: number;
  still: boolean;
  gpsValid: boolean;
  fwPatch: number;
  /** Microdegrees, null without a valid fix. */
  latUDeg: number | null;
  lonUDeg: number | null;
  gpsAgeS: number | null;
}

export type ReportDecodeResult = { ok: true; report: LoRaWanReport } | { ok: false; error: string };

/** Decodes the 8- or 20-byte FPort 1 report. Any other shape is malformed. */
export function decodeLoRaWanReport(bytes: Uint8Array): ReportDecodeResult {
  if (bytes.length !== LEN_BASE && bytes.length !== LEN_GPS) {
    return { ok: false, error: `Payload is ${bytes.length} bytes; a report is ${LEN_BASE} or ${LEN_GPS}.` };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = view.getUint8(6);
  const gpsValid = (flags & FLAG_GPS_VALID) !== 0;
  // The firmware appends the fix exactly when the flag is set, so a length
  // that disagrees with the flag is a corrupt or foreign payload, not a
  // report with a missing fix.
  if (gpsValid !== (bytes.length === LEN_GPS)) {
    return {
      ok: false,
      error: `GPS_VALID is ${gpsValid ? 'set' : 'clear'} but the payload is ${bytes.length} bytes.`,
    };
  }

  return {
    ok: true,
    report: {
      deviceId: view.getUint32(0, false),
      batMv: view.getUint16(4, false),
      still: (flags & FLAG_STILL) !== 0,
      gpsValid,
      fwPatch: view.getUint8(7),
      latUDeg: gpsValid ? view.getInt32(8, false) : null,
      lonUDeg: gpsValid ? view.getInt32(12, false) : null,
      gpsAgeS: gpsValid ? view.getUint32(16, false) : null,
    },
  };
}

/**
 * The tag id a report is stored under: the full 32-bit frtag3 id, 8 hex digits
 * zero-padded — the same string the CBOR push and the log scrape store for that
 * tag. Its low half equals some frtag2 tag's 16-bit id by construction, but it
 * is deliberately not mapped onto it (see `domain/tagId.ts` in core).
 */
export function tagIdForDeviceId(deviceId: number): string | null {
  return formatTagId(deviceId);
}

/** Maps a decoded report to the reading shape `basicRecord()` produces for a mesh campaign. */
export function reportToTagReading(report: LoRaWanReport, rssi: number): TagReading | null {
  const id = tagIdForDeviceId(report.deviceId);
  if (id === null) return null;
  return {
    id,
    hops: null,
    waveCount: null,
    rssi,
    battery: report.batMv,
    // 0 = moving, 1 = still: the tag's own raw convention, as in basic mode.
    movementState: report.still ? 1 : 0,
    lat: report.gpsValid && report.latUDeg !== null ? report.latUDeg / 1e6 : null,
    lon: report.gpsValid && report.lonUDeg !== null ? report.lonUDeg / 1e6 : null,
    hasGps: report.gpsValid,
    fwVersionPatch: report.fwPatch,
    gpsAgeSeconds: report.gpsValid ? report.gpsAgeS : null,
    linkId: null,
    triggers: null,
  };
}

/** The slot an uplink belongs to: the next 15-minute UTC boundary at or after it. */
export function slotFor(receivedAtMs: number): number {
  return Math.ceil(receivedAtMs / TTN_SLOT_MS) * TTN_SLOT_MS;
}

// --- Webhook body ------------------------------------------------------------

export interface TtnUplink {
  applicationId: string;
  deviceId: string;
  devEui: string;
  fPort: number;
  fCnt: number;
  payload: Uint8Array;
  receivedAt: number;
  /** Strongest `rx_metadata[].rssi`, or null when no gateway reported one. */
  bestRssi: number | null;
  gatewayCount: number;
  /** Each gateway that heard it, with its location when it publishes one. */
  gateways: TtnGatewayInput[];
}

export type WebhookParseResult =
  | { kind: 'uplink'; uplink: TtnUplink }
  /** A valid message we do not store: a join accept, another FPort, … */
  | { kind: 'ignored'; reason: string; applicationId: string | null; deviceId: string | null }
  | { kind: 'malformed'; error: string; applicationId: string | null; deviceId: string | null };

function obj(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function int(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

/**
 * TTS timestamps carry nanoseconds (`2026-11-25T09:58:41.123456789Z`); only
 * milliseconds survive into a JS date, and the fraction is trimmed first so
 * the parse doesn't depend on how a runtime treats the extra digits.
 */
export function parseTtsTime(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isFinite(ms) ? ms : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * One `rx_metadata` entry as the gateway that heard the uplink. A frame that
 * came in over Packet Broker names `packetbroker` as its gateway, so the
 * forwarding network's own gateway id is used instead when it is given.
 * (0, 0) is a gateway with no location set, not one in the Gulf of Guinea.
 */
export function parseRxGateway(entry: unknown): TtnGatewayInput | null {
  const meta = obj(entry);
  if (!meta) return null;
  const ids = obj(meta['gateway_ids']);
  let gatewayId = str(ids?.['gateway_id']);
  let eui = str(ids?.['eui']);
  const pb = obj(meta['packet_broker']);
  if (gatewayId === 'packetbroker' && pb) {
    const fwd = str(pb['forwarder_gateway_id']) ?? str(pb['forwarder_gateway_eui']);
    if (fwd) gatewayId = `packetbroker:${str(pb['forwarder_net_id']) ?? '?'}:${fwd}`;
    eui = str(pb['forwarder_gateway_eui']) ?? eui;
  }
  if (!gatewayId) return null;

  const loc = obj(meta['location']);
  let lat = num(loc?.['latitude']);
  let lon = num(loc?.['longitude']);
  if (lat === null || lon === null || (lat === 0 && lon === 0) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    lat = null;
    lon = null;
  }
  return {
    gatewayId,
    eui: eui ? eui.toUpperCase() : null,
    lat,
    lon,
    altitude: lat !== null ? num(loc?.['altitude']) : null,
    // `rssi` is the channel RSSI; older TTS versions only sent `channel_rssi`.
    rssi: num(meta['rssi']) ?? num(meta['channel_rssi']),
    snr: num(meta['snr']),
  };
}

function decodeBase64(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) return null;
  return new Uint8Array(Buffer.from(value, 'base64'));
}

/**
 * Pulls the parts of a TTS v3 webhook body this ingest needs. `fallbackNowMs`
 * stands in for a body with no usable timestamp at all, which TTS never sends.
 */
export function parseTtnWebhook(body: unknown, fallbackNowMs: number): WebhookParseResult {
  const root = obj(body);
  if (!root) return { kind: 'malformed', error: 'Body is not a JSON object.', applicationId: null, deviceId: null };

  const ids = obj(root['end_device_ids']);
  const applicationId = str(obj(ids?.['application_ids'])?.['application_id']);
  const deviceId = str(ids?.['device_id']);
  const who = { applicationId, deviceId };

  const uplink = obj(root['uplink_message']);
  if (!uplink) return { kind: 'ignored', reason: 'not an uplink message', ...who };

  if (!applicationId) return { kind: 'malformed', error: 'end_device_ids.application_ids.application_id missing.', ...who };
  if (!deviceId) return { kind: 'malformed', error: 'end_device_ids.device_id missing.', ...who };

  // An uplink with no application payload (a MAC-only frame) has no FPort.
  const fPort = int(uplink['f_port']);
  if (fPort === null) return { kind: 'ignored', reason: 'no f_port (MAC-only uplink)', ...who };
  if (fPort !== TTN_REPORT_FPORT && fPort !== LSM100A_FPORT) return { kind: 'ignored', reason: `f_port ${fPort}`, ...who };

  const devEui = str(ids?.['dev_eui']);
  if (!devEui || !/^[0-9A-Fa-f]{16}$/.test(devEui)) {
    return { kind: 'malformed', error: 'end_device_ids.dev_eui missing or not 16 hex digits.', ...who };
  }
  // TTS omits f_cnt when it is 0 — protobuf's zero value — so absent is 0.
  const fCnt = uplink['f_cnt'] === undefined ? 0 : int(uplink['f_cnt']);
  if (fCnt === null || fCnt < 0) return { kind: 'malformed', error: 'uplink_message.f_cnt is not a whole number.', ...who };

  const rawPayload = uplink['frm_payload'];
  if (typeof rawPayload !== 'string') return { kind: 'malformed', error: 'uplink_message.frm_payload missing.', ...who };
  const payload = decodeBase64(rawPayload);
  if (!payload) return { kind: 'malformed', error: 'uplink_message.frm_payload is not base64.', ...who };

  const rx = Array.isArray(uplink['rx_metadata']) ? (uplink['rx_metadata'] as unknown[]) : [];
  let bestRssi: number | null = null;
  const gateways: TtnGatewayInput[] = [];
  for (const entry of rx) {
    const gateway = parseRxGateway(entry);
    if (!gateway) continue;
    if (gateway.rssi !== null && (bestRssi === null || gateway.rssi > bestRssi)) bestRssi = gateway.rssi;
    // The same gateway twice (two antennas) is one base station.
    if (!gateways.some((g) => g.gatewayId === gateway.gatewayId)) gateways.push(gateway);
  }

  // The network server's own receive time first: it is when the frame was
  // actually heard, where the top-level one is when this message was built.
  const receivedAt = parseTtsTime(uplink['received_at']) ?? parseTtsTime(root['received_at']) ?? fallbackNowMs;

  return {
    kind: 'uplink',
    uplink: {
      applicationId,
      deviceId,
      devEui: devEui.toUpperCase(),
      fPort,
      fCnt,
      payload,
      receivedAt,
      bestRssi,
      gatewayCount: rx.length,
      gateways,
    },
  };
}

// --- Store --------------------------------------------------------------------

export type TtnStoreOutcome =
  | 'stored'
  | 'duplicate'
  /** No mapping for the application id. */
  | 'unknown-application'
  /** The payload is not a report. */
  | 'malformed'
  /** The application's organisation runs advanced (mesh) discovery, not basic. */
  | 'mode-mismatch';

export interface TtnStoreResult {
  outcome: TtnStoreOutcome;
  error?: string;
  tagId?: string;
  bracketAt?: number;
  orgId?: string;
  tagCount?: number;
}

/**
 * Decodes an uplink's payload by its FPort: 1 is an frtag3 report, 2 an
 * LSM100A tracker's (see `lsm100a.ts`).
 */
export function decodeUplinkTag(uplink: TtnUplink): { ok: true; tag: TagReading } | { ok: false; error: string } {
  // A gateway always reports an RSSI, so this is a body without rx_metadata
  // (a simulated uplink from the console, say). Stored rather than refused —
  // the reading itself is fine — with 0, which no real link reports.
  const rssi = Math.round(uplink.bestRssi ?? 0);
  if (uplink.fPort === LSM100A_FPORT) {
    const decoded = decodeLsm100aReport(uplink.payload);
    if (!decoded.ok) return decoded;
    const tag = lsm100aToTagReading(decoded.report, uplink.devEui, rssi);
    return tag ? { ok: true, tag } : { ok: false, error: 'dev_eui is not a usable tag id.' };
  }
  const decoded = decodeLoRaWanReport(uplink.payload);
  if (!decoded.ok) return decoded;
  const tag = reportToTagReading(decoded.report, rssi);
  return tag ? { ok: true, tag } : { ok: false, error: 'deviceId is not a usable tag id.' };
}

/**
 * Decodes and stores one uplink against its application's virtual reader.
 * Whitelisting is not checked: like a mesh reading, an unlisted tag is stored
 * and shows up in the unclaimed-tag queue until an admin claims it.
 */
export function storeTtnUplink(store: Store, uplink: TtnUplink, bus?: LiveBus): TtnStoreResult {
  const app = store.getTtnApplication(uplink.applicationId);
  if (!app) return { outcome: 'unknown-application' };

  const decoded = decodeUplinkTag(uplink);
  if (!decoded.ok) return { outcome: 'malformed', error: decoded.error };
  const tag = decoded.tag;

  // A LoRaWAN report is basic-mode by construction: the tag's own battery and
  // fix, with no mesh behind it.
  const admitted = admitDiscovery(store, {
    orgId: app.orgId,
    deviceImei: app.deviceImei,
    mode: 'basic',
    source: 'ttn',
    sender: tag.id,
    detail: `${uplink.deviceId} · ${uplink.devEui}`,
    readingCount: 1,
    at: uplink.receivedAt,
  });
  if (!admitted) return { outcome: 'mode-mismatch', tagId: tag.id, orgId: app.orgId };

  const bracketAt = slotFor(uplink.receivedAt);
  const reading: ReadingInput = {
    bracketAt,
    deviceImei: app.deviceImei,
    tagId: tag.id,
    batteryMv: tag.battery,
    rssi: tag.rssi,
    hops: null,
    waveCount: null,
    movementState: tag.movementState,
    lat: tag.lat,
    lon: tag.lon,
    hasGps: tag.hasGps,
    fwPatch: tag.fwVersionPatch,
    gpsAgeSeconds: tag.gpsAgeSeconds,
    linkId: null,
    triggers: null,
    source: 'ttn',
  };

  const result = store.writeTtnUplink({
    applicationId: uplink.applicationId,
    deviceId: uplink.deviceId,
    devEui: uplink.devEui,
    fCnt: uplink.fCnt,
    receivedAt: uplink.receivedAt,
    gatewayCount: uplink.gatewayCount,
    payloadHex: Buffer.from(uplink.payload).toString('hex').toUpperCase(),
    reading,
    gateways: uplink.gateways,
  });

  if (result.duplicate) return { outcome: 'duplicate', tagId: tag.id, bracketAt, orgId: app.orgId };

  // Every uplink is announced, not only a slot's first: each one adds a tag
  // the open browsers have not got yet.
  publishReadings(bus, store, {
    orgId: app.orgId,
    imei: app.deviceImei,
    at: uplink.receivedAt,
    bracketAt,
    from: bracketAt,
    to: bracketAt,
  });
  return { outcome: 'stored', tagId: tag.id, bracketAt, orgId: app.orgId, tagCount: result.tagCount };
}
