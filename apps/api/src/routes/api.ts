import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { parseTagIdList } from '@tagexplore/core';
import { currentUser } from '../auth/session.js';
import type { Config } from '../config.js';
import type { Store, UserRow } from '../db/index.js';
import { resolveDevicePosition } from '../devices/position.js';
import type { LiveBus, LiveEvent } from '../events/bus.js';
import { PUBLIC_GATEWAY_MAX_RADIUS_M, type PublicGatewaySource } from '../lorawan/publicGateways.js';
import { effectiveIngestMode } from '../ingest/scheduler.js';

export interface ApiDeps {
  store: Store;
  config: Config;
  bus: LiveBus;
  /** Public LoRaWAN gateway locations; absent, `/public-gateways` is off. */
  publicGateways?: PublicGatewaySource;
}

/**
 * Identifies this process to a reconnecting client. A reconnect that finds a
 * different value reconnected across a restart or a deploy, and has to assume
 * it missed something — see `useLiveEvents`.
 */
const SERVER_STARTED_AT = Date.now();

const DEFAULT_WINDOW_HOURS = 72;
/** How long a live `/snapshots` answer is reused for — long enough to absorb every screen refetching at once. */
const SNAPSHOT_CACHE_MS = 10_000;
const MAX_WINDOW_DAYS = 365;
/**
 * Roughly one point per two pixels on a wide chart. Past this, more points buy
 * nothing visible and cost real bytes — so readings are averaged into buckets
 * whose width is derived from the requested range.
 */
const TARGET_CHART_POINTS = 400;

type Env = { Variables: { user: UserRow; orgId: string } };

interface Window {
  from: number;
  to: number;
}

/**
 * Resolves `from`/`to`/`hours` query parameters into an absolute window.
 * `hours` is the convenience form the map uses; explicit epoch milliseconds are
 * what the battery-trend range picker sends.
 */
function readWindow(query: Record<string, string | undefined>, nowMs: number): Window | { error: string } {
  const to = query['to'] ? Number(query['to']) : nowMs;
  if (!Number.isFinite(to)) return { error: '`to` must be epoch milliseconds.' };

  let from: number;
  if (query['from']) {
    from = Number(query['from']);
    if (!Number.isFinite(from)) return { error: '`from` must be epoch milliseconds.' };
  } else {
    const hours = Number(query['hours'] ?? DEFAULT_WINDOW_HOURS);
    if (!Number.isFinite(hours) || hours <= 0) return { error: '`hours` must be a positive number.' };
    from = to - hours * 3_600_000;
  }

  if (from >= to) return { error: '`from` must be before `to`.' };
  if (to - from > MAX_WINDOW_DAYS * 86_400_000) return { error: `Range is capped at ${MAX_WINDOW_DAYS} days.` };
  return { from, to };
}

/**
 * `excludeDevices=imei1,imei2` drops those devices' readings from a query — a
 * device switched off in the main list. Absent or empty means no filter at
 * all (every device kept).
 */
function parseExcludeDeviceImeis(query: Record<string, string | undefined>): string[] | undefined {
  const raw = query['excludeDevices'];
  if (!raw) return undefined;
  const ids = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return ids.length ? ids : undefined;
}

export function bucketMinutesFor(from: number, to: number, floorMinutes: number): number {
  const rangeMinutes = (to - from) / 60_000;
  return Math.max(floorMinutes, Math.ceil(rangeMinutes / TARGET_CHART_POINTS));
}

