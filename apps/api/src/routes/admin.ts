import { Hono } from 'hono';
import { nanoid } from 'nanoid';
import { normalizeTagId, parseTagIdList, type DiscoveryMode, type IngestMode, type UserRole } from '@tagexplore/core';
import { hashPassword } from '../auth/password.js';
import { currentUser } from '../auth/session.js';
import type { Config } from '../config.js';
import type { Store } from '../db/index.js';
import type { LiveBus } from '../events/bus.js';
import { explainCandidates, inferDeviceIdentities } from '../infer/identity.js';
import { refreshDeviceFully } from '../ingest/ingest.js';
import { effectiveIngestMode } from '../ingest/scheduler.js';
import { isTtnDevice, TTN_APPLICATION_ID_PATTERN, ttnDeviceImei } from '../ingest/ttn.js';
import { MIN_PASSWORD_LENGTH, USERNAME_PATTERN } from './auth.js';

export interface AdminDeps {
  store: Store;
  config: Config;
  bus?: LiveBus;
}

const VALID_ROLES: readonly UserRole[] = ['client', 'dev', 'admin'];
const VALID_INGEST_MODES: readonly IngestMode[] = ['auto', 'push', 'scrape'];
/** An IMEI is 15 digits; anything else is a typo, not a device. */
const IMEI_PATTERN = /^\d{14,16}$/;
/**
 * A radio or carried-tag id is hex: 1-4 digits for a legacy (frtag2) id, or a
 * wide 32-bit frtag3 id, stored as 8 digits (5-7 are zero-padded) — the forms
 * every ingest path stores tag ids in. See `normalizeTagId` in core.
 */
const HEX_ID_PATTERN = /^[0-9A-F]+$/;
const UNCLAIMED_WINDOW_MS = 30 * 86_400_000;

/**
 * What an edit to one of the learned identities is asking for.
 *
 * Three of these are states the field can end up in, and the two null ones are
 * the reason this is not simply `string | null`: "nobody has worked it out
 * yet" and "there is no such id" look identical in the column but must behave
 * oppositely, one inviting the inference in and the other shutting it out.
 */
type IdentityEdit =
  | { kind: 'clear' }
  | { kind: 'none' }
  | { kind: 'set'; value: string }
  | { kind: 'error'; error: string };

/**
 * Reads a manually-entered identity value off a request body. `undefined` for
 * an absent field (leave it alone), `clear` for an empty string (hand the
 * field back to the inference), `none` for JSON `null` (the admin is stating
 * that this reader has no such id), or the normalised value.
 */
function readIdentityValue(raw: unknown): IdentityEdit | undefined {
  if (raw === null) return { kind: 'none' };
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toUpperCase();
  if (trimmed === '') return { kind: 'clear' };
  const id = HEX_ID_PATTERN.test(trimmed) ? normalizeTagId(trimmed) : null;
  if (id === null) return { kind: 'error', error: `"${trimmed}" is not a 1-4 or 8 digit hex id.` };
  return { kind: 'set', value: id };
}

/** Applies one such edit through the store's setter for that field. */
function applyIdentityEdit(edit: IdentityEdit | undefined, set: (value: string | null, latched: boolean) => void): void {
  if (edit === undefined || edit.kind === 'error') return;
  if (edit.kind === 'set') set(edit.value, true);
  else set(null, edit.kind === 'none');
}

type Env = { Variables: { userId: string } };

