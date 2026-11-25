import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { encode } from 'cbor2';
import { parseTagIdList } from '@tagexplore/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from '../src/config.js';
import { Store } from '../src/db/index.js';
import { decodeTagDiscovery, storeTagDiscovery } from '../src/ingest/tagDiscovery.js';
import { ttnDeviceImei } from '../src/ingest/ttn.js';
import { createTtnApi } from '../src/routes/ttn.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: typeof DatabaseSyncType };

/**
 * frtag3's 32-bit ids (8 hex digits) through all three ingest paths and the
 * whitelist, beside frtag2's 16-bit ones — and the rule that an 8-digit id is
 * never the 4-digit tag equal to its low half.
 */

const ORG = 'org-a';
const IMEI = '866049074634379';
const APP_ID = 'farmranger-frtag3';
const TOKEN = 'wide-id-secret';
const WIDE = 0x01a2abcd;
const LEGACY = 0xabcd; // WIDE's own low half — a different, frtag2 tag
const FOTA = 0xf9000004;

let dir: string;
let store: Store;
let config: Config;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tagexplore-wideid-'));
  store = new Store(join(dir, 'test.db'), 'nobody');
  store.createOrg(ORG, 'Org A');
  store.createDevice(IMEI, ORG, 'Reader 379');
  config = { ...loadConfig(), ttnWebhookToken: TOKEN };
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const allReadings = () => store.listReadingsWindow(ORG, 0, Number.MAX_SAFE_INTEGER);

/** A basic-mode CBOR campaign: [deviceId, batMv, rssi, move, fwPatch, lat, lon, gpsAge, gpsValid]. */
function basicCampaign(primary: number, records: unknown[][], sessionUtc: number): Uint8Array {
  return encode(
    new Map<number, unknown>([
      [1, primary],
      [2, 20400],
      [3, sessionUtc],
      [4, 1],
      [5, records],
    ]),
  );
}

describe('CBOR push with wide ids', () => {
  it('stores an 8-digit tag beside the 4-digit tag equal to its low half, and drops FOTA rows', () => {
    const now = Date.now();
    const sessionUtc = Math.floor(now / 1000) - 30;
    const body = basicCampaign(
      0x07c31234,
      [
        [WIDE, 3765, -58, 1, 3, -33_930_000, 18_860_000, 40, 1],
        [LEGACY, 3600, -70, 0, 22, 0, 0, 0, 0],
        [FOTA, 0, 0, 0, 0, 0, 0, 0, 0],
      ],
      sessionUtc,
    );
    const decoded = decodeTagDiscovery(body);
    if (!decoded.ok) throw new Error(decoded.error);
    expect(decoded.campaign.primaryTagId).toBe('07C31234');
    expect(decoded.campaign.tags.map((t) => t.id)).toEqual(['01A2ABCD', 'ABCD']);
    expect(decoded.campaign.skippedRecords).toBe(1);

    storeTagDiscovery(store, config, IMEI, decoded.campaign, now, body.length);
    const rows = allReadings();
    expect(rows.map((r) => [r.tag_id, r.battery_mv]).sort()).toEqual([
      ['01A2ABCD', 3765],
      ['ABCD', 3600],
    ]);
    // The primary's exact radio-id evidence is in the same 8-digit form.
    expect(store.listIdentityCandidates(IMEI, 'radio')).toMatchObject([{ value: '07C31234', exact: true }]);
  });
});

describe('log scrape with wide ids', () => {
  it('writes 8-digit ids through the scraped path', () => {
    // parseLogText's own coverage is in core; this is the store end of it.
    const now = Date.parse('2026-11-25T10:00:00Z');
    store.writeReadings(
      [
        {
          bracketAt: now,
          deviceImei: IMEI,
          tagId: '01A2ABCD',
          batteryMv: 3700,
          rssi: -80,
          hops: 1,
          waveCount: 1,
          movementState: 0,
          lat: null,
          lon: null,
          hasGps: false,
          fwPatch: 3,
          gpsAgeSeconds: null,
          linkId: null,
          source: 'log',
        },
      ],
      [],
    );
    expect(allReadings().map((r) => r.tag_id)).toEqual(['01A2ABCD']);
  });
});

