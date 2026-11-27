import type {
  AlertHistoryEntry,
  SnapshotHistory,
  AuthUser,
  BatterySeries,
  DeviceIdentityCandidate,
  DeviceRow,
  DiscoveryCountPoint,
  DiscoveryDetail,
  DiscoveryReadingDetail,
  DiscoveryRoundDetail,
  DiscoveryMode,
  DiscoverySource,
  GatewayReception,
  GeofenceRegion,
  GpsPoint,
  IngestRunRow,
  LoRaWanGateway,
  ManualGatewayRow,
  ModeMismatchRow,
  PublicGateway,
  LinkReading,
  LoRaWanUplinkRow,
  TagGatewayLink,
  OrgAccessRequestRow,
  OrgTagRow,
  OrganisationRow,
  TagPosition,
  TagSnapshot,
  TtnApplicationRow,
  UnclaimedTagRow,
  UserPreferences,
  UserRole,
} from '@tagexplore/core';

export type {
  DiscoveryMode,
  GatewayReception,
  LoRaWanGateway,
  ManualGatewayRow,
  ModeMismatchRow,
  PublicGateway,
  TtnApplicationRow,
  AuthUser,
  BatterySeries,
  DeviceIdentityCandidate,
  DeviceRow,
  DiscoveryCountPoint,
  DiscoveryDetail,
  DiscoveryReadingDetail,
  DiscoveryRoundDetail,
  DiscoverySource,
  GeofenceRegion,
  GpsPoint,
  LinkReading,
  OrgAccessRequestRow,
  OrgTagRow,
  OrganisationRow,
  TagPosition,
  TagSnapshot,
  UnclaimedTagRow,
  UserPreferences,
  UserRole,
};

export interface AdminUserRow {
  id: string;
  username: string;
  role: UserRole;
  orgs: Array<{ id: string; name: string }>;
  createdAt: number;
}

/** How long a read may take before it is given up on. */
const READ_TIMEOUT_MS = 30_000;

/**
 * Every call goes through here so an error response becomes a thrown Error
 * carrying the server's own message — the UI shows that text rather than
 * inventing its own wording for a failure it does not understand.
 */
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // A read that hangs (a stalled server, a half-dead connection) fails after
  // a while instead of leaving the screen waiting on it forever. Writes are
  // left alone: some admin actions legitimately take a long time.
  const isRead = !init?.method || init.method === 'GET';
  const res = await fetch(path, {
    ...init,
    ...(isRead && !init?.signal ? { signal: AbortSignal.timeout(READ_TIMEOUT_MS) } : {}),
    headers: { ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers },
  });

  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `Request failed (${res.status}).`);
  }
  return (await res.json()) as T;
}

const json = (body: unknown): RequestInit => ({ body: JSON.stringify(body) });

// --- Auth ------------------------------------------------------------------

export const fetchCurrentUser = (): Promise<{ user: AuthUser | null }> => request('/api/auth/me');

export const login = (username: string, password: string): Promise<{ user: AuthUser }> =>
  request('/api/auth/login', { method: 'POST', ...json({ username, password }) });

export const signup = (username: string, password: string): Promise<{ user: AuthUser }> =>
  request('/api/auth/signup', { method: 'POST', ...json({ username, password }) });

export const logout = (): Promise<{ ok: true }> => request('/api/auth/logout', { method: 'POST' });

// --- Org-scoped data --------------------------------------------------------

/** Admins may pass an org id to look at any organisation; for a user it is ignored. */
function scoped(path: string, orgId: string | null, params: Record<string, string | number | undefined> = {}): string {
  const search = new URLSearchParams();
  if (orgId) search.set('orgId', orgId);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const query = search.toString();
  return query ? `${path}?${query}` : path;
}

export const fetchSnapshots = (
  orgId: string | null,
  hours: number,
  excludeDeviceImeis?: string[],
): Promise<{ from: number; to: number; snapshots: TagSnapshot[]; links: LinkReading[] }> =>
  request(
    scoped('/api/snapshots', orgId, {
      hours,
      excludeDevices: excludeDeviceImeis?.length ? excludeDeviceImeis.join(',') : undefined,
    }),
  );

