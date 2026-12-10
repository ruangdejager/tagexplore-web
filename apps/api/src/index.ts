import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { logger } from 'hono/logger';
import { ensureFoundingAdmin } from './auth/foundingAdmin.js';
import { loadConfig } from './config.js';
import { Store } from './db/index.js';
import { createLiveBus } from './events/bus.js';
import { createScheduler } from './ingest/scheduler.js';
import { createAlertNotifier, resolveVapidKeys } from './push/alertNotifier.js';
import { createAccountApi } from './routes/account.js';
import { createAdminApi } from './routes/admin.js';
import { createApi } from './routes/api.js';
import { createPublicGatewaySource } from './lorawan/publicGateways.js';
import { createAuthApi } from './routes/auth.js';
import { createBotApi, createProvisionApi } from './routes/bot.js';
import { createPushApi } from './routes/push.js';
import { createTagDiscoveryApi } from './routes/tagDiscovery.js';
import { createTtnApi } from './routes/ttn.js';

const config = loadConfig();
const store = new Store(config.dbPath, config.foundingAdminUsername);
// Creates the account on a brand-new database (e.g. a fresh Railway volume);
// a no-op once it already exists, from a signup or an earlier boot.
await ensureFoundingAdmin(store, config.foundingAdminUsername, config.foundingAdminPassword);

// Both are created before the routes, because the push-ingest route holds a
// reference to each: a campaign landing has to signal the browsers watching
// this organisation, and to ask for that reader's position to be re-read.
const bus = createLiveBus();
const scheduler = createScheduler(store, config, bus);
// Server-side alerts for the mobile app's push notifications. It only listens
// to the bus and reads the store; nothing in the web app depends on it.
const notifier = createAlertNotifier({ store, config, bus, keys: resolveVapidKeys(store, config) });

const app = new Hono();

app.use('*', logger());
// Every Store call blocks the one event loop, so a single slow query stalls
// everyone. This names the request (and org) behind it. A live-events stream
// is open by design for minutes, so it is never "slow".
if (config.slowRequestMs > 0) {
  app.use('*', async (c, next) => {
    const started = performance.now();
    await next();
    const ms = Math.round(performance.now() - started);
    if (ms < config.slowRequestMs) return;
    if (c.res.headers.get('Content-Type')?.startsWith('text/event-stream')) return;
    const orgId = (c.get as (key: string) => unknown)('orgId') ?? '-';
    console.warn(`SLOW ${ms}ms ${c.req.method} ${c.req.path}${new URL(c.req.url).search} ${c.res.status} org=${orgId}`);
  });
}
// A snapshot response carries every whitelisted tag's latest reading, and a
// battery response a few hundred points per series — repetitive JSON that
// compresses to a fraction of its size, which matters on a phone in the field.
app.use('*', compress());

// Session cookies only make sense as Secure once the app is actually served
// over HTTPS — forcing it in local dev would mean the browser silently drops
// the cookie and login would appear to do nothing.
const cookieSecure = config.publicBaseUrl.startsWith('https://');

// Unauthenticated on purpose — this is what a platform healthcheck (Railway's
// included) polls before routing traffic to a deploy, and it should never be
// blocked on a session cookie the checker doesn't have.
app.get('/api/health', (c) => c.json({ ok: true }));

app.route('/api/auth', createAuthApi({ store, cookieSecure }));
app.route('/api/account', createAccountApi({ store }));
app.route('/api/admin', createAdminApi({ store, config, bus }));
// The Telegram bot's two surfaces: a per-org read API (bearer bot token) and a
// server-to-server provisioning API (shared BOT_PROVISION_TOKEN). Registered
// before the catch-all `/api` so their paths aren't shadowed by it.
app.route('/api/bot', createBotApi({ store }));
app.route('/api/provision', createProvisionApi({ store, config }));
// Push ingest: a FarmRanger unit POSTs a CBOR tag-discovery campaign to
// /api/v2018-02-04/units/<imei>/tagdiscovery. Registered here for the same
// reason as the two above — the catch-all `/api` below would shadow the path.
// Unauthenticated by necessity: the firmware's POST path sends no headers at
// all, so the IMEI in the path is the only identification there is.
app.route('/api/v2018-02-04/units', createTagDiscoveryApi({ store, config, bus, scheduler }));
// LoRaWAN ingest: The Things Stack's webhook for frtag3 tags reporting over
// TTN. Authed by TTN_WEBHOOK_TOKEN and 404 while that is blank. Before the
// catch-all `/api` for the same reason as the routes above.
app.route('/api/ingest', createTtnApi({ store, config, bus }));
// The mobile app's notification settings and server-side alert list.
app.route('/api/push', createPushApi({ store, notifier }));
app.route(
  '/api',
  createApi({
    store,
    config,
    bus,
    ...(config.publicGatewaysApiBase ? { publicGateways: createPublicGatewaySource(config.publicGatewaysApiBase) } : {}),
  }),
);