export function createApi(deps: ApiDeps): Hono<Env> {
  const api = new Hono<Env>();

  // See `/snapshots`. Cleared for an org as soon as anything that changes its
  // snapshots is announced; the short lifetime covers whatever isn't.
  const snapshotCache = new Map<string, { at: number; body: unknown }>();
  deps.bus.subscribeAll((event) => {
    if (event.type !== 'readings' && event.type !== 'tags') return;
    for (const key of snapshotCache.keys()) if (key.startsWith(`${event.orgId}|`)) snapshotCache.delete(key);
  });

  /**
   * Everything below is organisation-scoped. A normal user may belong to
   * several organisations and picks one via `?orgId=`, but only from among
   * their own memberships; an admin may pass any organisation's id at all,
   * which is what makes "check what this client actually sees" possible
   * without a second login.
   */
  api.use('*', async (c, next) => {
    const user = currentUser(c, deps.store);
    if (!user) return c.json({ error: 'Log in first.' }, 401);

    const requested = c.req.query('orgId');
    const isAdmin = user.role === 'admin';
    let orgId: string | null;

    if (isAdmin) {
      if (requested && !deps.store.getOrg(requested)) return c.json({ error: 'No organisation with that id.' }, 404);
      orgId = requested ?? null;
    } else {
      const memberships = deps.store.listOrgsForUser(user.id);
      if (requested) {
        if (!memberships.some((o) => o.id === requested)) {
          return c.json({ error: 'You are not a member of that organisation.' }, 403);
        }
        orgId = requested;
      } else {
        // No explicit pick — default to the first organisation this account belongs to.
        orgId = memberships[0]?.id ?? null;
      }
    }

    if (!orgId) {
      return c.json({ error: 'Your account is not in an organisation yet — an admin needs to add you to one.' }, 403);
    }

    c.set('user', user);
    c.set('orgId', orgId);
    await next();
  });

  /** The organisation's whitelisted tags — the toggle list for the trend view. */
  api.get('/tags', (c) => c.json({ tags: deps.store.listOrgTags(c.get('orgId')) }));

  /**
   * Switches one tag off, or back on, for the whole organisation.
   *
   * Open to any member rather than admins only, on purpose: switching a tag
   * off records that it is known to be inactive, and the person who notices a
   * dead tag in the field is rarely the person with the admin password. It is
   * also trivially reversible and plainly attributed in the UI, which is what
   * makes that safe.
   */
  api.patch('/tags/:tagId', async (c) => {
    const orgId = c.get('orgId');
    const tagId = c.req.param('tagId').toUpperCase();
    if (!deps.store.listOrgTags(orgId).some((t) => t.tagId === tagId)) {
      return c.json({ error: 'That tag is not on this organisation’s list.' }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (typeof body['hidden'] !== 'boolean') return c.json({ error: '`hidden` must be true or false.' }, 400);

    deps.store.setOrgTagHidden(orgId, tagId, body['hidden']);
    // Everyone looking at this org has to see the new count, not just whoever
    // clicked — which is the entire reason this moved off a user preference.
    deps.bus.publish({ type: 'tags', orgId, imei: '', at: Date.now() });
    return c.json({ tags: deps.store.listOrgTags(orgId) });
  });

  /**
   * Latest state of every whitelisted tag heard in the window: the map and the sidebar.
   *
   * The live form (no `to`) is cached briefly per org and query. Both apps ask
   * for a year-long window, which is a heavy synchronous query, and every open
   * screen asks at once whenever a round lands or the server restarts — run
   * one per screen and the whole server, static files included, stalls behind
   * them. New readings or a tag switched on or off clear the org's entries.
   */
  api.get('/snapshots', (c) => {
    const query = c.req.query();
    const window = readWindow(query, Date.now());
    if ('error' in window) return c.json({ error: window.error }, 400);

    const orgId = c.get('orgId');
    const excludeDeviceImeis = parseExcludeDeviceImeis(query);
    const cacheKey =
      query['to'] === undefined && query['from'] === undefined
        ? `${orgId}|${query['hours'] ?? ''}|${[...(excludeDeviceImeis ?? [])].sort().join(',')}`
        : null;
    const cached = cacheKey ? snapshotCache.get(cacheKey) : undefined;
    if (cached && Date.now() - cached.at < SNAPSHOT_CACHE_MS) return c.json(cached.body);

    const body = {
      from: window.from,
      to: window.to,
      snapshots: deps.store.tagSnapshots({ orgId, ...window }, excludeDeviceImeis),
      links: deps.store.linkReadings({ orgId, ...window }, excludeDeviceImeis),
    };
    if (cacheKey) snapshotCache.set(cacheKey, { at: Date.now(), body });
    return c.json(body);
  });

  /**
   * What browsing recent count-history rounds needs, in one go: every tag's
   * state as of `hours` ago, plus every reading since. The apps roll that
   * forward to any round in between (`snapshotsAt` in core) instead of asking
   * for a year-long snapshot per click.
   */
  api.get('/snapshot-history', (c) => {
    const query = c.req.query();
    const hours = Number(query['hours'] ?? 72);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 7) return c.json({ error: '`hours` must be between 0 and 168.' }, 400);
    const orgId = c.get('orgId');
    const excludeDeviceImeis = parseExcludeDeviceImeis(query);
    const now = Date.now();
    const from = now - hours * 3_600_000;
    // A round's bracket can be rounded a little into the future.
    const to = now + 3_600_000;
    const base = deps.store.tagSnapshots({ orgId, from: from - 364 * 86_400_000, to: from }, excludeDeviceImeis);
    const readings = deps.store.historyReadings({ orgId, from, to }, excludeDeviceImeis);
    const labels = Object.fromEntries(deps.store.listOrgTags(orgId).map((t) => [t.tagId, t.label]));
    return c.json({ from, to: now, base, readings, labels });
  });

  /** Raw GPS fixes in the window, for the density heatmap — not collapsed to one-per-tag like `/snapshots`. */
  api.get('/positions', (c) => {
    const window = readWindow(c.req.query(), Date.now());
    if ('error' in window) return c.json({ error: window.error }, 400);

    return c.json({
      from: window.from,
      to: window.to,
      points: deps.store.gpsPoints({ orgId: c.get('orgId'), ...window }),
    });
  });

  /**
   * Per-tag GPS fixes in the window, for the movement map's replay. `tags`
   * works the same as `/battery`'s: only the toggled-on tags are sent, and
   * an empty selection falls back to the whole whitelist.
   */
  api.get('/tag-positions', (c) => {
    const orgId = c.get('orgId');
    const window = readWindow(c.req.query(), Date.now());
    if ('error' in window) return c.json({ error: window.error }, 400);

    const requested = c.req.query('tags');
    const { ids, invalid } = parseTagIdList(requested ?? '');
    if (requested && ids.length === 0) {
      return c.json({ error: invalid.length ? `Not tag IDs: ${invalid.join(', ')}` : 'No tag IDs given.' }, 400);
    }
    const tagIds = ids.length ? ids : deps.store.listOrgTags(orgId).map((t) => t.tagId);

    return c.json({
      from: window.from,
      to: window.to,
      points: deps.store.tagPositions({ orgId, ...window }, tagIds),
    });
  });

  /**
   * Per-round unique-tag counts, newest first — the count panel's "latest"
   * figure and its history list. `before` (epoch ms) pages back: only rounds
   * strictly older than it, so the list can scroll all the way to the first.
   */
  api.get('/discovery-counts', (c) => {
    const limit = Math.min(1000, Number(c.req.query('limit') ?? 200) || 200);
    const beforeRaw = c.req.query('before');
    const before = beforeRaw === undefined ? undefined : Number(beforeRaw);
    if (before !== undefined && !Number.isFinite(before)) {
      return c.json({ error: '`before` must be epoch milliseconds.' }, 400);
    }
    return c.json({
      counts: deps.store.listDiscoveryCounts(c.get('orgId'), limit, parseExcludeDeviceImeis(c.req.query()), before),
    });
  });

  /**
   * Everything stored behind one row of that count history: each reader's own
   * round, the CBOR receipt where the round was pushed rather than scraped, and
   * every individual reading uncollapsed.
   *
   * `dev` and `admin` only. It is a diagnostic view of how the data arrived —
   * raw column values, ingest path, byte counts — and it deliberately shows
   * readings for tags outside the organisation's whitelist, which a client has
   * no business seeing and no use for.
   */
  api.get('/discovery-detail', (c) => {
    const role = c.get('user').role;
    if (role !== 'admin' && role !== 'dev') return c.json({ error: 'Not available for your account.' }, 403);

    const at = Number(c.req.query('at'));
    if (!Number.isFinite(at)) return c.json({ error: '`at` must be epoch milliseconds.' }, 400);

    return c.json(deps.store.discoveryDetail(c.get('orgId'), at, parseExcludeDeviceImeis(c.req.query())));
  });

  /**
   * Battery over time. `tags` selects which series to return — the client sends
   * only the tags whose toggle is on, so switching one off costs nothing to draw
   * and nothing to transfer.
   */
  api.get('/battery', (c) => {
    const orgId = c.get('orgId');
    const window = readWindow(c.req.query(), Date.now());
    if ('error' in window) return c.json({ error: window.error }, 400);

    const requested = c.req.query('tags');
    const { ids, invalid } = parseTagIdList(requested ?? '');
    if (requested && ids.length === 0) {
      return c.json({ error: invalid.length ? `Not tag IDs: ${invalid.join(', ')}` : 'No tag IDs given.' }, 400);
    }
    // No selection means the whole whitelist, which is the useful default the
    // first time the view is opened.
    const tagIds = ids.length ? ids : deps.store.listOrgTags(orgId).map((t) => t.tagId);

    const bucketMinutes = bucketMinutesFor(window.from, window.to, deps.config.bracketMinutes);
    return c.json({
      from: window.from,
      to: window.to,
      bucketMinutes,
      series: deps.store.batterySeries({ orgId, ...window }, tagIds, bucketMinutes),
    });
  });

  /**
   * The organisation's readers, so the tag card can name the device that heard
   * a tag.
   *
   * Every row goes through `resolveDevicePosition`, with or without `at`: a
   * reader's cached fix has to be judged against a discovery before it can be
   * shown as that discovery's position, and "live" is just the reader's own
   * newest round rather than a different rule. `at` (epoch ms) picks a past
   * round instead — that round's own purple marker, not today's.
   */
  api.get('/devices', (c) => {
    const atRaw = c.req.query('at');
    let at: number | null = null;
    if (atRaw !== undefined) {
      at = Number(atRaw);
      if (!Number.isFinite(at)) return c.json({ error: '`at` must be epoch milliseconds.' }, 400);
    }

    const nowMs = Date.now();
    const pushGraceMs = deps.config.pushGraceMinutes * 60_000;
    const devices = deps.store
      .listDevices(c.get('orgId'))
      .map((d) => resolveDevicePosition(deps.store, deps.config, d, at))
      .map((d) => ({ ...d, effectiveIngestMode: effectiveIngestMode(d, d.lastPushAt, nowMs, pushGraceMs) }));

    // A non-admin has no business seeing ingest error strings; the label, IMEI
    // and whether it is active are enough to make sense of the map.
    if (c.get('user').role === 'admin') return c.json({ devices });
    return c.json({
      devices: devices.map((d) => ({ ...d, lastIngestStatus: d.lastIngestStatus?.startsWith('error') ? 'error' : d.lastIngestStatus })),
    });
  });

  /**
   * Alert episodes the server has recorded — `status=active` for the ones
   * still open, `status=past` for the ones that have cleared (newest cleared
   * first), `all` for both. `before` pages back.
   */
  api.get('/alert-history', (c) => {
    const statusParam = c.req.query('status');
    const status = statusParam === 'active' || statusParam === 'past' ? statusParam : 'all';
    const limit = Number(c.req.query('limit') ?? 100);
    const before = c.req.query('before') ? Number(c.req.query('before')) : undefined;
    if (!Number.isFinite(limit) || (before !== undefined && !Number.isFinite(before))) {
      return c.json({ error: '`limit` and `before` must be numbers.' }, 400);
    }
    return c.json({ alerts: deps.store.listAlertHistory(c.get('orgId'), { status, limit, before }) });
  });

  /** Geofence boundaries for the org's readers — read off the events API, not the discovery logs. */
  api.get('/geofences', (c) => c.json({ geofences: deps.store.listGeofences(c.get('orgId')) }));

  /**
   * The organisation's discovery mode, and everything allocated to it that
   * reported in the other mode and was refused for it.
   */
  api.get('/discovery-mode', (c) => {
    const orgId = c.get('orgId');
    return c.json({
      mode: deps.store.getOrgDiscoveryMode(orgId),
      mismatches: deps.store.listModeMismatches(orgId),
      lorawan: deps.store.isLoRaWanOrg(orgId),
      // Tags reporting over TTN one uplink at a time, rather than in shared
      // discovery rounds: the apps list their uplinks ungrouped and draw link
      // view to the gateways.
      ttn: deps.store.hasTtnApplication(orgId),
      publicGateways: deps.publicGateways !== undefined && deps.store.isLoRaWanOrg(orgId),
    });
  });

  /**
   * Public LoRaWAN gateways within `radius` metres of `lat`,`lon` — the area
   * the map is showing. Only for an organisation whose tags use LoRaWAN; the
   * search goes out to Packet Broker (see `lorawan/publicGateways.ts`).
   */
  api.get('/public-gateways', async (c) => {
    if (!deps.publicGateways) return c.json({ error: 'Public gateways are switched off.' }, 404);
    if (!deps.store.isLoRaWanOrg(c.get('orgId'))) {
      return c.json({ error: 'Public gateways are shown for LoRaWAN organisations only.' }, 403);
    }
    const lat = Number(c.req.query('lat'));
    const lon = Number(c.req.query('lon'));
    const radius = Number(c.req.query('radius'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      return c.json({ error: '`lat` and `lon` must be a position in decimal degrees.' }, 400);
    }
    if (!Number.isFinite(radius) || radius <= 0 || radius > PUBLIC_GATEWAY_MAX_RADIUS_M) {
      return c.json({ error: `\`radius\` must be between 0 and ${PUBLIC_GATEWAY_MAX_RADIUS_M} metres.` }, 400);
    }
    try {
      return c.json(await deps.publicGateways.near(lat, lon, radius));
    } catch (err) {
      console.warn('[public-gateways] lookup failed:', err instanceof Error ? err.message : err);
      return c.json({ error: 'The public gateway map could not be reached.' }, 502);
    }
  });

  /**
   * LoRaWAN gateways that heard this organisation's tags in the last `days`
   * (default 7, at most 90) — the base stations basic-mode data came in through.
   */
  api.get('/gateways', (c) => {
    const days = Number(c.req.query('days') ?? 7);
    if (!Number.isFinite(days) || days <= 0) return c.json({ error: '`days` must be a positive number.' }, 400);
    const since = Date.now() - Math.min(days, 90) * 86_400_000;
    return c.json({ gateways: deps.store.listOrgGateways(c.get('orgId'), since) });
  });

  /** The gateways that heard one tag's newest LoRaWAN uplink. Empty for a tag that never used LoRaWAN. */
  api.get('/tag-gateways', (c) => {
    const tagId = c.req.query('tagId');
    if (!tagId) return c.json({ error: '`tagId` is required.' }, 400);
    return c.json({ receptions: deps.store.listTagGatewayReceptions(c.get('orgId'), tagId.toUpperCase()) });
  });

  /**
   * For each tag, the gateways that heard its newest uplink in the week up to
   * `at` (epoch ms, default now) — link view's lines in a LoRaWAN organisation.
   */
  api.get('/tag-gateway-links', (c) => {
    const atRaw = c.req.query('at');
    const at = atRaw === undefined ? Date.now() : Number(atRaw);
    if (!Number.isFinite(at)) return c.json({ error: '`at` must be epoch milliseconds.' }, 400);
    return c.json({ links: deps.store.listTagGatewayLinks(c.get('orgId'), at - 7 * 86_400_000, at) });
  });

  /**
   * The organisation's LoRaWAN uplinks one by one, newest first — the count
   * history of an organisation whose tags report on their own schedule.
   * `before` (epoch ms, a `receivedAt`) pages back.
   */
  api.get('/lorawan-uplinks', (c) => {
    const limit = Math.min(500, Number(c.req.query('limit') ?? 50) || 50);
    const beforeRaw = c.req.query('before');
    const before = beforeRaw === undefined ? undefined : Number(beforeRaw);
    if (before !== undefined && !Number.isFinite(before)) {
      return c.json({ error: '`before` must be epoch milliseconds.' }, 400);
    }
    return c.json({ uplinks: deps.store.listLoRaWanUplinks(c.get('orgId'), limit, before) });
  });

  /**
   * The live stream that replaced the Refresh button.
   *
   * It sits under the same org-scoping middleware as every other route here,
   * so it needs no auth of its own: no session is a 401, someone else's
   * organisation a 403, and an admin's `?orgId=` override works exactly as it
   * does on `/snapshots`.
   *
   * Each frame is a *signal*, never data — "this organisation has something
   * new" — and the client answers it by re-fetching through the ordinary
   * endpoints, which re-apply the whitelist and the device exclusions. That is
   * deliberate: one serialisation path, one place where filtering happens.
   *
   * The global `compress()` in `index.ts` leaves this alone — hono excludes
   * `text/event-stream` from its compressible types. If that ever stops being
   * true the stream will silently buffer and every frame will arrive late, in
   * a batch, which is a miserable thing to debug from the symptom.
   */
  api.get('/events', (c) => {
    const orgId = c.get('orgId');
    if (deps.bus.subscriberCount(orgId) >= deps.config.liveMaxSubscribersPerOrg) {
      return c.json({ error: 'Too many live connections for this organisation.' }, 503);
    }

    // `streamSSE` sets Content-Type, Cache-Control and Connection itself, and
    // does it after this point — so only the one it doesn't know about is set
    // here. It tells an nginx-family proxy (Railway's edge among them) not to
    // buffer the response, which would otherwise hold every frame back until
    // the stream ends.
    c.header('X-Accel-Buffering', 'no');

    return streamSSE(c, async (stream) => {
      // `publish` is synchronous and called from inside ingest transactions,
      // while `writeSSE` is async — so the listener never awaits. Writes are
      // queued onto a promise tail instead, which also keeps them in order.
      let tail: Promise<void> = Promise.resolve();
      const queue = (write: () => Promise<void>): void => {
        tail = tail.then(write).catch(() => {
          // A dead connection fails every subsequent write; `onAbort` is what
          // actually cleans up, so there is nothing useful to do here.
        });
      };

      const unsubscribe = deps.bus.subscribe(orgId, (event: LiveEvent) => {
        queue(() => stream.writeSSE({ event: event.type, data: JSON.stringify(event) }));
      });

      // Comment frames: they keep an idle-timeout proxy from closing the
      // connection, and give the client something to measure silence against.
      const heartbeat = setInterval(() => {
        queue(async () => {
          await stream.write(': ping\n\n');
        });
      }, deps.config.liveHeartbeatSeconds * 1000);

      const cleanup = (): void => {
        clearInterval(heartbeat);
        unsubscribe();
      };
      stream.onAbort(cleanup);

      try {
        await stream.writeSSE({
          event: 'hello',
          data: JSON.stringify({
            orgId,
            serverStartedAt: SERVER_STARTED_AT,
            heartbeatSeconds: deps.config.liveHeartbeatSeconds,
          }),
        });
        // Nothing to do but stay open — every later frame is written by the
        // subscription or the heartbeat above.
        await new Promise<void>((resolve) => stream.onAbort(resolve));
      } finally {
        cleanup();
      }
    });
  });

  return api;
}
