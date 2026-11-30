import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store, type ReadingInput } from '../src/db/index.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: typeof DatabaseSyncType };

/**
 * `tagSnapshots` used to rank every reading in the window with window
 * functions; it now seeks per tag through the indexes. This pins the two to
 * the same answers on randomised data, with the original query kept below as
 * the reference. When two readers share a tag's latest round the old query
 * took either row, so fields read off that row are compared only where there
 * was no tie; counts, times and membership are compared everywhere.
 */

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const DEVICE_A = '866049074634379';
const DEVICE_B = '866049074634403';
const OTHER_DEVICE = '866049074634999';
const WHITELIST = ['3E1E', '441F', '5A01', '5A02', '5A03', '5A04', '5A05', '5A06'];
const NOT_WHITELISTED = ['7F00', '7F01'];
const T0 = Date.parse('2026-08-28T10:00:00Z');
const BRACKET = 15 * 60_000;
const BRACKETS = 300;

const REFERENCE_SQL = (filterSql: string) => `
  WITH scoped AS (
    SELECT r.* FROM readings r
      JOIN devices d ON d.imei = r.device_imei
     WHERE d.org_id = :org AND r.bracket_at BETWEEN :from AND :to
       AND EXISTS (SELECT 1 FROM org_tags t WHERE t.org_id = :org AND t.tag_id = r.tag_id)
       ${filterSql}
  ),
  latest AS (
    SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY tag_id ORDER BY bracket_at DESC) rn FROM scoped)
     WHERE rn = 1
  ),
  latest_gps AS (
    SELECT * FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY tag_id ORDER BY bracket_at DESC) rn
        FROM scoped WHERE has_gps = 1
    ) WHERE rn = 1
  ),
  counts AS (SELECT tag_id, COUNT(DISTINCT bracket_at) AS n FROM scoped GROUP BY tag_id),
  last_not_still AS (
    SELECT tag_id, MAX(bracket_at) AS at FROM scoped WHERE movement_state IS NOT 1 GROUP BY tag_id
  ),
  still_since AS (
    SELECT s.tag_id, MIN(s.bracket_at) AS since
      FROM scoped s LEFT JOIN last_not_still m ON m.tag_id = s.tag_id
     WHERE s.movement_state = 1 AND (m.at IS NULL OR s.bracket_at > m.at)
     GROUP BY s.tag_id
  )
  SELECT l.tag_id, ot.label, l.bracket_at AS last_seen_at, l.battery_mv, l.rssi, l.movement_state,
         l.device_imei AS source_device_imei, g.lat, g.lon, g.bracket_at AS fix_at, g.gps_age_s,
         c.n AS reading_count,
         CASE WHEN l.movement_state = 1 THEN COALESCE(ss.since, l.bracket_at) END AS still_since
    FROM latest l
    LEFT JOIN latest_gps g ON g.tag_id = l.tag_id
    LEFT JOIN counts c ON c.tag_id = l.tag_id
    LEFT JOIN still_since ss ON ss.tag_id = l.tag_id
    LEFT JOIN org_tags ot ON ot.org_id = :org AND ot.tag_id = l.tag_id
   ORDER BY l.bracket_at DESC, l.tag_id ASC`;

interface ReferenceRow {
  tag_id: string;
  label: string | null;
  last_seen_at: number;
  battery_mv: number | null;
  rssi: number | null;
  movement_state: number | null;
  source_device_imei: string;
  lat: number | null;
  lon: number | null;
  fix_at: number | null;
  gps_age_s: number | null;
  reading_count: number;
  still_since: number | null;
}

