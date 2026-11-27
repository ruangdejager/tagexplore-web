import { createHash, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import type { Config } from '../config.js';
import type { Store } from '../db/index.js';
import type { LiveBus } from '../events/bus.js';
import { parseTtnWebhook, storeTtnUplink } from '../ingest/ttn.js';

export interface TtnApiDeps {
  store: Store;
  config: Config;
  bus?: LiveBus;
}

/** Pulls the token out of an `Authorization: Bearer <token>` header. */
function bearer(header: string | undefined): string | null {
  const match = header?.match(/^Bearer\s+(.+)$/i);
  return match ? (match[1] as string).trim() : null;
}

/** Constant-time compare; hashing first makes the lengths equal. */
function tokenMatches(presented: string, configured: string): boolean {
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(configured).digest();
  return timingSafeEqual(a, b);
}

/**
 * The webhook The Things Stack calls for every uplink of a mapped application:
 *
 *   POST /api/ingest/ttn
 *   Authorization: Bearer <TTN_WEBHOOK_TOKEN>
 *   <TTS v3 uplink message JSON>
 *
 * Unlike the CBOR route, the caller here is a well-behaved HTTP client, so the
 * status codes mean what they say: 2xx for anything stored or deliberately
 * ignored (join accepts, other message types, FPorts other than the report's,
 * repeats) so TTS has no reason to retry it, 4xx for a request that will never
 * succeed as sent, 5xx only for a fault of ours.
 */
export function createTtnApi(deps: TtnApiDeps): Hono {
  const api = new Hono();

  api.post('/ttn', async (c) => {
    const configured = deps.config.ttnWebhookToken;
    // Blank token = feature off: the endpoint does not exist.
    if (!configured) return c.json({ error: 'Not found.' }, 404);

    const token = bearer(c.req.header('authorization'));
    if (!token || !tokenMatches(token, configured)) {
      console.warn('[ttn] rejected: missing or wrong bearer token');
      return c.json({ error: 'Unauthorised.' }, 401);
    }

    const receivedAt = Date.now();
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      console.warn('[ttn] rejected: body is not JSON');
      return c.json({ ok: false, error: 'Body is not JSON.' }, 400);
    }

    const parsed = parseTtnWebhook(body, receivedAt);
    if (parsed.kind === 'ignored') {
      console.info(`[ttn] app=${parsed.applicationId ?? '?'} dev=${parsed.deviceId ?? '?'} ignored: ${parsed.reason}`);
      return c.json({ ok: true, outcome: 'ignored', reason: parsed.reason }, 200);
    }
    if (parsed.kind === 'malformed') {
      console.warn(`[ttn] app=${parsed.applicationId ?? '?'} dev=${parsed.deviceId ?? '?'} malformed: ${parsed.error}`);
      return c.json({ ok: false, outcome: 'malformed', error: parsed.error }, 400);
    }

    const uplink = parsed.uplink;
    const hex = Buffer.from(uplink.payload).toString('hex').toUpperCase();
    const who = `app=${uplink.applicationId} dev=${uplink.deviceId} eui=${uplink.devEui} fcnt=${uplink.fCnt}`;

    let result;
    try {
      result = storeTtnUplink(deps.store, uplink, deps.bus);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[ttn] ${who} store failed: ${message}`);
      return c.json({ ok: false, error: 'Could not store the uplink.' }, 500);
    }

    switch (result.outcome) {
      case 'unknown-application':
        console.warn(`[ttn] ${who} rejected: application "${uplink.applicationId}" is not mapped to an organisation`);
        return c.json(
          {
            ok: false,
            outcome: result.outcome,
            error: `TTN application "${uplink.applicationId}" is not mapped to an organisation. Add it in Admin → LoRaWAN.`,
          },
          422,
        );
      case 'malformed':
        console.warn(`[ttn] ${who} payload=${hex} malformed: ${result.error}`);
        return c.json({ ok: false, outcome: result.outcome, error: result.error }, 400);
      case 'mode-mismatch':
        // A 200: the uplink is fine and resending it changes nothing. It is
        // listed for the organisation instead (mode_mismatches).
        console.warn(`[ttn] ${who} tag=${result.tagId} refused: organisation runs advanced discovery, not basic`);
        return c.json(
          {
            ok: false,
            outcome: result.outcome,
            tagId: result.tagId,
            error: 'This organisation runs advanced (mesh) discovery; basic-mode LoRaWAN uplinks are refused.',
          },
          200,
        );
      default:
        console.info(
          `[ttn] ${who} payload=${hex} rssi=${uplink.bestRssi ?? '-'} gateways=${uplink.gatewayCount} ` +
            `tag=${result.tagId} slot=${new Date(result.bracketAt ?? 0).toISOString()} -> ${result.outcome}`,
        );
        return c.json(
          {
            ok: true,
            outcome: result.outcome,
            tagId: result.tagId,
            bracketAt: result.bracketAt,
            tagCount: result.tagCount ?? null,
          },
          200,
        );
    }
  });

  return api;
}