export function createAdminApi(deps: AdminDeps): Hono<Env> {
  const api = new Hono<Env>();

  // Every route here needs an actual admin, not just a logged-in user —
  // checked once, centrally, rather than repeated per handler.
  api.use('*', async (c, next) => {
    const user = currentUser(c, deps.store);
    if (!user || user.role !== 'admin') return c.json({ error: 'Admin only.' }, 403);
    c.set('userId', user.id);
    await next();
  });

  // --- Organisations -------------------------------------------------------

  api.get('/orgs', (c) => c.json({ orgs: deps.store.listOrgs() }));

  api.post('/orgs', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const name = typeof body['name'] === 'string' ? body['name'].trim() : '';
    if (!name) return c.json({ error: 'An organisation needs a name.' }, 400);
    if (deps.store.getOrgByName(name)) return c.json({ error: 'There is already an organisation with that name.' }, 409);

    const id = nanoid(12);
    deps.store.createOrg(id, name);
    return c.json({ org: deps.store.getOrg(id) }, 201);
  });

  api.patch('/orgs/:id', async (c) => {
    const id = c.req.param('id');
    if (!deps.store.getOrg(id)) return c.json({ error: 'No organisation with that id.' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;

    // Either field alone, or both. `discoveryMode: null` unsets it, which
    // goes back to accepting both modes.
    let mode: DiscoveryMode | null | undefined;
    if ('discoveryMode' in body) {
      const raw = body['discoveryMode'];
      if (raw !== null && raw !== 'advanced' && raw !== 'basic') {
        return c.json({ error: 'discoveryMode must be "advanced", "basic" or null.' }, 400);
      }
      mode = raw;
    }

    let name: string | undefined;
    if ('name' in body || mode === undefined) {
      name = typeof body['name'] === 'string' ? body['name'].trim() : '';
      if (!name) return c.json({ error: 'An organisation needs a name.' }, 400);
      const clash = deps.store.getOrgByName(name);
      if (clash && clash.id !== id) return c.json({ error: 'There is already an organisation with that name.' }, 409);
    }

    if (name !== undefined) deps.store.renameOrg(id, name);
    if (mode !== undefined) deps.store.setOrgDiscoveryMode(id, mode);
    return c.json({ ok: true });
  });

  /** Every organisation's refused wrong-mode senders, newest first. */
  api.get('/mode-mismatches', (c) => c.json({ mismatches: deps.store.listModeMismatches() }));

  /** Clears an organisation's list once whatever was misconfigured has been dealt with. */
  api.delete('/orgs/:id/mode-mismatches', (c) => {
    const id = c.req.param('id');
    if (!deps.store.getOrg(id)) return c.json({ error: 'No organisation with that id.' }, 404);
    deps.store.clearModeMismatches(id);
    return c.json({ ok: true });
  });

  api.delete('/orgs/:id', (c) => {
    const id = c.req.param('id');
    if (!deps.store.getOrg(id)) return c.json({ error: 'No organisation with that id.' }, 404);
    // Cascades to the organisation's devices and their readings, so this is
    // genuinely destructive — the UI asks before calling it.
    deps.store.deleteOrg(id);
    return c.json({ ok: true });
  });

  // --- Users ---------------------------------------------------------------

  api.get('/users', (c) => c.json({ users: deps.store.listUsers() }));

  /** An admin creating an account directly — the same validation signup uses, minus the self-service restrictions. */
  api.post('/users', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const username = typeof body['username'] === 'string' ? body['username'].trim() : '';
    const password = typeof body['password'] === 'string' ? body['password'] : '';
    const role = typeof body['role'] === 'string' ? body['role'] : 'client';
    const orgIds = Array.isArray(body['orgIds']) ? body['orgIds'].filter((v): v is string => typeof v === 'string') : [];

    if (!USERNAME_PATTERN.test(username)) {
      return c.json({ error: 'Username must be 3-32 characters: letters, numbers, "_", "." or "-".' }, 400);
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      return c.json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` }, 400);
    }
    if (!VALID_ROLES.includes(role as UserRole)) {
      return c.json({ error: `role must be one of: ${VALID_ROLES.join(', ')}.` }, 400);
    }
    if (deps.store.getUserByUsername(username)) {
      return c.json({ error: 'That username is already taken.' }, 409);
    }
    const badOrg = orgIds.find((id) => !deps.store.getOrg(id));
    if (badOrg) return c.json({ error: `No organisation with id ${badOrg}.` }, 404);

    const id = nanoid(14);
    deps.store.createUser(id, username, await hashPassword(password));
    if (role !== 'client') deps.store.setUserRole(id, role as UserRole);
    if (orgIds.length > 0) deps.store.setUserOrgs(id, orgIds);

    return c.json({ user: deps.store.listUsers().find((u) => u.id === id) }, 201);
  });

  api.patch('/users/:id', async (c) => {
    const targetId = c.req.param('id');
    const target = deps.store.getUserById(targetId);
    if (!target) return c.json({ error: 'No user with that id.' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;

    if ('role' in body) {
      const role = body['role'];
      if (typeof role !== 'string' || !VALID_ROLES.includes(role as UserRole)) {
        return c.json({ error: `role must be one of: ${VALID_ROLES.join(', ')}.` }, 400);
      }
      // The site has to always have at least one admin standing, or nobody could
      // ever grant the role back — including the person making this request, if
      // they are demoting themselves as the last one.
      if (target.role === 'admin' && role !== 'admin' && deps.store.countAdmins() <= 1) {
        return c.json({ error: "Can't remove the last admin." }, 409);
      }
      deps.store.setUserRole(targetId, role as UserRole);
    }

    return c.json({ ok: true });
  });

  /** Adds one organisation to a user's memberships — a single click in the admin UI, not a "save the whole list" step. */
  api.post('/users/:id/orgs', async (c) => {
    const targetId = c.req.param('id');
    if (!deps.store.getUserById(targetId)) return c.json({ error: 'No user with that id.' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const orgId = typeof body['orgId'] === 'string' ? body['orgId'] : '';
    if (!orgId) return c.json({ error: 'orgId is required.' }, 400);
    if (!deps.store.getOrg(orgId)) return c.json({ error: 'No organisation with that id.' }, 404);

    deps.store.addUserOrg(targetId, orgId);
    return c.json({ ok: true }, 201);
  });

  api.delete('/users/:id/orgs/:orgId', (c) => {
    const targetId = c.req.param('id');
    if (!deps.store.getUserById(targetId)) return c.json({ error: 'No user with that id.' }, 404);
    deps.store.removeUserOrg(targetId, c.req.param('orgId'));
    return c.json({ ok: true });
  });

  /** An admin setting a new password directly — no old password needed, this is an override. */
  api.patch('/users/:id/password', async (c) => {
    const targetId = c.req.param('id');
    if (!deps.store.getUserById(targetId)) return c.json({ error: 'No user with that id.' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const password = typeof body['password'] === 'string' ? body['password'] : '';
    if (password.length < MIN_PASSWORD_LENGTH) {
      return c.json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` }, 400);
    }

    deps.store.setUserPassword(targetId, await hashPassword(password));
    return c.json({ ok: true });
  });

  api.delete('/users/:id', (c) => {
    const targetId = c.req.param('id');
    const target = deps.store.getUserById(targetId);
    if (!target) return c.json({ error: 'No user with that id.' }, 404);
    if (target.role === 'admin' && deps.store.countAdmins() <= 1) {
      return c.json({ error: "Can't delete the last admin." }, 409);
    }
    deps.store.deleteUser(targetId);
    return c.json({ ok: true });
  });

  // --- Devices -------------------------------------------------------------

  /**
   * Unlike the org-scoped `/api/devices`, this one is not about the map — it
   * is the admin table — so it resolves the ingest mode but leaves positions
   * alone. `toDeviceRow` reports an unresolved position as `'stale'`, which is
   * the honest answer here: nothing has judged it against a discovery.
   */
  api.get('/devices', (c) => {
    const nowMs = Date.now();
    const pushGraceMs = deps.config.pushGraceMinutes * 60_000;
    return c.json({
      devices: deps.store
        .listDevices()
        .map((d) => ({ ...d, effectiveIngestMode: effectiveIngestMode(d, d.lastPushAt, nowMs, pushGraceMs) })),
    });
  });

  api.post('/devices', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const imei = typeof body['imei'] === 'string' ? body['imei'].trim() : '';
    const orgId = typeof body['orgId'] === 'string' ? body['orgId'] : '';
    const label = typeof body['label'] === 'string' ? body['label'].trim() : '';

    const radioId = readIdentityValue(body['radioId']);
    if (radioId?.kind === 'error') return c.json({ error: radioId.error }, 400);
    const carriedTagId = readIdentityValue(body['carriedTagId']);
    if (carriedTagId?.kind === 'error') return c.json({ error: carriedTagId.error }, 400);

    if (!IMEI_PATTERN.test(imei)) return c.json({ error: 'An IMEI is 14-16 digits.' }, 400);
    if (!deps.store.getOrg(orgId)) return c.json({ error: 'No organisation with that id.' }, 404);
    if (deps.store.getDevice(imei)) return c.json({ error: 'That IMEI is already registered.' }, 409);

    // Created bare, then edited: the setters are the only place that knows how
    // a value pairs with its `*_source`, and going through them here means a
    // reader can be registered as carrying no tag in one request.
    deps.store.createDevice(imei, orgId, label);
    applyIdentityEdit(radioId, (value, latched) => deps.store.setRadioId(imei, value, latched));
    applyIdentityEdit(carriedTagId, (value, latched) => deps.store.setCarriedTag(imei, value, latched));
    return c.json({ device: deps.store.getDevice(imei) }, 201);
  });

  api.patch('/devices/:imei', async (c) => {
    const imei = c.req.param('imei');
    if (!deps.store.getDevice(imei)) return c.json({ error: 'No device with that IMEI.' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const patch: Parameters<Store['updateDevice']>[1] = {};

    if (typeof body['label'] === 'string') patch.label = body['label'].trim();
    if (typeof body['active'] === 'boolean') patch.active = body['active'];
    if (typeof body['ingestMode'] === 'string') {
      const mode = body['ingestMode'] as IngestMode;
      if (!VALID_INGEST_MODES.includes(mode)) {
        return c.json({ error: `ingestMode must be one of ${VALID_INGEST_MODES.join(', ')}.` }, 400);
      }
      patch.ingestMode = mode;
    }
    if (typeof body['orgId'] === 'string') {
      if (!deps.store.getOrg(body['orgId'])) return c.json({ error: 'No organisation with that id.' }, 404);
      patch.orgId = body['orgId'];
    }

    const whole = (key: string, min: number, max: number): number | null => {
      const value = body[key];
      if (value === undefined) return null;
      const n = Number(value);
      if (!Number.isFinite(n) || n < min || n > max) throw new RangeError(`${key} must be between ${min} and ${max}.`);
      return Math.round(n);
    };

    try {
      // The same three numbers the settings API reports, editable by hand for a
      // device whose settings we cannot read.
      const start = whole('reportStartMinute', 0, 24 * 60 - 1);
      const interval = whole('reportIntervalMinutes', 1, 24 * 60);
      const count = whole('reportCountPerDay', 1, 24 * 60);
      const offset = whole('pollOffsetMinutes', 0, 24 * 60);
      if (start !== null) patch.reportStartMinute = start;
      if (interval !== null) patch.reportIntervalMinutes = interval;
      if (count !== null) patch.reportCountPerDay = count;
      if (offset !== null) patch.pollOffsetMinutes = offset;
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Invalid schedule.' }, 400);
    }

    // The two learned identities have their own setters, because each has to
    // keep its `*_source` column in step — writing one marks it 'manual', which
    // is the latch the inference can never write through, clearing one hands
    // the field back to the inference, and a JSON `null` latches the absence
    // itself: this reader carries no tag, so stop trying to find one.
    const radioId = readIdentityValue(body['radioId']);
    if (radioId?.kind === 'error') return c.json({ error: radioId.error }, 400);
    const carriedTagId = readIdentityValue(body['carriedTagId']);
    if (carriedTagId?.kind === 'error') return c.json({ error: carriedTagId.error }, 400);

    deps.store.updateDevice(imei, patch);
    applyIdentityEdit(radioId, (value, latched) => deps.store.setRadioId(imei, value, latched));
    applyIdentityEdit(carriedTagId, (value, latched) => deps.store.setCarriedTag(imei, value, latched));
    return c.json({ device: deps.store.getDevice(imei) });
  });

  /**
   * What the inference has to go on for one reader, and why it did or didn't
   * choose each candidate. `rejectedFor` is re-derived on read rather than
   * stored, so a threshold change shows up without waiting for the next run.
   */
  api.get('/devices/:imei/identity', (c) => {
    const device = deps.store.getDevice(c.req.param('imei'));
    if (!device) return c.json({ error: 'No device with that IMEI.' }, 404);
    return c.json({ candidates: explainCandidates(deps.store, deps.config, device) });
  });

  /** Re-runs the inference now, so a freshly registered reader isn't a half-hour wait. */
  api.post('/devices/:imei/identity/reinfer', (c) => {
    const device = deps.store.getDevice(c.req.param('imei'));
    if (!device) return c.json({ error: 'No device with that IMEI.' }, 404);
    try {
      inferDeviceIdentities(deps.store, deps.config, device, Date.now());
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Inference failed.' }, 500);
    }
    const updated = deps.store.getDevice(device.imei);
    return c.json({ device: updated, candidates: explainCandidates(deps.store, deps.config, device) });
  });

  api.delete('/devices/:imei', (c) => {
    const imei = c.req.param('imei');
    if (!deps.store.getDevice(imei)) return c.json({ error: 'No device with that IMEI.' }, 404);
    deps.store.deleteDevice(imei);
    return c.json({ ok: true });
  });

  /**
   * Reads this device's schedule, log, position and geofences right now
   * instead of waiting for its next slot — and the position read deliberately
   * ignores the scheduler's own debounce, so this keeps meaning "everything,
   * now" even a minute after the last automatic read. It is the diagnostic to
   * reach for when one reader looks stuck; there is no longer an app-wide
   * refresh, because the app no longer needs one.
   */
  api.post('/devices/:imei/ingest', async (c) => {
    const imei = c.req.param('imei');
    if (!deps.store.getDevice(imei)) return c.json({ error: 'No device with that IMEI.' }, 404);
    if (isTtnDevice(imei)) {
      return c.json({ error: 'A TTN application has no log or position to read; its data arrives by webhook.' }, 400);
    }
    try {
      const result = await refreshDeviceFully(deps.store, deps.config, imei, new Date(), deps.bus);
      return c.json({ result: { ...result, from: result.from.toISOString(), to: result.to.toISOString() } });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Ingest failed.' }, 502);
    }
  });

  api.get('/ingest-runs', (c) => {
    const imei = c.req.query('imei');
    const limit = Math.min(200, Number(c.req.query('limit') ?? 50) || 50);
    return c.json({ runs: deps.store.listIngestRuns(limit, imei) });
  });

  // --- TTN LoRaWAN applications ---------------------------------------------
  //
  // A TTN application is registered against an organisation the way a reader
  // is: every uplink from it is stored against that organisation, through the
  // virtual reader `ttn:<applicationId>` the mapping creates. See
  // `ttn_applications` in the store and README "TTN LoRaWAN ingest".

  api.get('/ttn-applications', (c) => c.json({ applications: deps.store.listTtnApplications() }));

  api.post('/ttn-applications', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const applicationId = typeof body['applicationId'] === 'string' ? body['applicationId'].trim() : '';
    const orgId = typeof body['orgId'] === 'string' ? body['orgId'] : '';
    const label = typeof body['label'] === 'string' ? body['label'].trim() : '';

    if (!TTN_APPLICATION_ID_PATTERN.test(applicationId)) {
      return c.json(
        { error: 'A TTN application id is 3-36 lowercase letters, digits and single dashes, as shown in the TTN console.' },
        400,
      );
    }
    if (!deps.store.getOrg(orgId)) return c.json({ error: 'No organisation with that id.' }, 404);
    if (deps.store.getTtnApplication(applicationId)) {
      return c.json({ error: 'That TTN application is already mapped.' }, 409);
    }

    deps.store.createTtnApplication(applicationId, ttnDeviceImei(applicationId), orgId, label || `TTN ${applicationId}`);
    return c.json({ application: deps.store.getTtnApplication(applicationId) }, 201);
  });

  api.patch('/ttn-applications/:applicationId', async (c) => {
    const applicationId = c.req.param('applicationId');
    if (!deps.store.getTtnApplication(applicationId)) return c.json({ error: 'No TTN application with that id.' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const patch: { orgId?: string; label?: string } = {};
    if (typeof body['label'] === 'string') patch.label = body['label'].trim();
    if (typeof body['orgId'] === 'string') {
      if (!deps.store.getOrg(body['orgId'])) return c.json({ error: 'No organisation with that id.' }, 404);
      patch.orgId = body['orgId'];
    }
    deps.store.updateTtnApplication(applicationId, patch);
    return c.json({ application: deps.store.getTtnApplication(applicationId) });
  });

  /** Unmaps it; the virtual reader and its history stay (see `Store.deleteTtnApplication`). */
  api.delete('/ttn-applications/:applicationId', (c) => {
    const applicationId = c.req.param('applicationId');
    if (!deps.store.getTtnApplication(applicationId)) return c.json({ error: 'No TTN application with that id.' }, 404);
    deps.store.deleteTtnApplication(applicationId);
    return c.json({ ok: true });
  });

  // --- Hand-placed LoRaWAN gateways ----------------------------------------

  api.get('/gateways', (c) => c.json({ gateways: deps.store.listManualGateways() }));

  /** Places a gateway on an organisation's map, by coordinates or a right-click on the map. */
  api.post('/gateways', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = parseGatewayBody(body, true);
    if ('error' in parsed) return c.json({ error: parsed.error }, 400);
    const { orgId, name, gatewayId, lat, lon } = parsed as Required<GatewayFields>;
    if (!deps.store.getOrg(orgId)) return c.json({ error: 'No organisation with that id.' }, 404);
    if (gatewayId && deps.store.findManualGatewayByGatewayId(orgId, gatewayId)) {
      return c.json({ error: `Gateway ${gatewayId} is already placed for this organisation.` }, 409);
    }
    const id = nanoid(12);
    deps.store.createManualGateway({ id, orgId, name, gatewayId: gatewayId ?? null, lat, lon });
    return c.json({ gateway: deps.store.getManualGateway(id) }, 201);
  });

  /**
   * Places a list of gateways (read from a CSV in the browser) on one
   * organisation's map. Rows that would fail `POST /gateways` are skipped
   * and reported, as is a repeat of a gateway id earlier in the list; the
   * rest go in together. See `Store.importManualGateways` for how a row
   * matches one already placed.
   */
  api.post('/gateways/import', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const orgId = typeof body['orgId'] === 'string' ? body['orgId'] : '';
    if (!deps.store.getOrg(orgId)) return c.json({ error: 'No organisation with that id.' }, 404);
    const list = body['gateways'];
    if (!Array.isArray(list) || list.length === 0) return c.json({ error: 'gateways must be a non-empty list.' }, 400);
    if (list.length > 2000) return c.json({ error: 'At most 2000 gateways per import.' }, 400);

    const accepted: Array<{ name: string; gatewayId: string | null; lat: number; lon: number }> = [];
    const skipped: Array<{ name: string; reason: string }> = [];
    const seenIds = new Set<string>();
    for (const item of list) {
      const raw = item !== null && typeof item === 'object' ? (item as Record<string, unknown>) : {};
      const label = typeof raw['name'] === 'string' && raw['name'].trim() ? raw['name'].trim() : '(no name)';
      const parsed = parseGatewayBody({ ...raw, orgId, gatewayId: raw['gatewayId'] ?? null }, true);
      if ('error' in parsed) {
        skipped.push({ name: label, reason: parsed.error });
        continue;
      }
      const { name, gatewayId, lat, lon } = parsed as Required<GatewayFields>;
      if (gatewayId) {
        if (seenIds.has(gatewayId)) {
          skipped.push({ name, reason: `Gateway ${gatewayId} appears earlier in the list.` });
          continue;
        }
        seenIds.add(gatewayId);
      }
      accepted.push({ name, gatewayId: gatewayId ?? null, lat, lon });
    }

    const counts = deps.store.importManualGateways(orgId, accepted, () => nanoid(12));
    return c.json({ ...counts, skipped });
  });

  api.patch('/gateways/:id', async (c) => {
    const id = c.req.param('id');
    const current = deps.store.getManualGateway(id);
    if (!current) return c.json({ error: 'No gateway with that id.' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = parseGatewayBody(body, false);
    if ('error' in parsed) return c.json({ error: parsed.error }, 400);
    if (parsed.orgId !== undefined && !deps.store.getOrg(parsed.orgId)) {
      return c.json({ error: 'No organisation with that id.' }, 404);
    }
    const orgId = parsed.orgId ?? current.orgId;
    const gatewayId = parsed.gatewayId === undefined ? current.gatewayId : parsed.gatewayId;
    const clash = gatewayId ? deps.store.findManualGatewayByGatewayId(orgId, gatewayId) : null;
    if (clash && clash.id !== id) return c.json({ error: `Gateway ${gatewayId} is already placed for this organisation.` }, 409);
    deps.store.updateManualGateway(id, parsed);
    return c.json({ gateway: deps.store.getManualGateway(id) });
  });

  api.delete('/gateways/:id', (c) => {
    const id = c.req.param('id');
    if (!deps.store.getManualGateway(id)) return c.json({ error: 'No gateway with that id.' }, 404);
    deps.store.deleteManualGateway(id);
    return c.json({ ok: true });
  });

  // --- Tag whitelist -------------------------------------------------------

  api.get('/orgs/:id/tags', (c) => {
    const orgId = c.req.param('id');
    if (!deps.store.getOrg(orgId)) return c.json({ error: 'No organisation with that id.' }, 404);
    return c.json({ tags: deps.store.listOrgTags(orgId) });
  });

  api.post('/orgs/:id/tags', async (c) => {
    const orgId = c.req.param('id');
    if (!deps.store.getOrg(orgId)) return c.json({ error: 'No organisation with that id.' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    // Accepts either a pasted blob of IDs or a JSON array, since the admin
    // screen offers a textarea and the unclaimed-tag list sends a selection.
    const raw = body['tagIds'];
    const { ids, invalid } = parseTagIdList(
      Array.isArray(raw) ? (raw as string[]) : typeof raw === 'string' ? raw : '',
    );
    if (ids.length === 0) {
      return c.json({ error: invalid.length ? `Not tag IDs: ${invalid.join(', ')}` : 'No tag IDs given.' }, 400);
    }

    const added = deps.store.addOrgTags(orgId, ids);
    return c.json({ added, skipped: ids.length - added, invalid, tags: deps.store.listOrgTags(orgId) }, 201);
  });

  api.patch('/orgs/:id/tags/:tagId', async (c) => {
    const orgId = c.req.param('id');
    const tagId = c.req.param('tagId').toUpperCase();
    if (!deps.store.getOrg(orgId)) return c.json({ error: 'No organisation with that id.' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const label = typeof body['label'] === 'string' ? body['label'].trim() : '';
    deps.store.setOrgTagLabel(orgId, tagId, label || null);
    return c.json({ ok: true });
  });

  api.delete('/orgs/:id/tags/:tagId', (c) => {
    const orgId = c.req.param('id');
    const tagId = c.req.param('tagId').toUpperCase();
    // Readings stay — only the organisation's claim on the tag goes away, so
    // re-adding it later brings its whole history back with it.
    deps.store.removeOrgTag(orgId, tagId);
    return c.json({ ok: true });
  });

  api.get('/unclaimed-tags', (c) => {
    const orgId = c.req.query('orgId');
    const since = Date.now() - UNCLAIMED_WINDOW_MS;
    return c.json({ tags: deps.store.listUnclaimedTags(since, orgId) });
  });

  // --- Organisation access requests -----------------------------------------

  api.get('/org-requests', (c) => c.json({ requests: deps.store.listPendingOrgRequests() }));

  api.post('/org-requests/:id/approve', (c) => {
    const id = Number(c.req.param('id'));
    const request = deps.store.getOrgRequest(id);
    if (!request) return c.json({ error: 'No request with that id.' }, 404);
    if (request.status !== 'pending') return c.json({ error: 'That request was already resolved.' }, 409);

    deps.store.approveOrgRequest(id, c.get('userId'));
    return c.json({ ok: true });
  });

  api.post('/org-requests/:id/reject', (c) => {
    const id = Number(c.req.param('id'));
    const request = deps.store.getOrgRequest(id);
    if (!request) return c.json({ error: 'No request with that id.' }, 404);
    if (request.status !== 'pending') return c.json({ error: 'That request was already resolved.' }, 409);

    deps.store.rejectOrgRequest(id, c.get('userId'));
    return c.json({ ok: true });
  });

  return api;
}

interface GatewayFields {
  orgId?: string;
  name?: string;
  gatewayId?: string | null;
  lat?: number;
  lon?: number;
}

/** TTN gateway ids, plus the `packetbroker:<net>:<id>` form the ingest names forwarded ones by. */
const GATEWAY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,99}$/;

/**
 * Validates a hand-placed gateway's fields. On create every field but the
 * gateway id is required; on update only the ones present are checked. A
 * blank gateway id unties it from TTN.
 */
function parseGatewayBody(body: Record<string, unknown>, create: boolean): GatewayFields | { error: string } {
  const out: GatewayFields = {};
  if (create || 'orgId' in body) {
    if (typeof body['orgId'] !== 'string' || !body['orgId']) return { error: 'orgId is required.' };
    out.orgId = body['orgId'];
  }
  if (create || 'name' in body) {
    const name = typeof body['name'] === 'string' ? body['name'].trim() : '';
    if (!name || name.length > 80) return { error: 'A gateway needs a name of at most 80 characters.' };
    out.name = name;
  }
  if ('gatewayId' in body) {
    const raw = body['gatewayId'];
    const id = typeof raw === 'string' ? raw.trim() : raw === null ? '' : undefined;
    if (id === undefined) return { error: 'gatewayId must be a string or null.' };
    if (id && !GATEWAY_ID_PATTERN.test(id)) return { error: 'That is not a valid TTN gateway id.' };
    out.gatewayId = id || null;
  }
  if (create || 'lat' in body || 'lon' in body) {
    const lat = Number(body['lat']);
    const lon = Number(body['lon']);
    if (
      typeof body['lat'] !== 'number' ||
      typeof body['lon'] !== 'number' ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      Math.abs(lat) > 90 ||
      Math.abs(lon) > 180 ||
      (lat === 0 && lon === 0)
    ) {
      return { error: 'lat and lon must be a real position in decimal degrees.' };
    }
    out.lat = lat;
    out.lon = lon;
  }
  return out;
}