/**
 * The whitelist's state as of one past discovery round — each tag's latest
 * reading at or before `at`, same shape as the live snapshot list. Powers the
 * count panel's history: clicking a past round shows the map as it looked
 * then. `from` reaches back the server's own 365-day window cap so a tag that
 * hadn't reported in a while still shows its last known position.
 */
export const fetchSnapshotsAt = (
  orgId: string | null,
  at: number,
  excludeDeviceImeis?: string[],
): Promise<{ from: number; to: number; snapshots: TagSnapshot[]; links: LinkReading[] }> =>
  request(
    scoped('/api/snapshots', orgId, {
      to: at,
      from: Math.max(0, at - 364 * 86_400_000),
      excludeDevices: excludeDeviceImeis?.length ? excludeDeviceImeis.join(',') : undefined,
    }),
  );

/** Every tag's state `hours` ago plus every reading since — for browsing recent rounds without a request each (see `snapshotsAt`). */
export const fetchSnapshotHistory = (
  orgId: string | null,
  hours: number,
  excludeDeviceImeis?: string[],
): Promise<SnapshotHistory> =>
  request(
    scoped('/api/snapshot-history', orgId, {
      hours,
      excludeDevices: excludeDeviceImeis?.length ? excludeDeviceImeis.join(',') : undefined,
    }),
  );

export const fetchPositions = (
  orgId: string | null,
  hours: number,
): Promise<{ from: number; to: number; points: GpsPoint[] }> => request(scoped('/api/positions', orgId, { hours }));

export const fetchTagPositions = (
  orgId: string | null,
  from: number,
  to: number,
  tagIds: string[],
): Promise<{ from: number; to: number; points: TagPosition[] }> =>
  request(scoped('/api/tag-positions', orgId, { from, to, tags: tagIds.join(',') }));

export const fetchDiscoveryCounts = (
  orgId: string | null,
  limit = 200,
  excludeDeviceImeis?: string[],
  /** Only rounds strictly older than this bracket — the next page back. */
  before?: number,
): Promise<{ counts: DiscoveryCountPoint[] }> =>
  request(
    scoped('/api/discovery-counts', orgId, {
      limit,
      before,
      excludeDevices: excludeDeviceImeis?.length ? excludeDeviceImeis.join(',') : undefined,
    }),
  );

/**
 * Everything stored behind one count-history row — each reader's round, its
 * CBOR receipt where there is one, and every raw reading. `dev`/`admin` only;
 * the server answers 403 for anyone else, so the caller only asks when the
 * signed-in account is one of those.
 */
export const fetchDiscoveryDetail = (
  orgId: string | null,
  at: number,
  excludeDeviceImeis?: string[],
): Promise<DiscoveryDetail> =>
  request(
    scoped('/api/discovery-detail', orgId, {
      at,
      excludeDevices: excludeDeviceImeis?.length ? excludeDeviceImeis.join(',') : undefined,
    }),
  );

export const fetchOrgTags = (orgId: string | null): Promise<{ tags: OrgTagRow[] }> =>
  request(scoped('/api/tags', orgId));

/**
 * Switches a tag off, or back on, for the whole organisation — not just for
 * this browser. Returns the full list so the caller never has to guess what
 * the server now thinks.
 */
export const setOrgTagHidden = (orgId: string | null, tagId: string, hidden: boolean): Promise<{ tags: OrgTagRow[] }> =>
  request(scoped(`/api/tags/${tagId}`, orgId), { method: 'PATCH', ...json({ hidden }) });

export const fetchDevices = (orgId: string | null): Promise<{ devices: DeviceRow[] }> =>
  request(scoped('/api/devices', orgId));

/** Same as `fetchDevices`, but each reader's position is as of `at` rather than live. */
export const fetchDevicesAt = (orgId: string | null, at: number): Promise<{ devices: DeviceRow[] }> =>
  request(scoped('/api/devices', orgId, { at }));

/** Recorded alert episodes: `active` still open, `past` cleared (newest cleared first). */
export const fetchAlertHistory = (
  orgId: string | null,
  status: 'active' | 'past' | 'all',
  limit = 100,
  before?: number,
): Promise<{ alerts: AlertHistoryEntry[] }> => request(scoped('/api/alert-history', orgId, { status, limit, before }));

