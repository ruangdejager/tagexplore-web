import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from '../src/config.js';
import { Store } from '../src/db/index.js';
import { createLiveBus, type LiveEvent } from '../src/events/bus.js';
import {
  decodeLoRaWanReport,
  parseRxGateway,
  parseTtnWebhook,
  reportToTagReading,
  slotFor,
  ttnDeviceImei,
} from '../src/ingest/ttn.js';
import { createTtnApi } from '../src/routes/ttn.js';

/**
 * Synthetic webhook bodies in the shape The Things Stack v3 posts for an
 * uplink — there is no tag hardware or DevEUI yet, so these stand in for it.
 */

const TOKEN = 'ttn-test-secret';
const APP_ID = 'farmranger-frtag3';
const ORG = 'org-a';
const VIRTUAL_IMEI = ttnDeviceImei(APP_ID);

/** 32-bit frtag3 radio id: wafer 0x01, lot CRC 0xA2, legacy id 0xABCD. */
const DEVICE_ID = 0x01a2abcd;
const DEVICE_ID_2 = 0x07c31234;

/** A slot boundary, and moments in the ~100 s before it when tags uplink. */
const BOUNDARY = Date.parse('2026-11-25T10:00:00Z');
const T_EARLY = BOUNDARY - 100_000; // 09:58:20
const T_LATE = BOUNDARY - 20_000; // 09:59:40

interface ReportFields {
  deviceId: number;
  batMv: number;
  still: boolean;
  gps?: { latUDeg: number; lonUDeg: number; ageS: number };
  fwPatch?: number;
}

function report(f: ReportFields): Uint8Array {
  const bytes = new Uint8Array(f.gps ? 20 : 8);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, f.deviceId, false);
  view.setUint16(4, f.batMv, false);
  view.setUint8(6, (f.still ? 0x01 : 0) | (f.gps ? 0x02 : 0));
  view.setUint8(7, f.fwPatch ?? 3);
  if (f.gps) {
    view.setInt32(8, f.gps.latUDeg, false);
    view.setInt32(12, f.gps.lonUDeg, false);
    view.setUint32(16, f.gps.ageS, false);
  }
  return bytes;
}

interface UplinkOptions {
  applicationId?: string;
  devEui?: string;
  fCnt?: number;
  fPort?: number;
  payload?: Uint8Array;
  receivedAt?: number;
  rssi?: number[];
}

function uplinkBody(o: UplinkOptions = {}): Record<string, unknown> {
  const receivedAt = new Date(o.receivedAt ?? T_EARLY).toISOString().replace('Z', '123456Z');
  return {
    end_device_ids: {
      device_id: 'collar-0001',
      application_ids: { application_id: o.applicationId ?? APP_ID },
      dev_eui: o.devEui ?? '0080E115000ABCDE',
      join_eui: '0000000000000000',
      dev_addr: '260B1234',
    },
    correlation_ids: ['as:up:01H'],
    received_at: receivedAt,
    uplink_message: {
      session_key_id: 'AYv...',
      f_port: o.fPort ?? 1,
      f_cnt: o.fCnt ?? 42,
      frm_payload: Buffer.from(o.payload ?? report({ deviceId: DEVICE_ID, batMv: 3712, still: true })).toString('base64'),
      rx_metadata: (o.rssi ?? [-97]).map((rssi, i) => ({
        gateway_ids: { gateway_id: `gw-${i}`, eui: `B827EBFFFE00000${i}` },
        rssi,
        channel_rssi: rssi,
        snr: 7.5 - i,
      })),
      settings: { data_rate: { lora: { bandwidth: 125000, spreading_factor: 9, coding_rate: '4/5' } }, frequency: '868100000' },
      received_at: receivedAt,
      consumed_airtime: '0.185344s',
      network_ids: { net_id: '000013', tenant_id: 'ttn', cluster_id: 'eu1', cluster_address: 'eu1.cloud.thethings.network' },
    },
  };
}

