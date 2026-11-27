/**
 * Reads a list of LoRaWAN gateways from CSV for a bulk import onto an
 * organisation's map. Columns are found by header, case-insensitively:
 *
 *   name      `label` (or the misspelt `abel`) if present, else `name`
 *   lat       `latitude` / `lat`
 *   lon       `longitude` / `lon` / `lng`
 *   gateway   `gateway_id` / `gatewayid` / `gateway id` / `gateway` — optional;
 *             blank or `-` means none
 *
 * Fields may be double-quoted (with `""` for a quote inside). Rows it cannot
 * read are reported by line number rather than dropped silently.
 */

export interface GatewayCsvRow {
  /** 1-based line in the file, for messages. */
  line: number;
  name: string;
  gatewayId: string | null;
  lat: number;
  lon: number;
}

export interface GatewayCsvResult {
  rows: GatewayCsvRow[];
  errors: string[];
}

/** Splits CSV text into records; quoted fields may hold commas and newlines. */
export function splitCsv(text: string): Array<{ line: number; fields: string[] }> {
  const records: Array<{ line: number; fields: string[] }> = [];
  let fields: string[] = [];
  let field = '';
  let quoted = false;
  let line = 1;
  let recordLine = 1;
  const src = text.replace(/^﻿/, '');

  const endRecord = (): void => {
    fields.push(field);
    if (fields.some((f) => f.trim() !== '')) records.push({ line: recordLine, fields });
    fields = [];
    field = '';
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i] as string;
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        if (ch === '\n') line++;
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      fields.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      endRecord();
      line++;
      recordLine = line;
    } else {
      field += ch;
    }
  }
  endRecord();
  return records;
}

function column(header: string[], names: string[]): number {
  for (const name of names) {
    const i = header.indexOf(name);
    if (i !== -1) return i;
  }
  return -1;
}

export function parseGatewayCsv(text: string): GatewayCsvResult {
  const records = splitCsv(text);
  const head = records.shift();
  if (!head) return { rows: [], errors: ['The file is empty.'] };

  const header = head.fields.map((h) => h.trim().toLowerCase());
  const nameCol = column(header, ['label', 'abel', 'name']);
  const latCol = column(header, ['latitude', 'lat']);
  const lonCol = column(header, ['longitude', 'lon', 'lng']);
  const idCol = column(header, ['gateway_id', 'gatewayid', 'gateway id', 'gateway']);
  const missing = [nameCol === -1 && 'name', latCol === -1 && 'latitude', lonCol === -1 && 'longitude'].filter(Boolean);
  if (missing.length > 0) return { rows: [], errors: [`The header has no ${missing.join(', ')} column.`] };

  const rows: GatewayCsvRow[] = [];
  const errors: string[] = [];
  for (const { line, fields } of records) {
    const cell = (i: number): string => (i === -1 ? '' : (fields[i] ?? '').trim());
    const name = cell(nameCol);
    const latText = cell(latCol);
    const lonText = cell(lonCol);
    const lat = Number(latText);
    const lon = Number(lonText);
    const rawId = cell(idCol);
    if (!name) {
      errors.push(`Line ${line}: no name.`);
      continue;
    }
    if (
      latText === '' ||
      lonText === '' ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      Math.abs(lat) > 90 ||
      Math.abs(lon) > 180 ||
      (lat === 0 && lon === 0)
    ) {
      errors.push(`Line ${line} (${name}): no usable latitude/longitude.`);
      continue;
    }
    rows.push({ line, name, gatewayId: rawId === '' || rawId === '-' ? null : rawId, lat, lon });
  }
  return { rows, errors };
}