export const fetchGeofences = (orgId: string | null): Promise<{ geofences: GeofenceRegion[] }> =>
  request(scoped('/api/geofences', orgId));

/** The organisation's discovery mode, and what was refused for being in the other one. */
export const fetchDiscoveryMode = (
  orgId: string | null,
): Promise<{
  mode: DiscoveryMode | null;
  mismatches: ModeMismatchRow[];
  lorawan: boolean;
  publicGateways: boolean;
  /** Tags report over TTN one uplink at a time. */
  ttn: boolean;
}> => request(scoped('/api/discovery-mode', orgId));

/** Public LoRaWAN gateways (Packet Broker) within `radiusM` of a point — what the map is showing. */
export const fetchPublicGateways = (
  orgId: string | null,
  lat: number,
  lon: number,
  radiusM: number,
): Promise<{ gateways: PublicGateway[]; truncated: boolean }> =>
  request(scoped('/api/public-gateways', orgId, { lat: lat.toFixed(5), lon: lon.toFixed(5), radius: Math.round(radiusM) }));

/** LoRaWAN gateways that heard this organisation's tags lately. */
export const fetchGateways = (orgId: string | null, days = 7): Promise<{ gateways: LoRaWanGateway[] }> =>
  request(scoped('/api/gateways', orgId, { days }));

/** The gateways that heard one tag's newest LoRaWAN uplink. */
export const fetchTagGateways = (orgId: string | null, tagId: string): Promise<{ receptions: GatewayReception[] }> =>
  request(scoped('/api/tag-gateways', orgId, { tagId }));

/** For each tag, the gateways that heard its newest uplink up to `at` (default now) — LoRaWAN link view. */
export const fetchTagGatewayLinks = (orgId: string | null, at?: number): Promise<{ links: TagGatewayLink[] }> =>
  request(scoped('/api/tag-gateway-links', orgId, at === undefined ? {} : { at }));

/** LoRaWAN uplinks one by one, newest first; `before` (a `receivedAt`) pages back. */
export const fetchLoRaWanUplinks = (orgId: string | null, limit = 50, before?: number): Promise<{ uplinks: LoRaWanUplinkRow[] }> =>
  request(scoped('/api/lorawan-uplinks', orgId, before === undefined ? { limit } : { limit, before }));

/**
 * The live stream's URL. `EventSource` is given a URL rather than going
 * through `request`, so this exists to keep `scoped` module-private while
 * still applying the same org-id convention every other call uses.
 */
export const liveEventsUrl = (orgId: string | null): string => scoped('/api/events', orgId);

export const fetchBattery = (
  orgId: string | null,
  from: number,
  to: number,
  tagIds: string[],
): Promise<{ from: number; to: number; bucketMinutes: number; series: BatterySeries[] }> =>
  request(scoped('/api/battery', orgId, { from, to, tags: tagIds.join(',') }));

// --- Admin ------------------------------------------------------------------

export const fetchOrgs = (): Promise<{ orgs: OrganisationRow[] }> => request('/api/admin/orgs');

export const createOrg = (name: string): Promise<{ org: { id: string; name: string } }> =>
  request('/api/admin/orgs', { method: 'POST', ...json({ name }) });

export const renameOrg = (id: string, name: string): Promise<{ ok: true }> =>
  request(`/api/admin/orgs/${id}`, { method: 'PATCH', ...json({ name }) });

export const deleteOrg = (id: string): Promise<{ ok: true }> =>
  request(`/api/admin/orgs/${id}`, { method: 'DELETE' });

export const setOrgDiscoveryMode = (id: string, discoveryMode: DiscoveryMode | null): Promise<{ ok: true }> =>
  request(`/api/admin/orgs/${id}`, { method: 'PATCH', ...json({ discoveryMode }) });

export const fetchAdminModeMismatches = (): Promise<{ mismatches: ModeMismatchRow[] }> =>
  request('/api/admin/mode-mismatches');

export const clearModeMismatches = (id: string): Promise<{ ok: true }> =>
  request(`/api/admin/orgs/${id}/mode-mismatches`, { method: 'DELETE' });

