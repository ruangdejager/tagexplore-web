/**
 * Public LoRaWAN gateways near a point, from Packet Broker's Mapper API — the
 * same source The Things Network's own gateway map is drawn from. It lists the
 * gateways of every network peered through Packet Broker (TTN community,
 * The Things Industries tenants and others) whose owners made their location
 * public. No key is needed.
 *
 *   GET <base>/gateways?distanceWithin[latitude]=…&distanceWithin[longitude]=…
 *                      &distanceWithin[distance]=<metres>&online=true
 *
 * The browser asks for whatever area the map is showing, so requests are
 * snapped to a grid (centre and radius) and cached: panning around one farm
 * reuses one upstream call instead of making one per drag, and two people
 * looking at the same area share it.
 */

import type { PublicGateway } from '@tagexplore/core';

/** Larger than any farm; beyond it the map is zoomed out too far to be useful. */
export const PUBLIC_GATEWAY_MAX_RADIUS_M = 200_000;
/** Radius buckets a request is rounded up to, so nearby zoom levels share a cache entry. */
const RADIUS_STEPS_M = [5_000, 10_000, 25_000, 50_000, 100_000, PUBLIC_GATEWAY_MAX_RADIUS_M];
/** More than any real area holds once filtered to online gateways; a safety cap on the response. */
const LIMIT = 1_000;
const CACHE_MS = 15 * 60_000;
const CACHE_MAX_ENTRIES = 300;
const TIMEOUT_MS = 15_000;

export interface PublicGatewayResult {
  gateways: PublicGateway[];
  /** The area actually searched, after snapping. */
  center: { lat: number; lon: number };
  radiusM: number;
  truncated: boolean;
}

/** Snaps a request to its cache cell: radius up to the next step, centre to a grid a fraction of that. */
export function snapQuery(lat: number, lon: number, radiusM: number): { lat: number; lon: number; radiusM: number } {
  const step = RADIUS_STEPS_M.find((r) => r >= radiusM) ?? PUBLIC_GATEWAY_MAX_RADIUS_M;
  // A grid of a quarter of the radius, in degrees of latitude (~111 km each):
  // the snapped circle is grown by that much so it still covers the asked one.
  const gridDeg = step / 4 / 111_000;
  const snap = (v: number): number => Math.round(v / gridDeg) * gridDeg;
  return {
    lat: Number(snap(lat).toFixed(5)),
    lon: Number(snap(lon).toFixed(5)),
    radiusM: Math.min(Math.round(step * 1.25), Math.round(PUBLIC_GATEWAY_MAX_RADIUS_M * 1.25)),
  };
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** One Mapper API gateway, or null for one with no usable location. */
export function toPublicGateway(raw: unknown): PublicGateway | null {
  if (!raw || typeof raw !== 'object') return null;
  const g = raw as Record<string, unknown>;
  const loc = g['location'] && typeof g['location'] === 'object' ? (g['location'] as Record<string, unknown>) : null;
  const lat = num(loc?.['latitude']);
  const lon = num(loc?.['longitude']);
  if (lat === null || lon === null || (lat === 0 && lon === 0) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const id = typeof g['id'] === 'string' ? g['id'] : null;
  if (!id) return null;
  const str = (k: string): string | null => (typeof g[k] === 'string' && g[k] !== '' ? (g[k] as string) : null);
  const placement = str('antennaPlacement');
  return {
    id,
    eui: str('eui')?.toUpperCase() ?? null,
    netId: str('netID'),
    tenantId: str('tenantID'),
    lat,
    lon,
    altitude: num(loc?.['altitude']),
    online: g['online'] === true,
    antennaPlacement: placement === 'INDOOR' || placement === 'OUTDOOR' ? placement : null,
    updatedAt: typeof g['updatedAt'] === 'string' ? Date.parse(g['updatedAt']) || null : null,
  };
}

export interface PublicGatewaySource {
  near(lat: number, lon: number, radiusM: number): Promise<PublicGatewayResult>;
}

/** The cached Mapper API client. `fetchImpl` is for tests. */
export function createPublicGatewaySource(baseUrl: string, fetchImpl: typeof fetch = fetch): PublicGatewaySource {
  const base = baseUrl.replace(/\/+$/, '');
  const cache = new Map<string, { at: number; value: Promise<PublicGatewayResult> }>();

  async function load(lat: number, lon: number, radiusM: number): Promise<PublicGatewayResult> {
    const params = new URLSearchParams({
      'distanceWithin[latitude]': String(lat),
      'distanceWithin[longitude]': String(lon),
      'distanceWithin[distance]': String(radiusM),
      online: 'true',
      limit: String(LIMIT),
    });
    const res = await fetchImpl(`${base}/gateways?${params.toString()}`, {
      headers: { accept: 'application/json', 'user-agent': 'farmranger-tags' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Packet Broker Mapper API returned HTTP ${res.status}.`);
    const body = (await res.json()) as unknown;
    if (!Array.isArray(body)) throw new Error('Packet Broker Mapper API returned something other than a list.');
    const gateways = body.map(toPublicGateway).filter((g): g is PublicGateway => g !== null);
    return { gateways, center: { lat, lon }, radiusM, truncated: body.length >= LIMIT };
  }

  return {
    near(lat, lon, radiusM) {
      const q = snapQuery(lat, lon, radiusM);
      const key = `${q.lat},${q.lon},${q.radiusM}`;
      const now = Date.now();
      const hit = cache.get(key);
      if (hit && now - hit.at < CACHE_MS) return hit.value;

      // The promise itself is cached, so a burst of identical requests shares
      // one upstream call; a failure is dropped so the next request retries.
      const value = load(q.lat, q.lon, q.radiusM);
      value.catch(() => cache.delete(key));
      cache.set(key, { at: now, value });
      if (cache.size > CACHE_MAX_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      return value;
    },
  };
}
