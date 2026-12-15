/**
 * Tag ids come in two widths, and they are never matched against each other.
 *
 * - **Legacy (frtag2), 1-4 characters.** The original 16-bit radio id, printed
 *   unpadded (`3E1E`, `D1E`). The log parser strips any leading or trailing
 *   non-printable byte, so a real, already-stored id can be shorter than 4
 *   characters, and validation accepts 1-4 printable-ASCII characters to match
 *   what is actually stored rather than the nominal byte length.
 * - **Wide (frtag3), exactly 8 hex digits.** The firmware widened the radio id
 *   to 32 bits — `[31:24]` wafer number, `[23:16]` CRC-8 of the lot, `[15:0]`
 *   the old 16-bit id — because the old id is a die position and collides
 *   between tags cut from the same spot on different wafers. Always stored
 *   zero-padded to 8 digits (`01A2ABCD`), so one number has one string.
 *
 * The wide id's low half equals some tag's legacy id by construction, but it
 * is *not* that tag — that collision is the reason the id was widened — so
 * `01A2ABCD` and `ABCD` stay two separate tags with separate histories. For
 * the same reason an 8-digit form whose high half is zero (`0000ABCD`) is not
 * accepted: no frtag3 id has one, and taking it would quietly alias the
 * legacy tag.
 */
const LEGACY_TAG_ID_RE = /^[\x21-\x7E]{1,4}$/;
const HEX_5_TO_8_RE = /^[0-9A-F]{5,8}$/;
const WIDE_TAG_ID_RE = /^[0-9A-F]{8}$/;

/** Wide ids are always 8 digits, zero-padded. */
export const WIDE_TAG_ID_LENGTH = 8;

/**
 * The canonical stored form of a typed or logged tag id, or null when it is
 * not one. Hex of 5-8 digits is a wide id (padded to 8 — firmware that prints
 * `%X` drops leading zeros); 1-4 characters is a legacy id, kept as is.
 */
export function normalizeTagId(raw: string): string | null {
  const up = raw.trim().toUpperCase();
  if (HEX_5_TO_8_RE.test(up)) {
    if (parseInt(up, 16) <= 0xffff) return null;
    return up.padStart(WIDE_TAG_ID_LENGTH, '0');
  }
  return LEGACY_TAG_ID_RE.test(up) ? up : null;
}

export function isValidTagId(value: string): boolean {
  return normalizeTagId(value) !== null;
}

/** True for an 8-digit (frtag3) id, false for a legacy 1-4 character one. */
export function isWideTagId(id: string): boolean {
  return WIDE_TAG_ID_RE.test(id);
}

/**
 * The reader firmware's FOTA pseudo-devices: a transfer logs (and pushes) a
 * one-row "discovery" per chunk with an 8-digit progress id — `F9000000`,
 * `F9000004`, … `F9F9F9F9`. They used to be dropped for being longer than a
 * tag id; with real 8-digit ids now valid they are recognised by their `F9`
 * lead byte instead. A real wide id's lead byte is a wafer number, and a lot
 * has a few dozen wafers at most, so `0xF9` never names one.
 */
export function isFotaPseudoTagId(id: string): boolean {
  return /^F9[0-9A-F]{6}$/.test(id);
}

export interface TagIdListResult {
  /** Canonical (uppercased, wide ids zero-padded), de-duplicated, in the order first seen. */
  ids: string[];
  /** Tokens that did not look like tag IDs, echoed back for an error message. */
  invalid: string[];
}

/** Parses free text (whitespace- or comma-separated) into a validated tag ID list. */
export function parseTagIdList(input: string | string[] | null | undefined): TagIdListResult {
  const tokens = (Array.isArray(input) ? input : String(input ?? '').split(/[\s,]+/))
    .map((t) => String(t).trim())
    .filter(Boolean);

  const ids: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const id = normalizeTagId(token);
    // A FOTA progress id is never stored as a reading, so whitelisting one
    // can only be a mistake.
    if (id === null || isFotaPseudoTagId(id)) {
      invalid.push(token);
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return { ids, invalid };
}

/** Short label for an IMEI in a compact column, e.g. `866049074634379` → `379`. */
export function shortDeviceId(imei: string): string {
  return String(imei).slice(-3);
}

/**
 * What a tag's reading shows for the reader that heard it when that reader
 * belongs to another organisation. The whitelist decides whose tag it is, so
 * any organisation's reader can carry it in, but the reader itself is never
 * named outside its own organisation: the API sends null in its place.
 */
export const OTHER_ORG_READER = 'Another organisation';

/**
 * Renders a LoRa device id that arrives as an integer (the CBOR push and the
 * TTN uplink both carry it as a number, not text) in the stored form:
 *
 * - up to `0xFFFF`, the legacy 16-bit id, uppercase hex unpadded — exactly
 *   what the firmware's own `%X` log output prints, so it lands on the same
 *   string the log-scraping path stores. `43981` → `ABCD`, `15902` → `3E1E`.
 * - above it, a wide 32-bit id, zero-padded to 8 digits. `0x01A2ABCD` →
 *   `01A2ABCD`, `0xA1B2C3` → `00A1B2C3`.
 *
 * Returns null for anything that is not a uint32, since there is no sensible
 * tag id to render for it.
 */
export function formatTagId(value: number): string | null {
  if (!Number.isInteger(value) || value < 0 || value > 0xff_ff_ff_ff) return null;
  const hex = value.toString(16).toUpperCase();
  return value > 0xffff ? hex.padStart(WIDE_TAG_ID_LENGTH, '0') : hex;
}