/** A join accept as TTS posts it: no uplink_message at all. */
const JOIN_ACCEPT = {
  end_device_ids: {
    device_id: 'collar-0001',
    application_ids: { application_id: APP_ID },
    dev_eui: '0080E115000ABCDE',
  },
  received_at: '2026-11-25T09:41:02.123456789Z',
  join_accept: { session_key_id: 'AYv...', received_at: '2026-11-25T09:41:02.100000000Z' },
};

let dir: string;
let store: Store;
let config: Config;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tagexplore-ttn-'));
  store = new Store(join(dir, 'test.db'), 'nobody');
  store.createOrg(ORG, 'Org A');
  store.createOrg('org-b', 'Org B');
  store.createTtnApplication(APP_ID, VIRTUAL_IMEI, ORG, 'Collars');
  config = { ...loadConfig(), ttnWebhookToken: TOKEN };
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('decodeLoRaWanReport', () => {
  it('decodes the 8-byte form (no fix)', () => {
    const result = decodeLoRaWanReport(report({ deviceId: DEVICE_ID, batMv: 3712, still: true, fwPatch: 7 }));
    expect(result).toEqual({
      ok: true,
      report: {
        deviceId: DEVICE_ID,
        batMv: 3712,
        still: true,
        gpsValid: false,
        fwPatch: 7,
        latUDeg: null,
        lonUDeg: null,
        gpsAgeS: null,
      },
    });
  });

  it('decodes the 20-byte form with Southern-hemisphere coordinates', () => {
    const bytes = report({
      deviceId: DEVICE_ID,
      batMv: 4012,
      still: false,
      gps: { latUDeg: -33_930_000, lonUDeg: 18_860_000, ageS: 95 },
    });
    // Big endian, two's complement: -33930000 = 0xFDFA44F0, 18860000 = 0x011FC7E0.
    expect(Buffer.from(bytes).toString('hex').toUpperCase()).toBe('01A2ABCD0FAC0203FDFA44F0011FC7E00000005F');

    const result = decodeLoRaWanReport(bytes);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report).toEqual({
      deviceId: DEVICE_ID,
      batMv: 4012,
      still: false,
      gpsValid: true,
      fwPatch: 3,
      latUDeg: -33_930_000,
      lonUDeg: 18_860_000,
      gpsAgeS: 95,
    });

    const tag = reportToTagReading(result.report, -87);
    expect(tag).toEqual({
      id: '01A2ABCD',
      hops: null,
      waveCount: null,
      rssi: -87,
      battery: 4012,
      movementState: 0,
      lat: -33.93,
      lon: 18.86,
      hasGps: true,
      fwVersionPatch: 3,
      gpsAgeSeconds: 95,
      linkId: null,
      triggers: null,
    });
  });

  it('maps STILL to movementState 1 and leaves the fix null without GPS_VALID', () => {
    const result = decodeLoRaWanReport(report({ deviceId: DEVICE_ID, batMv: 3600, still: true }));
    if (!result.ok) throw new Error(result.error);
    expect(reportToTagReading(result.report, -100)).toMatchObject({
      movementState: 1,
      lat: null,
      lon: null,
      hasGps: false,
      gpsAgeSeconds: null,
    });
  });

  it.each([0, 7, 9, 19, 21, 51])('rejects a %i-byte payload', (length) => {
    const result = decodeLoRaWanReport(new Uint8Array(length));
    expect(result.ok).toBe(false);
  });

  it('rejects a length that disagrees with GPS_VALID', () => {
    const eight = report({ deviceId: DEVICE_ID, batMv: 3700, still: false });
    eight[6] = 0x02; // claims a fix, carries none
    expect(decodeLoRaWanReport(eight).ok).toBe(false);

    const twenty = report({ deviceId: DEVICE_ID, batMv: 3700, still: false, gps: { latUDeg: 1, lonUDeg: 1, ageS: 1 } });
    twenty[6] = 0x00; // carries a fix, does not claim it
    expect(decodeLoRaWanReport(twenty).ok).toBe(false);
  });
});

