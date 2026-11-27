import type {
  AlertHistoryEntry,
  SnapshotHistory,
  AuthUser,
  DeviceRow,
  DiscoveryCountPoint,
  DiscoveryDetail,
  DiscoveryMode,
  GeofenceRegion,
  LoRaWanGateway,
  LoRaWanUplinkRow,
  GatewayReception,
  TagGatewayLink,
  ModeMismatchRow,
  PublicGateway,
  GpsPoint,
  LinkReading,
  OrgTagRow,
  OrganisationRow,
  TagAlert,
  TagSnapshot,
} from '@tagexplore/core';

/** How long a read may take before it is given up on. */
const READ_TIMEOUT_MS = 30_000;

/**
 * The phone app's calls. Same server, same session cookie and same endpoints
 * as the desktop app, plus `/api/push/*`, which exists only for this app.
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
    const err = new Error(body.error ?? `Request failed (${res.status}).`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return (await res.json()) as T;
}

const json = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });
const q = (orgId: string, extra: Record<string, string | number> = {}): string =>
  new URLSearchParams({ orgId, ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, String(v)])) }).toString();

export const fetchMe = (): Promise<{ user: AuthUser | null }> => request('/api/auth/me');
export const login = (username: string, password: string): Promise<{ user: AuthUser }> =>
  request('/api/auth/login', json({ username, password }));
export const logout = (): Promise<unknown> => request('/api/auth/logout', { method: 'POST' });

/** Admins can open any organisation; everyone else only their own. */
export async function fetchOrgs(user: AuthUser): Promise<Array<{ id: string; name: string }>> {
  if (user.role !== 'admin') return user.orgs;
  const res = await request<{ orgs: OrganisationRow[] }>('/api/admin/orgs');
  return res.orgs.map((o) => ({ id: o.id, name: o.name })).sort((a, b) => a.name.localeCompare(b.name));
}

export const fetchSnapshots = (orgId: string, hours: number): Promise<{ snapshots: TagSnapshot[]; links: LinkReading[] }> =>
  request(`/api/snapshots?${q(orgId, { hours })}`);
export const fetchTags = (orgId: string): Promise<{ tags: OrgTagRow[] }> => request(`/api/tags?${q(orgId)}`);
/** Switches a tag off (or on) for the whole organisation, exactly as the desktop list's toggle does. */
export const setTagHidden = (orgId: string, tagId: string, hidden: boolean): Promise<{ tags: OrgTagRow[] }> =>
  request(`/api/tags/${encodeURIComponent(tagId)}?${q(orgId)}`, { method: 'PATCH', body: JSON.stringify({ hidden }) });
export const fetchDevices = (orgId: string): Promise<{ devices: DeviceRow[] }> => request(`/api/devices?${q(orgId)}`);
/** The readers as of one past round: each one's position for that round, not today's. */
export const fetchDevicesAt = (orgId: string, at: number): Promise<{ devices: DeviceRow[] }> =>
  request(`/api/devices?${q(orgId, { at })}`);
export const fetchGeofences = (orgId: string): Promise<{ geofences: GeofenceRegion[] }> => request(`/api/geofences?${q(orgId)}`);
/** LoRaWAN gateways that heard this organisation's tags in the last week. */
export const fetchGateways = (orgId: string): Promise<{ gateways: LoRaWanGateway[] }> => request(`/api/gateways?${q(orgId)}`);
/** The organisation's discovery mode, and what was refused for being in the other one. */
export const fetchDiscoveryMode = (
  orgId: string,
): Promise<{
  mode: DiscoveryMode | null;
  mismatches: ModeMismatchRow[];
  lorawan: boolean;
  publicGateways: boolean;
  /** Tags report over TTN one uplink at a time. */
  ttn: boolean;
}> => request(`/api/discovery-mode?${q(orgId)}`);
/** The gateways that heard one tag's newest LoRaWAN uplink, strongest first. */
export const fetchTagGateways = (orgId: string, tagId: string): Promise<{ receptions: GatewayReception[] }> =>
  request(`/api/tag-gateways?${q(orgId, { tagId })}`);
