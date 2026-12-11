/**
 * LSM100A GNSS tracker report (third-party R&D tags, firmware 1.0.x), as it
 * arrives over TTN on FPort 2. Unlike an frtag3 report it carries no tag id
 * of its own, so the tag is named after its DevEUI (see `lsm100aTagId`).
 *
 * The layout was derived from the application's own TTN payload formatter's
 * output: decoding 768 stored uplinks from four tags with this layout matched
 * every field the formatter reported.
 *
 * Payload, big endian, 39 bytes, format byte 0x06:
 *
 *   [0]      format          uint8   0x06
 *   [1..2]   batteryMv       uint16
 *   [3..4]   solarMv         uint16
 *   [5..6]   temperature     int16   tenths of a degree C
 *   [7..9]   uptimeMin       uint24
 *   [10]     flags           bit1 = the latest GNSS attempt found no fix
 *   [11..13] fw             major, minor, patch
 *   [14..15] uplinkPeriodMin uint16
 *   [16]     adr mode        (2 = mobile long range)
 *   [17]     rejoin period   (3 = daily)
 *   [18..19] gnssPeriodMin  uint16
 *   [20]     svTracked       uint8
 *   [21]     svUsed          uint8
 *   [22]     ttffS           uint8   0 when the attempt failed
 *   [23]     fixTimeS        uint8   time spent; the timeout when it failed
 *   [24..25] gnssAgeMin      uint16  since the latest attempt
 *   [26..29] lat             int32   1e-7 degrees  } last known position,
 *   [30..33] lon             int32   1e-7 degrees  } (0, 0) = never had one
 *   [34..35] accuracy        uint16  tenths of a metre
 *   [36]     satellites      uint8   used for that position
 *   [37..38] positionAgeMin  uint16
 *
 * The position is always the last known one, even after a failed attempt;
 * `positionAgeMin` says how old it is.
 */

import { formatTagId, type TagReading } from '@tagexplore/core';

export const LSM100A_FPORT = 2;
const LEN = 39;
const FORMAT = 0x06;
const FLAG_GNSS_FAILED = 0x02;

export interface Lsm100aReport {
  batteryMv: number;
  solarMv: number;
  temperatureC: number;
  uptimeMin: number;
  /** The latest GNSS attempt found no fix (the position is an older one). */
  gnssFailed: boolean;
  fw: { major: number; minor: number; patch: number };
  uplinkPeriodMin: number;
  gnssPeriodMin: number;
  svTracked: number;
  svUsed: number;
  /** Degrees; null when the tag has never had a fix. */
  lat: number | null;
  lon: number | null;
  accuracyM: number | null;
  satellites: number;
  positionAgeMin: number | null;
}

export type Lsm100aDecodeResult = { ok: true; report: Lsm100aReport } | { ok: false; error: string };

export function decodeLsm100aReport(bytes: Uint8Array): Lsm100aDecodeResult {
  if (bytes.length !== LEN) return { ok: false, error: `Payload is ${bytes.length} bytes; an LSM100A report is ${LEN}.` };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const format = view.getUint8(0);
  if (format !== FORMAT) {
    return { ok: false, error: `LSM100A format byte is 0x${format.toString(16).padStart(2, '0')}; expected 0x06.` };
  }
  const latRaw = view.getInt32(26, false);
  const lonRaw = view.getInt32(30, false);
  const hasPosition = !(latRaw === 0 && lonRaw === 0);
  return {
    ok: true,
    report: {
      batteryMv: view.getUint16(1, false),
      solarMv: view.getUint16(3, false),
      temperatureC: view.getInt16(5, false) / 10,
      uptimeMin: (view.getUint8(7) << 16) | view.getUint16(8, false),
      gnssFailed: (view.getUint8(10) & FLAG_GNSS_FAILED) !== 0,
      fw: { major: view.getUint8(11), minor: view.getUint8(12), patch: view.getUint8(13) },
      uplinkPeriodMin: view.getUint16(14, false),
      gnssPeriodMin: view.getUint16(18, false),
      svTracked: view.getUint8(20),
      svUsed: view.getUint8(21),
      lat: hasPosition ? latRaw / 1e7 : null,
      lon: hasPosition ? lonRaw / 1e7 : null,
      accuracyM: hasPosition ? view.getUint16(34, false) / 10 : null,
      satellites: view.getUint8(36),
      positionAgeMin: hasPosition ? view.getUint16(37, false) : null,
    },
  };
}

/**
 * The tag id an LSM100A is stored under: the low 32 bits of its DevEUI, 8 hex
 * digits (`0080E11506B71DF1` → `06B71DF1`). The DevEUI is the only stable
 * identity the tag sends; its TTN device id is a free-form console name.
 */
export function lsm100aTagId(devEui: string): string | null {
  if (!/^[0-9A-Fa-f]{16}$/.test(devEui)) return null;
  const id = formatTagId(Number.parseInt(devEui.slice(8), 16));
  // A low half under 0x10000 would format as a short frtag2-style id; pad it
  // so it can never be mistaken for one.
  return id === null ? null : id.padStart(8, '0');
}

/** Maps a decoded report to the same basic-mode reading an frtag3 uplink gives. */
export function lsm100aToTagReading(report: Lsm100aReport, devEui: string, rssi: number): TagReading | null {
  const id = lsm100aTagId(devEui);
  if (id === null) return null;
  const hasGps = report.lat !== null && report.lon !== null;
  return {
    id,
    hops: null,
    waveCount: null,
    rssi,
    battery: report.batteryMv,
    // The tracker reports no motion state.
    movementState: null,
    lat: report.lat,
    lon: report.lon,
    hasGps,
    fwVersionPatch: report.fw.patch,
    gpsAgeSeconds: hasGps && report.positionAgeMin !== null ? report.positionAgeMin * 60 : null,
    linkId: null,
    triggers: null,
  };
}