describe('slotFor', () => {
  it('is the next 15-minute UTC boundary at or after the arrival', () => {
    expect(slotFor(T_EARLY)).toBe(BOUNDARY);
    expect(slotFor(T_LATE)).toBe(BOUNDARY);
    expect(slotFor(BOUNDARY)).toBe(BOUNDARY);
    expect(slotFor(BOUNDARY + 1)).toBe(BOUNDARY + 15 * 60_000);
    expect(slotFor(BOUNDARY - 15 * 60_000 + 1)).toBe(BOUNDARY);
  });
});

describe('parseRxGateway', () => {
  it('names a Packet Broker frame by the forwarding gateway, not packetbroker', () => {
    expect(
      parseRxGateway({
        gateway_ids: { gateway_id: 'packetbroker' },
        packet_broker: { forwarder_net_id: '000013', forwarder_gateway_id: 'their-gw', forwarder_gateway_eui: 'aa00bb00cc00dd00' },
        rssi: -110,
      }),
    ).toMatchObject({ gatewayId: 'packetbroker:000013:their-gw', eui: 'AA00BB00CC00DD00', rssi: -110 });
  });

  it('treats a (0, 0) location as none', () => {
    expect(
      parseRxGateway({ gateway_ids: { gateway_id: 'gw' }, location: { latitude: 0, longitude: 0 } }),
    ).toMatchObject({ lat: null, lon: null, altitude: null });
  });
});

describe('parseTtnWebhook', () => {
  it('takes the best RSSI across every gateway', () => {
    const parsed = parseTtnWebhook(uplinkBody({ rssi: [-112, -87, -95] }), 0);
    expect(parsed.kind).toBe('uplink');
    if (parsed.kind !== 'uplink') return;
    expect(parsed.uplink.bestRssi).toBe(-87);
    expect(parsed.uplink.gatewayCount).toBe(3);
  });

  it('reads the nanosecond TTS timestamp to the millisecond', () => {
    const parsed = parseTtnWebhook(uplinkBody({ receivedAt: T_EARLY + 456 }), 0);
    if (parsed.kind !== 'uplink') throw new Error(parsed.kind);
    expect(parsed.uplink.receivedAt).toBe(T_EARLY + 456);
  });

  it('treats an absent f_cnt as 0, as TTS omits zero values', () => {
    const body = uplinkBody();
    delete (body['uplink_message'] as Record<string, unknown>)['f_cnt'];
    const parsed = parseTtnWebhook(body, 0);
    if (parsed.kind !== 'uplink') throw new Error(parsed.kind);
    expect(parsed.uplink.fCnt).toBe(0);
  });

  it('ignores a body without uplink_message', () => {
    expect(parseTtnWebhook(JOIN_ACCEPT, 0)).toMatchObject({ kind: 'ignored', applicationId: APP_ID });
  });

  it('ignores another FPort', () => {
    expect(parseTtnWebhook(uplinkBody({ fPort: 3 }), 0)).toMatchObject({ kind: 'ignored', reason: 'f_port 3' });
  });
});

