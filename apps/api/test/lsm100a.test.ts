import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from '../src/config.js';
import { Store } from '../src/db/index.js';
import { decodeLsm100aReport, lsm100aTagId, lsm100aToTagReading } from '../src/ingest/lsm100a.js';
import { ttnDeviceImei } from '../src/ingest/ttn.js';
import { createTtnApi } from '../src/routes/ttn.js';

/**
 * Real FPort 2 payloads from the lsm100a-2215 application, with the values
 * its own TTN payload formatter reported for them.
 */

/** A fresh fix: 3945 mV, 33.6 °C, 8 satellites, position 29 min old. */
const WITH_FIX = '060f69102501500036e511010002000f0203003c0e08062d001df1e145e511e1eb33003008001d';
/** The latest attempt failed: the position is the last good one, 269 min old. */
const NO_FIX = '060dc201e400be0036e013010002000f0203003c0100003c001cebc18a4f0b3a7bea002806010d';

const hex = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'hex'));

describe('decodeLsm100aReport', () => {
  it('decodes a report with a fresh fix', () => {
    expect(decodeLsm100aReport(hex(WITH_FIX))).toEqual({
      ok: true,
      report: {
        batteryMv: 3945,
        solarMv: 4133,
        temperatureC: 33.6,
        uptimeMin: 14053,
        gnssFailed: false,
        fw: { major: 1, minor: 0, patch: 2 },
        uplinkPeriodMin: 15,
        gnssPeriodMin: 60,
        svTracked: 14,
        svUsed: 8,
        lat: -23.6894747,
        lon: 30.0018483,
        accuracyM: 4.8,
        satellites: 8,
        positionAgeMin: 29,
      },
    });
  });

  it('keeps the last known position after a failed attempt', () => {
    const result = decodeLsm100aReport(hex(NO_FIX));
    if (!result.ok) throw new Error(result.error);
    expect(result.report).toMatchObject({
      batteryMv: 3522,
      temperatureC: 19,
      gnssFailed: true,
      svUsed: 0,
      lat: -33.9637681,
      lon: 18.8382186,
      positionAgeMin: 269,
    });
  });

  it('reads a (0, 0) position as none', () => {
    const bytes = hex(WITH_FIX);
    bytes.fill(0, 26, 34);
    const result = decodeLsm100aReport(bytes);
    if (!result.ok) throw new Error(result.error);
    expect(result.report).toMatchObject({ lat: null, lon: null, accuracyM: null, positionAgeMin: null });
    expect(lsm100aToTagReading(result.report, '0080E11506B71DF1', -100)).toMatchObject({
      hasGps: false,
      lat: null,
      gpsAgeSeconds: null,
    });
  });

  it.each([0, 8, 20, 38, 40])('rejects a %i-byte payload', (length) => {
    expect(decodeLsm100aReport(new Uint8Array(length)).ok).toBe(false);
  });

  it('rejects another format byte', () => {
    const bytes = hex(WITH_FIX);
    bytes[0] = 0x07;
    expect(decodeLsm100aReport(bytes)).toMatchObject({ ok: false, error: expect.stringContaining('0x07') });
  });
});

describe('lsm100aTagId', () => {
  it('is the low 32 bits of the DevEUI, as 8 hex digits', () => {
    expect(lsm100aTagId('0080E11506B71DF1')).toBe('06B71DF1');
    expect(lsm100aTagId('0080e11506b70a41')).toBe('06B70A41');
  });

  it('pads a small low half to 8 digits so it never reads as an frtag2 id', () => {
    expect(lsm100aTagId('0080E1150000ABCD')).toBe('0000ABCD');
  });

  it('refuses a DevEUI that is not 16 hex digits', () => {
    expect(lsm100aTagId('0080E115')).toBeNull();
  });
});

describe('POST /api/ingest/ttn with an LSM100A uplink', () => {
  const TOKEN = 'ttn-test-secret';
  const APP_ID = 'lsm100a-2215';
  const ORG = 'org-zz2';
  const IMEI = ttnDeviceImei(APP_ID);
  const RECEIVED = '2026-11-27T12:25:45.878105162Z';
  const BOUNDARY = Date.parse('2026-11-27T12:30:00Z');

  let dir: string;
  let store: Store;
  let config: Config;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tagexplore-lsm100a-'));
    store = new Store(join(dir, 'test.db'), 'nobody');
    store.createOrg(ORG, 'ZZ2');
    store.setOrgDiscoveryMode(ORG, 'basic');
    store.createTtnApplication(APP_ID, IMEI, ORG, 'LSM100A trackers');
    config = { ...loadConfig(), ttnWebhookToken: TOKEN };
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function body(payloadHex: string): Record<string, unknown> {
    return {
      end_device_ids: {
        device_id: 'lsm100a-6fd9f8a7',
        application_ids: { application_id: APP_ID },
        dev_eui: '0080E11506B71DF1',
        dev_addr: '260B599F',
      },
      received_at: RECEIVED,
      uplink_message: {
        f_port: 2,
        f_cnt: 8,
        frm_payload: Buffer.from(payloadHex, 'hex').toString('base64'),
        rx_metadata: [
          { gateway_ids: { gateway_id: 'zz2-mikrotikknot-0034-vztoring', eui: '50313953776D4751' }, rssi: -115, snr: -1 },
        ],
        received_at: RECEIVED,
      },
    };
  }

  function post(b: unknown) {
    return createTtnApi({ store, config }).request('/ttn', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(b),
    });
  }

  it('stores it as a basic-mode reading under the DevEUI tag id', async () => {
    const res = await post(body(WITH_FIX));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, outcome: 'stored', tagId: '06B71DF1', bracketAt: BOUNDARY });

    expect(store.listReadingsWindow(ORG, 0, Number.MAX_SAFE_INTEGER)).toEqual([
      {
        bracket_at: BOUNDARY,
        device_imei: IMEI,
        tag_id: '06B71DF1',
        battery_mv: 3945,
        rssi: -115,
        hops: null,
        wave_count: null,
        movement_state: null,
        lat: -23.6894747,
        lon: 30.0018483,
        has_gps: 1,
        fw_patch: 2,
        gps_age_s: 29 * 60,
        link_id: null,
        triggers: null,
        source: 'ttn',
      },
    ]);
    expect(store.listOrgGateways(ORG, 0).map((g) => g.gatewayId)).toEqual(['zz2-mikrotikknot-0034-vztoring']);
  });

  it('refuses an FPort 2 payload that is not an LSM100A report', async () => {
    const res = await post(body('0102030405060708'));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ outcome: 'malformed' });
    expect(store.listReadingsWindow(ORG, 0, Number.MAX_SAFE_INTEGER)).toHaveLength(0);
  });
});