// --- Static hosting -------------------------------------------------------
// In development Vite serves the front end and proxies /api here, so this only
// engages for a production build.
// The mobile app (apps/mobile) is a separate build served under /m. It is
// registered before the web app's static files and fallback, which would
// otherwise answer every /m path with the desktop app's index.html.
/** Content-hashed bundles: safe to cache for a year. */
const IMMUTABLE = 'public, max-age=31536000, immutable';
/** A path with a file extension, or under /assets/ — never a client-side route. */
const looksLikeFile = (path: string): boolean => /\/assets\//.test(path) || /\.[a-z0-9]{1,8}$/i.test(path);

const mobileRoot = process.env['MOBILE_ROOT'] ?? resolve(process.cwd(), 'apps/mobile/dist');
const mobileIndexPath = join(mobileRoot, 'index.html');
const hasMobileBuild = existsSync(mobileIndexPath);

if (hasMobileBuild) {
  app.get('/m', (c) => c.redirect('/m/', 301));
  app.use(
    '/m/*',
    serveStatic({
      root: mobileRoot,
      rewriteRequestPath: (path) => path.replace(/^\/m/, ''),
      // The service worker and manifest must never be served stale, or a phone
      // keeps running an old app shell after a deploy.
      onFound: (path, c) => {
        if (/(sw\.js|manifest\.webmanifest|index\.html)$/.test(path)) c.header('Cache-Control', 'no-cache');
        else if (/[\\/]assets[\\/]/.test(path)) c.header('Cache-Control', IMMUTABLE);
      },
    }),
  );
  app.get('/m/*', async (c) => {
    // A missing script or stylesheet is a 404, never the app's HTML: served as
    // HTML, a module script fails to run and the page stays blank (see below).
    if (looksLikeFile(c.req.path)) return c.notFound();
    c.header('Cache-Control', 'no-cache');
    return c.html(await readFile(mobileIndexPath, 'utf8'));
  });
}

const webRoot = config.webRoot ?? resolve(process.cwd(), 'apps/web/dist');
const indexHtmlPath = join(webRoot, 'index.html');
const hasWebBuild = existsSync(indexHtmlPath);

if (hasWebBuild) {
  app.use(
    '*',
    serveStatic({
      root: webRoot,
      // Hashed bundles never change under the same name, so they can be kept
      // for good; index.html must always be re-checked, so a deploy's new
      // bundle names are picked up on the next load.
      onFound: (path, c) => {
        if (/index\.html$/.test(path)) c.header('Cache-Control', 'no-cache');
        else if (/[\\/]assets[\\/]/.test(path)) c.header('Cache-Control', IMMUTABLE);
      },
    }),
  );
  // Single-page app fallback: client routes are not files on disk.
  app.get('*', async (c) => {
    // A request for a file that isn't there — typically a bundle from the
    // previous deploy, asked for by a page loaded just before it — gets a
    // plain 404. Answering it with index.html (200, text/html) made the
    // browser refuse to run it as a script and leave the page black.
    if (c.req.path.startsWith('/api/') || looksLikeFile(c.req.path)) return c.notFound();
    c.header('Cache-Control', 'no-cache');
    return c.html(await readFile(indexHtmlPath, 'utf8'));
  });
} else {
  app.get('/', (c) =>
    c.text(
      'FarmRanger Tags API is running.\n\n' +
        'No web build found — run `npm run dev` and open http://localhost:5173,\n' +
        'or `npm run build` to produce one this server can host.\n',
    ),
  );
}

scheduler.start();
notifier.start();

const pruneTimer = setInterval(() => {
  try {
    store.prune();
  } catch (err) {
    console.error('Prune failed:', err);
  }
}, 3_600_000);
pruneTimer.unref();

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`FarmRanger Tags API listening on http://localhost:${info.port}`);
  console.log(`  data:      ${config.dataDir}`);
  console.log(`  web build: ${hasWebBuild ? webRoot : '(none — use the Vite dev server)'}`);
  console.log(`  mobile build: ${hasMobileBuild ? `${mobileRoot} (at /m/)` : '(none — use the mobile Vite dev server)'}`);
  console.log(`  settings API: ${config.settingsApiToken ? 'configured' : 'not configured (devices keep their stored schedule)'}`);
  console.log(`  bot provisioning: ${config.botProvisionToken ? 'enabled' : 'disabled (BOT_PROVISION_TOKEN unset)'}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    console.log(`\n${signal} received, shutting down.`);
    scheduler.stop();
    notifier.stop();
    server.close(() => {
      store.close();
      process.exit(0);
    });
  });
}