describe('POST /api/ingest/ttn', () => {
  function post(body: unknown, opts: { token?: string | null; cfg?: Config; bus?: ReturnType<typeof createLiveBus> } = {}) {
    const api = createTtnApi({ store, config: opts.cfg ?? config, ...(opts.bus ? { bus: opts.bus } : {}) });
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const token = opts.token === undefined ? TOKEN : opts.token;
    if (token !== null) headers['authorization'] = `Bearer ${token}`;
    return api.request('/ttn', { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  }

  const readings = () => store.listReadingsWindow(ORG, 0, Number.MAX_SAFE_INTEGER);
  const rounds = () => store.listRoundsWindow(ORG, 0, Number.MAX_SAFE_INTEGER);

  beforeEach(() => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('is 404 while TTN_WEBHOOK_TOKEN is blank', async () => {
    const res = await post(uplinkBody(), { cfg: { ...config, ttnWebhookToken: '' } });
    expect(res.status).toBe(404);
    expect(readings()).toHaveLength(0);
  });

  it('is 401 without a token', async () => {
    const res = await post(uplinkBody(), { token: null });
    expect(res.status).toBe(401);
    expect(readings()).toHaveLength(0);
  });

  it('is 401 with the wrong token', async () => {
    const res = await post(uplinkBody(), { token: 'not-it' });
    expect(res.status).toBe(401);
    expect(readings()).toHaveLength(0);
  });

  it('acknowledges and ignores a join accept', async () => {
    const res = await post(JOIN_ACCEPT);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, outcome: 'ignored' });
    expect(readings()).toHaveLength(0);
  });

  it('acknowledges and ignores another FPort', async () => {
    const res = await post(uplinkBody({ fPort: 3 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, outcome: 'ignored' });
    expect(readings()).toHaveLength(0);
  });

  it('rejects a body that is not JSON', async () => {
    const res = await post('{not json');
    expect(res.status).toBe(400);
  });

  it('rejects a payload of the wrong length', async () => {
    const res = await post(uplinkBody({ payload: new Uint8Array(12) }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, outcome: 'malformed' });
    expect(readings()).toHaveLength(0);
    expect(rounds()).toHaveLength(0);
  });

  it('rejects an unmapped application id, stores nothing and logs it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const res = await post(uplinkBody({ applicationId: 'someone-elses-app' }));
    expect(res.status).toBe(422);
    const json = (await res.json()) as { error: string };
    expect(json.error).toContain('someone-elses-app');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not mapped to an organisation'));
    expect(store.listReadingsWindow(ORG, 0, Number.MAX_SAFE_INTEGER)).toHaveLength(0);
  });

  it('refuses an uplink for an advanced-mode organisation, and lists the tag', async () => {
    store.setOrgDiscoveryMode(ORG, 'advanced');
    const res = await post(uplinkBody());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false, outcome: 'mode-mismatch', tagId: '01A2ABCD' });
    expect(readings()).toHaveLength(0);

    await post(uplinkBody({ fCnt: 43, receivedAt: T_LATE }));
    expect(store.listModeMismatches(ORG)).toEqual([
      expect.objectContaining({
        deviceImei: VIRTUAL_IMEI,
        sender: '01A2ABCD',
        detail: 'collar-0001 · 0080E115000ABCDE',
        mode: 'basic',
        source: 'ttn',
        rejectedCount: 2,
      }),
    ]);
  });

  it('stores an uplink for a basic-mode organisation', async () => {
    store.setOrgDiscoveryMode(ORG, 'basic');
    const res = await post(uplinkBody());
    expect(await res.json()).toMatchObject({ outcome: 'stored' });
  });

  it('records the gateways that heard an uplink, with their published location', async () => {
    const body = uplinkBody({ rssi: [-101, -88] });
    const rx = (body['uplink_message'] as { rx_metadata: Array<Record<string, unknown>> }).rx_metadata;
    rx[0]!['location'] = { latitude: -33.95, longitude: 18.85, altitude: 120, source: 'SOURCE_REGISTRY' };
    // gw-1 publishes no location.
    await post(body);

    const gateways = store.listOrgGateways(ORG, 0);
    expect(gateways.map((g) => g.gatewayId).sort()).toEqual(['gw-0', 'gw-1']);
    expect(gateways.find((g) => g.gatewayId === 'gw-0')).toMatchObject({ lat: -33.95, lon: 18.85, altitude: 120, uplinkCount: 1, tagCount: 1 });
    expect(gateways.find((g) => g.gatewayId === 'gw-1')).toMatchObject({ lat: null, lon: null });

    const heard = store.listTagGatewayReceptions(ORG, '01A2ABCD');
    expect(heard.map((h) => [h.gatewayId, h.rssi])).toEqual([
      ['gw-1', -88],
      ['gw-0', -101],
    ]);
    expect(store.listOrgGateways('org-b', 0)).toEqual([]);
  });

  it('places a gateway that keeps its location private where an admin put it', async () => {
    await post(uplinkBody({ rssi: [-101, -88] }));
    // gw-1 publishes no location; gw-0 is moved by hand.
    store.createManualGateway({ id: 'm1', orgId: ORG, name: 'Barn roof', gatewayId: 'gw-1', lat: -33.91, lon: 18.81 });
    store.createManualGateway({ id: 'm2', orgId: ORG, name: 'Spare', gatewayId: null, lat: -33.92, lon: 18.82 });

    const gateways = store.listOrgGateways(ORG, 0);
    expect(gateways.find((g) => g.gatewayId === 'gw-1')).toMatchObject({ manualId: 'm1', name: 'Barn roof', lat: -33.91, lon: 18.81, uplinkCount: 1 });
    expect(gateways.find((g) => g.manualId === 'm2')).toMatchObject({ gatewayId: null, uplinkCount: 0, lastSeenAt: null });
    expect(gateways).toHaveLength(3);

    expect(store.listTagGatewayReceptions(ORG, '01A2ABCD').find((r) => r.gatewayId === 'gw-1')).toMatchObject({
      name: 'Barn roof',
      lat: -33.91,
      lon: 18.81,
    });
    // Another organisation's hand-placed entry for the same gateway changes nothing here.
    expect(store.listOrgGateways('org-b', 0)).toEqual([]);
  });

  it("links each tag to the gateways that heard its newest uplink, as of any moment", async () => {
    const body = (o: UplinkOptions) => {
      const b = uplinkBody(o);
      const rx = (b['uplink_message'] as { rx_metadata: Array<Record<string, unknown>> }).rx_metadata;
      rx.forEach((g, i) => (g['location'] = { latitude: -33.9 - i / 100, longitude: 18.8 }));
      return b;
    };
    // Tag 1 heard by two gateways, then later by one; tag 2 once.
    await post(body({ fCnt: 1, receivedAt: T_EARLY, rssi: [-100, -90] }));
    await post(body({ fCnt: 2, receivedAt: T_EARLY + 15 * 60_000, rssi: [-95] }));
    await post(
      body({
        fCnt: 7,
        devEui: '0080E115000ABCDF',
        receivedAt: T_LATE,
        payload: report({ deviceId: DEVICE_ID_2, batMv: 3600, still: false }),
      }),
    );

    const now = store.listTagGatewayLinks(ORG, 0, Number.MAX_SAFE_INTEGER);
    expect(now.map((l) => [l.tagId, l.gatewayId, l.rssi])).toEqual([
      ['01A2ABCD', 'gw-0', -95],
      ['07C31234', 'gw-0', -97],
    ]);
    expect(now[0]).toMatchObject({ lat: -33.9, lon: 18.8 });

    // As of the first slot, tag 1's first uplink (both gateways) is its newest.
    const then = store.listTagGatewayLinks(ORG, 0, T_EARLY);
    expect(then.map((l) => [l.tagId, l.gatewayId])).toEqual([
      ['01A2ABCD', 'gw-1'],
      ['01A2ABCD', 'gw-0'],
    ]);
    expect(store.listTagGatewayLinks('org-b', 0, Number.MAX_SAFE_INTEGER)).toEqual([]);
  });

  it('lists uplinks one by one, newest first, for whitelisted tags only', async () => {
    store.addOrgTags(ORG, ['01A2ABCD']);
    await post(uplinkBody({ fCnt: 1, receivedAt: T_EARLY, rssi: [-100, -90] }));
    await post(uplinkBody({ fCnt: 2, receivedAt: T_LATE }));
    await post(
      uplinkBody({ fCnt: 9, devEui: '0080E115000ABCDF', receivedAt: T_LATE, payload: report({ deviceId: DEVICE_ID_2, batMv: 3600, still: false }) }),
    );

    const rows = store.listLoRaWanUplinks(ORG, 10);
    // Both of tag 1's uplinks land in the same slot, but stay two rows; tag 2 is not whitelisted.
    expect(rows.map((r) => [r.tagId, r.receivedAt, r.bracketAt, r.gatewayCount])).toEqual([
      ['01A2ABCD', T_LATE, BOUNDARY, 1],
      ['01A2ABCD', T_EARLY, BOUNDARY, 2],
    ]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(2);
    expect(store.listLoRaWanUplinks(ORG, 10, T_LATE).map((r) => r.receivedAt)).toEqual([T_EARLY]);
    expect(store.hasTtnApplication(ORG)).toBe(true);
    expect(store.hasTtnApplication('org-b')).toBe(false);
  });

  it('stores an uplink as a basic-mode reading in its slot round', async () => {
    const bus = createLiveBus();
    const seen: LiveEvent[] = [];
    bus.subscribe(ORG, (e) => seen.push(e));

    const payload = report({
      deviceId: DEVICE_ID,
      batMv: 4012,
      still: false,
      fwPatch: 5,
      gps: { latUDeg: -33_930_000, lonUDeg: 18_860_000, ageS: 95 },
    });
    const res = await post(uplinkBody({ payload, rssi: [-112, -87, -95], receivedAt: T_EARLY }), { bus });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, outcome: 'stored', tagId: '01A2ABCD', bracketAt: BOUNDARY, tagCount: 1 });

    expect(readings()).toEqual([
      {
        bracket_at: BOUNDARY,
        device_imei: VIRTUAL_IMEI,
        tag_id: '01A2ABCD',
        battery_mv: 4012,
        rssi: -87,
        hops: null,
        wave_count: null,
        movement_state: 0,
        lat: -33.93,
        lon: 18.86,
        has_gps: 1,
        fw_patch: 5,
        gps_age_s: 95,
        link_id: null,
        triggers: null,
        source: 'ttn',
      },
    ]);
    expect(rounds()).toEqual([
      {
        bracket_at: BOUNDARY,
        device_imei: VIRTUAL_IMEI,
        tag_count: 1,
        duration_seconds: null,
        unit_battery_mv: null,
        reader_fw: null,
        timed_out: 0,
        source: 'ttn',
        received_at: T_EARLY,
      },
    ]);
    expect(seen).toEqual([{ type: 'readings', orgId: ORG, imei: VIRTUAL_IMEI, at: T_EARLY, bracketAt: BOUNDARY }]);
  });

  it('does not double-store a repeat of the same dev_eui and f_cnt', async () => {
    const bus = createLiveBus();
    const seen: LiveEvent[] = [];
    bus.subscribe(ORG, (e) => seen.push(e));

    const first = await post(uplinkBody({ fCnt: 7 }), { bus });
    expect(first.status).toBe(200);
    const again = await post(uplinkBody({ fCnt: 7 }), { bus });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ ok: true, outcome: 'duplicate' });

    expect(readings()).toHaveLength(1);
    expect(rounds()).toMatchObject([{ tag_count: 1 }]);
    expect(store.getTtnApplication(APP_ID)?.uplinkCount).toBe(1);
    // Only the original is announced.
    expect(seen).toHaveLength(1);
  });

  it('stores a reused f_cnt in a later slot — an OTAA rejoin resets the counter', async () => {
    await post(uplinkBody({ fCnt: 0, receivedAt: T_EARLY }));
    const res = await post(uplinkBody({ fCnt: 0, receivedAt: T_EARLY + 15 * 60_000 }));
    expect(await res.json()).toMatchObject({ outcome: 'stored', bracketAt: BOUNDARY + 15 * 60_000 });
    expect(rounds()).toHaveLength(2);
  });

  it('groups every uplink before a boundary into one round per slot', async () => {
    const tagA = report({ deviceId: DEVICE_ID, batMv: 3700, still: true });
    const tagB = report({ deviceId: DEVICE_ID_2, batMv: 3800, still: false });

    await post(uplinkBody({ devEui: '0080E115000AAAAA', fCnt: 10, payload: tagA, receivedAt: T_LATE, rssi: [-90] }));
    await post(uplinkBody({ devEui: '0080E115000BBBBB', fCnt: 3, payload: tagB, receivedAt: T_EARLY, rssi: [-101] }));
    // Next slot: only tag A this time.
    await post(uplinkBody({ devEui: '0080E115000AAAAA', fCnt: 11, payload: tagA, receivedAt: T_LATE + 15 * 60_000 }));

    const byBracket = rounds().map((r) => ({ at: r.bracket_at, tags: r.tag_count, receivedAt: r.received_at }));
    expect(byBracket).toEqual([
      // Earliest arrival is kept, whatever order the uplinks came in.
      { at: BOUNDARY, tags: 2, receivedAt: T_EARLY },
      { at: BOUNDARY + 15 * 60_000, tags: 1, receivedAt: T_LATE + 15 * 60_000 },
    ]);
    expect(
      readings()
        .filter((r) => r.bracket_at === BOUNDARY)
        .map((r) => r.tag_id)
        .sort(),
    ).toEqual(['01A2ABCD', '07C31234']);
  });

  it('puts an unwhitelisted tag in the unclaimed queue and counts it once whitelisted', async () => {
    await post(uplinkBody());

    expect(store.listUnclaimedTags(0, ORG)).toMatchObject([{ tagId: '01A2ABCD', deviceImei: VIRTUAL_IMEI, orgId: ORG }]);
    expect(store.listDiscoveryCounts(ORG)).toMatchObject([{ bracketAt: BOUNDARY, count: 0, source: 'ttn', receivedAt: T_EARLY }]);

    store.addOrgTags(ORG, ['01A2ABCD']);
    expect(store.listUnclaimedTags(0, ORG)).toHaveLength(0);
    expect(store.listDiscoveryCounts(ORG)).toMatchObject([{ bracketAt: BOUNDARY, count: 1, source: 'ttn' }]);
  });
});