/** For each tag, the gateways that heard its newest uplink up to `at` (default now) — LoRaWAN link view. */
export const fetchTagGatewayLinks = (orgId: string, at?: number): Promise<{ links: TagGatewayLink[] }> =>
  request(`/api/tag-gateway-links?${q(orgId, at === undefined ? {} : { at })}`);
/** LoRaWAN uplinks one by one, newest first; `before` (a `receivedAt`) pages back. */
export const fetchLoRaWanUplinks = (orgId: string, limit: number, before?: number): Promise<{ uplinks: LoRaWanUplinkRow[] }> =>
  request(`/api/lorawan-uplinks?${q(orgId, before === undefined ? { limit } : { limit, before })}`);
/** Public LoRaWAN gateways (Packet Broker) within `radiusM` of a point — the area the map is showing. */
export const fetchPublicGateways = (
  orgId: string,
  lat: number,
  lon: number,
  radiusM: number,
): Promise<{ gateways: PublicGateway[]; truncated: boolean }> =>
  request(`/api/public-gateways?${q(orgId, { lat: lat.toFixed(5), lon: lon.toFixed(5), radius: Math.round(radiusM) })}`);
/** Every raw GPS fix in the last `hours`, for the heatmap. */
export const fetchPositions = (orgId: string, hours: number): Promise<{ points: GpsPoint[] }> =>
  request(`/api/positions?${q(orgId, { hours })}`);
/** Each tag's latest reading as of one past round — what the map shows while browsing count history. */
export const fetchSnapshotsAt = (orgId: string, at: number): Promise<{ snapshots: TagSnapshot[]; links: LinkReading[] }> =>
  request(`/api/snapshots?${q(orgId, { to: at, from: Math.max(0, at - 364 * 86_400_000) })}`);
/** Every tag's state `hours` ago plus every reading since — for browsing recent rounds without a request each (see `snapshotsAt`). */
export const fetchSnapshotHistory = (orgId: string, hours: number): Promise<SnapshotHistory> =>
  request(`/api/snapshot-history?${q(orgId, { hours })}`);
/** Everything stored behind one round. The server only answers `dev` and `admin` accounts. */
export const fetchDiscoveryDetail = (orgId: string, at: number): Promise<DiscoveryDetail> =>
  request(`/api/discovery-detail?${q(orgId, { at })}`);
/** Per-round unique-tag counts, newest first; `before` pages further back. */
export const fetchDiscoveryCounts = (orgId: string, limit: number, before?: number): Promise<{ counts: DiscoveryCountPoint[] }> =>
  request(`/api/discovery-counts?${q(orgId, before === undefined ? { limit } : { limit, before })}`);
/** Recorded alert episodes: `active` still open, `past` cleared (newest cleared first). */
export const fetchAlertHistory = (orgId: string, status: 'active' | 'past' | 'all', limit = 100): Promise<{ alerts: AlertHistoryEntry[] }> =>
  request(`/api/alert-history?${q(orgId, { status, limit })}`);
export const fetchAlerts = (orgId: string): Promise<{ now: number; alerts: TagAlert[] }> =>
  request(`/api/push/alerts?${q(orgId)}`);

export const fetchPushConfig = (): Promise<{ publicKey: string }> => request('/api/push/config');
export const pushStatus = (endpoint: string): Promise<{ subscribed: boolean; orgId: string | null }> =>
  request('/api/push/status', json({ endpoint }));
export const pushSubscribe = (orgId: string, subscription: PushSubscriptionJSON): Promise<{ subscribed: boolean }> =>
  request('/api/push/subscribe', json({ orgId, subscription }));
export const pushUnsubscribe = (endpoint: string): Promise<unknown> => request('/api/push/unsubscribe', json({ endpoint }));
export const pushTest = (endpoint: string): Promise<unknown> => request('/api/push/test', json({ endpoint }));