/** Hand-placed LoRaWAN gateways, every organisation's. */
export const fetchManualGateways = (): Promise<{ gateways: ManualGatewayRow[] }> => request('/api/admin/gateways');

export const createManualGateway = (input: {
  orgId: string;
  name: string;
  gatewayId: string | null;
  lat: number;
  lon: number;
}): Promise<{ gateway: ManualGatewayRow }> => request('/api/admin/gateways', { method: 'POST', ...json(input) });

export const updateManualGateway = (
  id: string,
  patch: { name?: string; gatewayId?: string | null; lat?: number; lon?: number; orgId?: string },
): Promise<{ gateway: ManualGatewayRow }> =>
  request(`/api/admin/gateways/${encodeURIComponent(id)}`, { method: 'PATCH', ...json(patch) });

export interface GatewayImportResult {
  created: number;
  updated: number;
  unchanged: number;
  skipped: Array<{ name: string; reason: string }>;
}

export const importManualGateways = (input: {
  orgId: string;
  gateways: Array<{ name: string; gatewayId: string | null; lat: number; lon: number }>;
}): Promise<GatewayImportResult> => request('/api/admin/gateways/import', { method: 'POST', ...json(input) });

export const deleteManualGateway = (id: string): Promise<{ ok: true }> =>
  request(`/api/admin/gateways/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const fetchAdminUsers = (): Promise<{ users: AdminUserRow[] }> => request('/api/admin/users');

export const createAdminUser = (
  username: string,
  password: string,
  role: UserRole,
  orgIds: string[],
): Promise<{ user: AdminUserRow }> =>
  request('/api/admin/users', { method: 'POST', ...json({ username, password, role, orgIds }) });

export const updateUser = (id: string, patch: { role: UserRole }): Promise<{ ok: true }> =>
  request(`/api/admin/users/${id}`, { method: 'PATCH', ...json(patch) });

export const addUserOrg = (id: string, orgId: string): Promise<{ ok: true }> =>
  request(`/api/admin/users/${id}/orgs`, { method: 'POST', ...json({ orgId }) });

export const removeUserOrg = (id: string, orgId: string): Promise<{ ok: true }> =>
  request(`/api/admin/users/${id}/orgs/${orgId}`, { method: 'DELETE' });

export const setUserPassword = (id: string, password: string): Promise<{ ok: true }> =>
  request(`/api/admin/users/${id}/password`, { method: 'PATCH', ...json({ password }) });

export const deleteUser = (id: string): Promise<{ ok: true }> =>
  request(`/api/admin/users/${id}`, { method: 'DELETE' });

export const fetchAdminDevices = (): Promise<{ devices: DeviceRow[] }> => request('/api/admin/devices');

export const createDevice = (
  imei: string,
  orgId: string,
  label: string,
  radioId: string,
  carriedTagId: string,
): Promise<{ device: DeviceRow }> =>
  request('/api/admin/devices', { method: 'POST', ...json({ imei, orgId, label, radioId, carriedTagId }) });

/**
 * The two learned identities each take three values, and `undefined` is not
 * one of them — leaving a field out is how a patch says "don't touch it".
 * `''` clears the field and hands it back to the inference; `null` states that
 * the reader has no such id, which the inference is then held to.
 */

export const updateDevice = (
  imei: string,
  patch: Partial<
    Pick<
      DeviceRow,
      | 'label'
      | 'active'
      | 'orgId'
      | 'reportStartMinute'
      | 'reportIntervalMinutes'
      | 'reportCountPerDay'
      | 'pollOffsetMinutes'
      | 'ingestMode'
    >
  > & { radioId?: string | null; carriedTagId?: string | null },
): Promise<{ device: DeviceRow }> => request(`/api/admin/devices/${imei}`, { method: 'PATCH', ...json(patch) });

/** What the inference has to go on for one reader, and why it did or didn't choose each candidate. */
export const fetchDeviceIdentity = (imei: string): Promise<{ candidates: DeviceIdentityCandidate[] }> =>
  request(`/api/admin/devices/${imei}/identity`);

/** Re-runs that inference now, rather than waiting for the scheduler's own interval. */
export const reinferDeviceIdentity = (
  imei: string,
): Promise<{ device: DeviceRow; candidates: DeviceIdentityCandidate[] }> =>
  request(`/api/admin/devices/${imei}/identity/reinfer`, { method: 'POST' });

export const deleteDevice = (imei: string): Promise<{ ok: true }> =>
  request(`/api/admin/devices/${imei}`, { method: 'DELETE' });

/** TTN (LoRaWAN) applications, each mapped to the organisation its uplinks are stored against. */
export const fetchTtnApplications = (): Promise<{ applications: TtnApplicationRow[] }> =>
  request('/api/admin/ttn-applications');

export const createTtnApplication = (
  applicationId: string,
  orgId: string,
  label: string,
): Promise<{ application: TtnApplicationRow }> =>
  request('/api/admin/ttn-applications', { method: 'POST', ...json({ applicationId, orgId, label }) });

export const updateTtnApplication = (
  applicationId: string,
  patch: { orgId?: string; label?: string },
): Promise<{ application: TtnApplicationRow }> =>
  request(`/api/admin/ttn-applications/${encodeURIComponent(applicationId)}`, { method: 'PATCH', ...json(patch) });

export const deleteTtnApplication = (applicationId: string): Promise<{ ok: true }> =>
  request(`/api/admin/ttn-applications/${encodeURIComponent(applicationId)}`, { method: 'DELETE' });

export const ingestNow = (
  imei: string,
): Promise<{ result: { blocksParsed: number; readingsWritten: number; from: string; to: string } }> =>
  request(`/api/admin/devices/${imei}/ingest`, { method: 'POST' });

export const fetchIngestRuns = (imei?: string): Promise<{ runs: IngestRunRow[] }> =>
  request(imei ? `/api/admin/ingest-runs?imei=${imei}` : '/api/admin/ingest-runs');

export const fetchAdminOrgTags = (orgId: string): Promise<{ tags: OrgTagRow[] }> =>
  request(`/api/admin/orgs/${orgId}/tags`);

export const addOrgTags = (
  orgId: string,
  tagIds: string | string[],
): Promise<{ added: number; skipped: number; invalid: string[]; tags: OrgTagRow[] }> =>
  request(`/api/admin/orgs/${orgId}/tags`, { method: 'POST', ...json({ tagIds }) });

export const setOrgTagLabel = (orgId: string, tagId: string, label: string): Promise<{ ok: true }> =>
  request(`/api/admin/orgs/${orgId}/tags/${tagId}`, { method: 'PATCH', ...json({ label }) });

export const removeOrgTag = (orgId: string, tagId: string): Promise<{ ok: true }> =>
  request(`/api/admin/orgs/${orgId}/tags/${tagId}`, { method: 'DELETE' });

export const fetchUnclaimedTags = (orgId?: string): Promise<{ tags: UnclaimedTagRow[] }> =>
  request(orgId ? `/api/admin/unclaimed-tags?orgId=${orgId}` : '/api/admin/unclaimed-tags');

export const fetchAdminOrgRequests = (): Promise<{ requests: OrgAccessRequestRow[] }> =>
  request('/api/admin/org-requests');

export const approveOrgRequest = (id: number): Promise<{ ok: true }> =>
  request(`/api/admin/org-requests/${id}/approve`, { method: 'POST' });

export const rejectOrgRequest = (id: number): Promise<{ ok: true }> =>
  request(`/api/admin/org-requests/${id}/reject`, { method: 'POST' });

// --- Account (a logged-in user with no organisation yet) --------------------

export const fetchAccountOrgs = (): Promise<{ orgs: Array<{ id: string; name: string }> }> =>
  request('/api/account/orgs');

export const fetchMyOrgRequest = (): Promise<{ request: OrgAccessRequestRow | null }> =>
  request('/api/account/org-request');

export const requestOrgAccess = (orgId: string): Promise<{ request: OrgAccessRequestRow }> =>
  request('/api/account/org-request', { method: 'POST', ...json({ orgId }) });

export const fetchPreferences = (): Promise<{ preferences: UserPreferences }> =>
  request('/api/account/preferences');

export const savePreferences = (preferences: UserPreferences): Promise<{ ok: true }> =>
  request('/api/account/preferences', { method: 'PUT', ...json(preferences) });