describe('TTN with wide ids', () => {
  it('stores the full 32-bit id, separate from the legacy tag with the same low half', async () => {
    store.createTtnApplication(APP_ID, ttnDeviceImei(APP_ID), ORG, 'Collars');
    const payload = new Uint8Array(8);
    const view = new DataView(payload.buffer);
    view.setUint32(0, WIDE, false);
    view.setUint16(4, 3712, false);
    view.setUint8(6, 0x01);
    view.setUint8(7, 3);
    const api = createTtnApi({ store, config });
    const res = await api.request('/ttn', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({
        end_device_ids: { device_id: 'collar-1', dev_eui: '0080E115000ABCDE', application_ids: { application_id: APP_ID } },
        uplink_message: {
          f_port: 1,
          f_cnt: 1,
          frm_payload: Buffer.from(payload).toString('base64'),
          rx_metadata: [{ gateway_ids: { gateway_id: 'gw' }, rssi: -90, snr: 6 }],
          received_at: '2026-11-25T09:58:20Z',
        },
      }),
    });
    expect(await res.json()).toMatchObject({ outcome: 'stored', tagId: '01A2ABCD' });

    // A legacy reading of tag ABCD in the same organisation, from a reader.
    store.writeReadings(
      [
        {
          bracketAt: Date.parse('2026-11-25T10:00:00Z'),
          deviceImei: IMEI,
          tagId: 'ABCD',
          batteryMv: 3600,
          rssi: -70,
          hops: null,
          waveCount: null,
          movementState: 1,
          lat: null,
          lon: null,
          hasGps: false,
          fwPatch: 22,
          gpsAgeSeconds: null,
          linkId: null,
          source: 'log',
        },
      ],
      [],
    );

    const unclaimed = store.listUnclaimedTags(0, ORG).map((u) => u.tagId).sort();
    expect(unclaimed).toEqual(['01A2ABCD', 'ABCD']);

    // Whitelisting the legacy tag does not claim the wide one, and vice versa.
    store.addOrgTags(ORG, parseTagIdList('abcd').ids);
    expect(store.listUnclaimedTags(0, ORG).map((u) => u.tagId)).toEqual(['01A2ABCD']);
    store.addOrgTags(ORG, parseTagIdList('1a2abcd').ids);
    expect(store.listUnclaimedTags(0, ORG)).toEqual([]);
    expect(store.listOrgTags(ORG).map((t) => t.tagId).sort()).toEqual(['01A2ABCD', 'ABCD']);
  });
});

describe('migrateWideTagIds', () => {
  it('pads ids stored unpadded before the widening, and leaves legacy ids alone', () => {
    store.setRadioId(IMEI, 'E20');
    store.writeReadings(
      [
        {
          bracketAt: 1,
          deviceImei: IMEI,
          tagId: '3E1E',
          batteryMv: 3600,
          rssi: -70,
          hops: 1,
          waveCount: 1,
          movementState: 1,
          lat: null,
          lon: null,
          hasGps: false,
          fwPatch: 22,
          gpsAgeSeconds: null,
          linkId: 'E20',
          source: 'log',
        },
      ],
      [],
    );
    store.close();

    // What a database written before the change holds: unpadded wide ids, and
    // no record of the migration having run.
    const db = new DatabaseSync(join(dir, 'test.db'));
    db.exec("DELETE FROM app_settings WHERE key = 'wideTagIdsPadded'");
    db.exec(`INSERT INTO readings (bracket_at, device_imei, tag_id, link_id) VALUES (2, '${IMEI}', '4F4F', 'A1B2C3')`);
    db.exec(`UPDATE devices SET radio_id = 'A1B2C3' WHERE imei = '${IMEI}'`);
    db.exec(
      `INSERT INTO device_identity_candidates (device_imei, kind, value, exact, rounds, first_seen_at, last_seen_at)
       VALUES ('${IMEI}', 'radio', '1A2ABCD', 1, 3, 0, 0)`,
    );
    db.close();

    store = new Store(join(dir, 'test.db'), 'nobody');
    const links = allReadings().map((r) => [r.tag_id, r.link_id]).sort();
    expect(links).toEqual([
      ['3E1E', 'E20'],
      ['4F4F', '00A1B2C3'],
    ]);
    expect(store.getDevice(IMEI)?.radioId).toBe('00A1B2C3');
    expect(store.listIdentityCandidates(IMEI, 'radio').map((c) => c.value)).toEqual(['01A2ABCD']);
  });
});