describe('TTN application mapping', () => {
  it('creates a push-only virtual reader in the organisation', () => {
    const device = store.getDevice(VIRTUAL_IMEI);
    expect(device).toMatchObject({ orgId: ORG, label: 'Collars', ingestMode: 'push' });
    expect(store.getTtnApplication(APP_ID)).toMatchObject({
      applicationId: APP_ID,
      orgId: ORG,
      orgName: 'Org A',
      deviceImei: VIRTUAL_IMEI,
      lastUplinkAt: null,
      uplinkCount: 0,
    });
  });

  it('moves with its readings when reassigned to another organisation', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const api = createTtnApi({ store, config });
    await api.request('/ttn', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(uplinkBody()),
    });

    store.updateTtnApplication(APP_ID, { orgId: 'org-b', label: 'Moved' });
    expect(store.getTtnApplication(APP_ID)).toMatchObject({ orgId: 'org-b', label: 'Moved' });
    expect(store.getDevice(VIRTUAL_IMEI)).toMatchObject({ orgId: 'org-b', label: 'Moved' });
    expect(store.listReadingsWindow('org-b', 0, Number.MAX_SAFE_INTEGER)).toHaveLength(1);
    expect(store.listReadingsWindow(ORG, 0, Number.MAX_SAFE_INTEGER)).toHaveLength(0);
  });

  it('keeps the history when unmapped, and picks it back up when mapped again', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const api = createTtnApi({ store, config });
    const send = () =>
      api.request('/ttn', {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify(uplinkBody({ fCnt: 1 })),
      });
    await send();

    store.deleteTtnApplication(APP_ID);
    expect(store.getTtnApplication(APP_ID)).toBeNull();
    expect((await send()).status).toBe(422);
    expect(store.listReadingsWindow(ORG, 0, Number.MAX_SAFE_INTEGER)).toHaveLength(1);

    store.createTtnApplication(APP_ID, VIRTUAL_IMEI, 'org-b', 'Again');
    expect(store.getTtnApplication(APP_ID)).toMatchObject({ orgId: 'org-b', uplinkCount: 1 });
    expect(store.listReadingsWindow('org-b', 0, Number.MAX_SAFE_INTEGER)).toHaveLength(1);
  });

  it('is removed with its virtual reader', () => {
    store.deleteDevice(VIRTUAL_IMEI);
    expect(store.getTtnApplication(APP_ID)).toBeNull();
  });
});
