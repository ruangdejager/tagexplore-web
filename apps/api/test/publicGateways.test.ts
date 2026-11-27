import { describe, expect, it, vi } from 'vitest';
import { createPublicGatewaySource, snapQuery, toPublicGateway } from '../src/lorawan/publicGateways.js';

/** Two gateways the way the Mapper API lists them, one without a public location. */
const MAPPER_BODY = [
  {
    netID: '000013',
    tenantID: 'ttn',
    id: 'eui-b827ebfffe000001',
    eui: 'b827ebfffe000001',
    clusterID: 'eu1.cloud.thethings.network',
    updatedAt: '2026-11-20T10:00:00Z',
    location: { latitude: -28.33, longitude: 26.74, altitude: 1250, accuracy: 5 },
    antennaPlacement: 'OUTDOOR',
    antennaCount: 1,
    online: true,
  },
  { netID: '000013', tenantID: 'ttn', id: 'hidden-gw', online: true },
];

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('toPublicGateway', () => {
  it('maps a Mapper API gateway', () => {
    expect(toPublicGateway(MAPPER_BODY[0])).toEqual({
      id: 'eui-b827ebfffe000001',
      eui: 'B827EBFFFE000001',
      netId: '000013',
      tenantId: 'ttn',
      lat: -28.33,
      lon: 26.74,
      altitude: 1250,
      online: true,
      antennaPlacement: 'OUTDOOR',
      updatedAt: Date.parse('2026-11-20T10:00:00Z'),
    });
  });

  it('drops a gateway with no location, or the (0, 0) placeholder', () => {
    expect(toPublicGateway(MAPPER_BODY[1])).toBeNull();
    expect(toPublicGateway({ id: 'x', location: { latitude: 0, longitude: 0 } })).toBeNull();
  });
});

describe('snapQuery', () => {
  it('rounds the radius up to a step and covers the asked circle', () => {
    const q = snapQuery(-28.3312, 26.7441, 7_000);
    expect(q.radiusM).toBe(12_500);
    // The snapped centre is within a quarter-step grid of the asked one.
    expect(Math.abs(q.lat - -28.3312)).toBeLessThan(10_000 / 4 / 111_000);
  });

  it('gives a slightly moved map the same cell', () => {
    expect(snapQuery(-28.3312, 26.7441, 20_000)).toEqual(snapQuery(-28.3315, 26.7448, 21_000));
  });
});

describe('createPublicGatewaySource', () => {
  it('asks for online gateways within the snapped circle and caches the answer', async () => {
    const fetchImpl = vi.fn(async () => okResponse(MAPPER_BODY));
    const source = createPublicGatewaySource('https://mapper.example/api/v2/', fetchImpl as unknown as typeof fetch);

    const first = await source.near(-28.33, 26.74, 20_000);
    await source.near(-28.3301, 26.7402, 20_000);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const url = new URL((fetchImpl.mock.calls[0] as unknown as [string])[0]);
    expect(url.origin + url.pathname).toBe('https://mapper.example/api/v2/gateways');
    expect(url.searchParams.get('online')).toBe('true');
    expect(url.searchParams.get('distanceWithin[distance]')).toBe('31250');
    expect(first.gateways.map((g) => g.id)).toEqual(['eui-b827ebfffe000001']);
    expect(first.truncated).toBe(false);
  });

  it('does not cache a failure', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('down', { status: 503 }))
      .mockResolvedValueOnce(okResponse(MAPPER_BODY));
    const source = createPublicGatewaySource('https://mapper.example/api/v2', fetchImpl as unknown as typeof fetch);

    await expect(source.near(-28.33, 26.74, 20_000)).rejects.toThrow('HTTP 503');
    await expect(source.near(-28.33, 26.74, 20_000)).resolves.toMatchObject({ gateways: [expect.anything()] });
  });
});