/** mulberry32: small, seeded, and the same on every run. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomReadings(seed: number): ReadingInput[] {
  const rand = rng(seed);
  const out: ReadingInput[] = [];
  const pickMovement = (): number | null => {
    const x = rand();
    // Mostly still, so streaks of useful length form between interruptions.
    return x < 0.75 ? 1 : x < 0.9 ? 0 : null;
  };
  const one = (bracketAt: number, tagId: string, deviceImei: string): ReadingInput => {
    const hasGps = rand() < 0.2;
    return {
      bracketAt,
      deviceImei,
      tagId,
      batteryMv: 3600 + Math.floor(rand() * 400),
      rssi: -40 - Math.floor(rand() * 60),
      hops: 1,
      waveCount: 1,
      movementState: pickMovement(),
      lat: hasGps ? -33.9 + rand() * 0.1 : null,
      lon: hasGps ? 18.8 + rand() * 0.1 : null,
      hasGps,
      fwPatch: 3,
      gpsAgeSeconds: hasGps ? Math.floor(rand() * 300) : null,
      linkId: null,
      source: 'log',
    };
  };
  for (let i = 0; i < BRACKETS; i++) {
    const bracketAt = T0 - i * BRACKET;
    for (const tagId of [...WHITELIST, ...NOT_WHITELISTED]) {
      // Each tag goes quiet for long stretches at its own rhythm, so windows
      // catch tags with no readings, few, and many.
      if (rand() < 0.45) continue;
      // Sometimes both of the org's readers hear it in the same round — the
      // case where counting must dedupe and readers can disagree on movement.
      const own = rand();
      if (own < 0.4) out.push(one(bracketAt, tagId, DEVICE_A));
      else if (own < 0.8) out.push(one(bracketAt, tagId, DEVICE_B));
      else if (own < 0.95) out.push(one(bracketAt, tagId, DEVICE_A), one(bracketAt, tagId, DEVICE_B));
      if (rand() < 0.3) out.push(one(bracketAt, tagId, OTHER_DEVICE));
    }
  }
  return out;
}

let dir: string;
let store: Store;
let raw: DatabaseSyncType;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tagexplore-snapeq-'));
  store = new Store(join(dir, 'test.db'), 'nobody');
  store.createOrg(ORG, 'Org A');
  store.createOrg(OTHER_ORG, 'Org B');
  store.createDevice(DEVICE_A, ORG, 'Reader A');
  store.createDevice(DEVICE_B, ORG, 'Reader B');
  store.createDevice(OTHER_DEVICE, OTHER_ORG, 'Other reader');
  store.addOrgTags(ORG, WHITELIST);
  store.addOrgTags(OTHER_ORG, WHITELIST.slice(0, 3));
  raw = new DatabaseSync(join(dir, 'test.db'));
});

afterEach(() => {
  raw.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function reference(orgId: string, from: number, to: number, exclude?: string[]): ReferenceRow[] {
  const params: Record<string, string | number> = { org: orgId, from, to };
  const placeholders = (exclude ?? []).map((imei, i) => {
    params[`x${i}`] = imei;
    return `:x${i}`;
  });
  const filterSql = placeholders.length ? `AND r.device_imei NOT IN (${placeholders.join(', ')})` : '';
  return raw.prepare(REFERENCE_SQL(filterSql)).all(params) as unknown as ReferenceRow[];
}

/** How many of the org's readings (after exclusions) the tag has in this one round. */
function orgReadingsAt(orgId: string, tagId: string, at: number, exclude: string[] | undefined, gpsOnly: boolean): number {
  const rows = raw
    .prepare(
      `SELECT r.device_imei FROM readings r JOIN devices d ON d.imei = r.device_imei
        WHERE d.org_id = ? AND r.tag_id = ? AND r.bracket_at = ?${gpsOnly ? ' AND r.has_gps = 1' : ''}`,
    )
    .all(orgId, tagId, at) as Array<{ device_imei: string }>;
  return rows.filter((row) => !exclude?.includes(row.device_imei)).length;
}

describe('tagSnapshots matches the original window-function query', () => {
  for (const seed of [1, 2, 3]) {
    it(`agrees on randomised readings (seed ${seed})`, () => {
      store.writeReadings(randomReadings(seed), []);
      store.setOrgTagLabel(ORG, '441F', 'Bessie');

      const windows: Array<[number, number]> = [
        [T0 - BRACKETS * BRACKET, T0],
        [T0 - 24 * 3_600_000, T0],
        [T0 - 60 * BRACKET, T0 - 20 * BRACKET],
        [T0 - 3 * BRACKET, T0 - 3 * BRACKET],
        [T0 + 3_600_000, T0 + 2 * 3_600_000],
      ];
      const exclusions: Array<string[] | undefined> = [undefined, [DEVICE_A], [DEVICE_B], [DEVICE_A, DEVICE_B]];

      let compared = 0;
      let singles = 0;
      for (const orgId of [ORG, OTHER_ORG]) {
        for (const [from, to] of windows) {
          for (const exclude of exclusions) {
            const label = `org=${orgId} window=${from}..${to} exclude=${exclude?.join(',') ?? '-'}`;
            const expected = reference(orgId, from, to, exclude);
            const actual = store.tagSnapshots({ orgId, from, to }, exclude);
            // Membership, order, and everything not read off one particular
            // row: none of these depend on a tie.
            expect(
              actual.map((s) => [s.tagId, s.label, s.lastSeenAt, s.fixAt, s.readingCount]),
              label,
            ).toEqual(expected.map((r) => [r.tag_id, r.label, r.last_seen_at, r.fix_at, r.reading_count]));
            actual.forEach((s, i) => {
              const r = expected[i]!;
              // Where two readers share the latest round (or the latest fix)
              // the old query took either row; compare only where it had no choice.
              if (orgReadingsAt(orgId, s.tagId, s.lastSeenAt, exclude, false) === 1) {
                expect(
                  [s.batteryMv, s.rssi, s.movementState, s.sourceDeviceImei, s.stillSince],
                  `${label} tag=${s.tagId}`,
                ).toEqual([r.battery_mv, r.rssi, r.movement_state, r.source_device_imei, r.still_since]);
                singles++;
              }
              if (s.fixAt !== null && orgReadingsAt(orgId, s.tagId, s.fixAt, exclude, true) === 1) {
                expect([s.lat, s.lon, s.gpsAgeSeconds], `${label} tag=${s.tagId}`).toEqual([r.lat, r.lon, r.gps_age_s]);
              }
            });
            compared += expected.length;
          }
        }
      }
      // Guards against a fixture that quietly compares empty lists.
      expect(compared).toBeGreaterThan(100);
      expect(singles).toBeGreaterThan(50);
    });
  }
});
