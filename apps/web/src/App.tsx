import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  allocateTagsToGeofences,
  checkedInTagIds,
  geofenceStats,
  snapshotsAt,
  type DeviceRow,
  type DiscoveryWindow,
  type GatewayReception,
  type GeofenceRegion,
  type LoRaWanGateway,
  type LinkReading,
  type TagGatewayLink,
  type OrgTagRow,
  type OrganisationRow,
  type SnapshotHistory,
  type TagSnapshot,
} from '@tagexplore/core';
import * as api from './api.js';

/** How far back the count history's rounds are preloaded for instant browsing. */
const HISTORY_PRELOAD_HOURS = 72;
import { AdminPanel } from './components/AdminPanel.js';
import { AlertsPanel } from './components/AlertsPanel.js';
import { BatteryTrends } from './components/BatteryTrends.js';
import { CountPanel } from './components/CountPanel.js';
import { DiscoveryRawModal } from './components/DiscoveryRawModal.js';
import { DeviceCard } from './components/DeviceCard.js';
import { DeviceList } from './components/DeviceList.js';
import { LoadingScreen } from './components/LoadingScreen.js';
import { LoginScreen } from './components/LoginScreen.js';
import { MapLegend } from './components/MapLegend.js';
import { MapView, type MarkerColorMode } from './components/MapView.js';
import { OrgRequestPanel } from './components/OrgRequestPanel.js';
import { ModeMismatchPanel } from './components/ModeMismatchPanel.js';
import { GatewayModal } from './components/GatewayModal.js';
import { TagCard } from './components/TagCard.js';
import { TagList } from './components/TagList.js';
import { ViewPanel, type MainView } from './components/ViewPanel.js';
import { useAuth } from './state/useAuth.js';
import { useHeatPoints } from './state/useHeatPoints.js';
import { useLiveEvents } from './state/useLiveEvents.js';
import { useSnapshots } from './state/useSnapshots.js';

/**
 * Tags themselves are never time-filtered — the list and map always show
 * every whitelisted tag's latest known state, however old. This is simply a
 * generous ceiling on how far back that "latest" lookup reaches (the server
 * caps a window at 365 days regardless), so a tag that hasn't reported in
 * months doesn't vanish rather than show as "over 3 days".
 */
const SNAPSHOT_WINDOW_HOURS = 24 * 365;

/** Windows the heatmap can be asked to summarise. */
const HEATMAP_WINDOWS: Array<{ hours: number; label: string }> = [
  { hours: 6, label: 'Last 6 hours' },
  { hours: 24, label: 'Last 24 hours' },
  { hours: 72, label: 'Last 3 days' },
  { hours: 168, label: 'Last 7 days' },
  { hours: 720, label: 'Last 30 days' },
];

/**
 * Splits on auth state rather than branching inside one component: the authed
 * app below calls hooks (data fetches, timers) that only make sense once a
 * session exists, and conditionally calling those hooks would break the Rules
 * of Hooks. Rendering an entirely different component sidesteps that.
 */
export function App(): JSX.Element | null {
  const auth = useAuth();

  // Nothing renders while the session cookie is still being checked — a
  // refresh that turns out to be authed should never flash the login form
  // first, and one that turns out anonymous loses nothing by waiting the
  // one request it takes to find out.
  if (auth.status === 'checking') return <LoadingScreen />;
  if (auth.status !== 'authed') {
    return <LoginScreen auth={auth} />;
  }
  return <AuthedApp auth={auth} />;
}

function AuthedApp({ auth }: { auth: ReturnType<typeof useAuth> }): JSX.Element | null {
  const [showAdmin, setShowAdmin] = useState(false);

  const [orgs, setOrgs] = useState<OrganisationRow[]>([]);
  // Whether the organisation list itself has been fetched — only meaningful
  // for an admin; a plain user's orgs come from `auth.user` with no fetch.
  const [orgsLoaded, setOrgsLoaded] = useState(false);
  // The org id the whitelist currently in state actually belongs to, mirroring
  // `useSnapshots`'s own `loadedOrgId` — lets a genuine org change be told
  // apart from a background refetch of the same one.
  const [loadedWhitelistOrgId, setLoadedWhitelistOrgId] = useState<string | null>(null);
  const [viewOrgId, setViewOrgId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  // Devices switched off in the main list — excluded from every reading
  // everywhere (map, tag list, counts, history), not just hidden from the
  // map the way a tag toggle is. Persisted the same way `hiddenFromMap` is.
  const [hiddenDeviceImeis, setHiddenDeviceImeis] = useState<Set<string>>(new Set());
  const [selectedDeviceImei, setSelectedDeviceImei] = useState<string | null>(null);
  const [heatmapView, setHeatmapView] = useState(false);
  const [linkView, setLinkView] = useState(false);
  // Unlike heatmap/link, this one is remembered across sessions — see the
  // preferences load/save effects below.
  const [geofencesView, setGeofencesView] = useState(false);
  const [geofences, setGeofences] = useState<GeofenceRegion[]>([]);
  // Bumped by every admin change, so panels reading admin-set state re-read it.
  const [adminNonce, setAdminNonce] = useState(0);
  const [heatmapHours, setHeatmapHours] = useState(72);
  const [colorMode, setColorMode] = useState<MarkerColorMode>('discovery');
  const [discoveryWindow, setDiscoveryWindow] = useState<DiscoveryWindow>('6');
  const [mainView, setMainView] = useState<MainView>('global');
  const [selectedTagId, setSelectedTagId] = useState<string | null>(null);
  const [fitNonce, setFitNonce] = useState(0);
  // Which past discovery round (the count history's `bracketAt`) the map is
  // showing instead of the live state — null means live. Owned here, not
  // inside CountPanel, because it has to reach the map.
  const [historyAt, setHistoryAt] = useState<number | null>(null);
  /** The geofence picked with "Highlight devices" — everything outside it greys out. */
  const [highlightRegionId, setHighlightRegionId] = useState<string | null>(null);
  // Which round's raw data is open, if any. Held here rather than in CountPanel
  // so the overlay is a child of the page, not of the panel's own card — see
  // CountPanel's `onShowRaw`.
  const [rawDiscoveryAt, setRawDiscoveryAt] = useState<number | null>(null);
  const [historySnapshots, setHistorySnapshots] = useState<TagSnapshot[] | null>(null);
  const [historyLinks, setHistoryLinks] = useState<LinkReading[] | null>(null);
  const [historyDevices, setHistoryDevices] = useState<DeviceRow[] | null>(null);
  const [trendTags, setTrendTags] = useState<Set<string>>(new Set());
  // Tucked out of the way by default — the map is the main event, and this is
  // a drawer for when battery history is actually wanted. Owned here (not
  // inside BatteryTrends) so a tag card's "Battery trend" button can expand
  // it, not just pick which tag it shows.
  const [trendExpanded, setTrendExpanded] = useState(false);
  const [whitelist, setWhitelist] = useState<OrgTagRow[]>([]);
  const [now, setNow] = useState(() => Date.now());
  // Guards the save effect below from firing with the fresh-state defaults
  // before the saved preferences have actually come back from the server.
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  // The org this user was last looking at, from the server — applied to
  // viewOrgId once it's actually one of the org's they can still see.
  const [savedOrgId, setSavedOrgId] = useState<string | null>(null);

  const isAdmin = auth.user?.role === 'admin';
  // A round's raw data — every stored column and which ingest path wrote it —
  // is a diagnostic view, not a client-facing one. Same rule the server applies.
  const canSeeRawData = isAdmin || auth.user?.role === 'dev';
  // A user can belong to several organisations; the dropdown only ever offers
  // the ones they're actually assigned to. An admin's dropdown offers every
  // organisation instead, regardless of their own (usually empty) membership
  // list — the server enforces both sides of this regardless of what is sent.
  const myOrgs = auth.user?.orgs ?? [];
  const availableOrgs = isAdmin ? orgs : myOrgs;
  const orgId = viewOrgId ?? availableOrgs[0]?.id ?? null;
  const canSeeData = orgId !== null;

  // Undefined (not an empty array) when nothing is excluded — the server's
  // own convention for "no filter, every device kept", and cheaper than
  // sending every device's id back on the common case of none switched off.
  const excludeDeviceImeis = useMemo(
    () => (hiddenDeviceImeis.size > 0 ? [...hiddenDeviceImeis] : undefined),
    [hiddenDeviceImeis],
  );

  // The last three days of rounds, loaded once after the first paint (the
  // effect further down), so clicking a recent round in the count history
  // shows it straight away instead of waiting on a year-long snapshot query
  // per click. A round newer than the copy fetches a fresh one; one older than
  // three days still asks the server for that round on its own.
  const [snapHistory, setSnapHistory] = useState<{ key: string; data: SnapshotHistory } | null>(null);
  const snapHistoryKey = `${orgId ?? ''}|${excludeDeviceImeis?.join(',') ?? ''}`;
  const snapHistoryCurrent = snapHistory?.key === snapHistoryKey ? snapHistory.data : null;
  const needsNewerHistory = historyAt !== null && snapHistoryCurrent !== null && historyAt > snapHistoryCurrent.to;
  const historyLocal = useMemo(() => {
    if (historyAt === null || !snapHistoryCurrent) return null;
    if (historyAt <= snapHistoryCurrent.from || historyAt > snapHistoryCurrent.to) return null;
    return snapshotsAt(snapHistoryCurrent, historyAt);
  }, [historyAt, snapHistoryCurrent]);
  const historyCovered = historyLocal !== null;

  // Tags are never time-filtered — every whitelisted tag always shows its
  // latest known state, so the fetch window here is just a generous ceiling,
  // not a user-facing setting. The heatmap gets its own window below.
  // New data announces itself rather than being polled for: a campaign landing
  // on the server bumps `dataNonce`, which is what the fetch below re-runs on.
  // The poll underneath it is a fallback, not the mechanism.
  const live = useLiveEvents(orgId, canSeeData);
  const { snapshots, links, devices, loading, hasLoaded, error, refresh } = useSnapshots(
    orgId,
    SNAPSHOT_WINDOW_HOURS,
    canSeeData,
    excludeDeviceImeis,
    live.dataNonce,
    live.connected,
  );
  const heatPoints = useHeatPoints(orgId, heatmapHours, heatmapView);

  // "3h ago" has to keep counting without a refetch, so the clock the list and
  // card format against ticks on its own.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  // A different organisation invalidates whatever past round was showing —
  // its history belongs to the org that was picked when it loaded.
  useEffect(() => {
    setHistoryAt(null);
    setHighlightRegionId(null);
  }, [orgId]);

  // Fetches the whitelist's state as of the picked round — same shape as the
  // live snapshots, so the map can show it through the very same prop. Only
  // for a round the preloaded last three days don't cover (see `historyLocal`).
  useEffect(() => {
    if (historyAt === null || !orgId || historyCovered) {
      setHistorySnapshots(null);
      setHistoryLinks(null);
      return;
    }
    let cancelled = false;
    api
      .fetchSnapshotsAt(orgId, historyAt, excludeDeviceImeis)
      .then((res) => {
        if (!cancelled) {
          setHistorySnapshots(res.snapshots);
          setHistoryLinks(res.links);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHistorySnapshots([]);
          setHistoryLinks([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [historyAt, orgId, excludeDeviceImeis, historyCovered]);

  // Same idea for the readers themselves — the purple marker for a past round
  // belongs at wherever that reader actually was then, not its live position.
  useEffect(() => {
    if (historyAt === null || !orgId) {
      setHistoryDevices(null);
      return;
    }
    let cancelled = false;
    api
      .fetchDevicesAt(orgId, historyAt)
      .then((res) => {
        if (!cancelled) setHistoryDevices(res.devices);
      })
      .catch(() => {
        if (!cancelled) setHistoryDevices([]);
      });
    return () => {
      cancelled = true;
    };
  }, [historyAt, orgId]);

  useEffect(() => {
    if (!isAdmin) {
      setOrgsLoaded(true);
      return;
    }
    api
      .fetchOrgs()
      .then((res) => setOrgs(res.orgs))
      .catch(() => setOrgs([]))
      .finally(() => setOrgsLoaded(true));
  }, [isAdmin, showAdmin]);

  // Re-fetched on `tagNonce` too, because a tag switched off is now an
  // organisation-wide change: whoever else has this org open has to see the
  // count move, not just the browser that clicked.
  useEffect(() => {
    if (!canSeeData) return;
    api
      .fetchOrgTags(orgId)
      .then((res) => setWhitelist(res.tags))
      .catch(() => setWhitelist([]))
      .finally(() => setLoadedWhitelistOrgId(orgId));
  }, [canSeeData, orgId, live.tagNonce]);

  /**
   * Which tags are switched off, straight off the whitelist rather than held
   * separately — there is one answer per organisation now, and it lives on the
   * server, so keeping a local copy in step would be the only way to get it
   * wrong.
   */
  const hiddenFromMap = useMemo(
    () => new Set(whitelist.filter((t) => t.hidden).map((t) => t.tagId)),
    [whitelist],
  );

  // Loads once per organisation, and again whenever "Refresh" pulls fresh
  // ones in from the platform — pulled out to a function rather than left
  // inline in the effect so the refresh handler further down can call it too.
  const loadGeofences = useCallback((): void => {
    if (!canSeeData) {
      setGeofences([]);
      return;
    }
    api.fetchGeofences(orgId).then((res) => setGeofences(res.geofences)).catch(() => setGeofences([]));
    // `geofenceNonce` is in the dependency list, not the body: a reader's
    // events feed carries its geofences, so they change when it is re-read.
  }, [canSeeData, orgId, live.geofenceNonce]);

  useEffect(loadGeofences, [loadGeofences]);

  // LoRaWAN gateways that heard this organisation's tags: empty for a mesh-only
  // one. Re-read with the data, since each uplink can bring a new gateway.
  const [gateways, setGateways] = useState<LoRaWanGateway[]>([]);
  useEffect(() => {
    if (!canSeeData) {
      setGateways([]);
      return;
    }
    api.fetchGateways(orgId).then((res) => setGateways(res.gateways)).catch(() => setGateways([]));
  }, [canSeeData, orgId, live.dataNonce, adminNonce]);

  // Whether this is a LoRaWAN organisation, whose map also shows the public
  // gateways in view.
  const [publicGatewaysOn, setPublicGatewaysOn] = useState(false);
  // Whether its tags report over TTN one uplink at a time: the count history
  // then lists uplinks ungrouped, a fix in a tag's own newest uplink is
  // "latest", and link view pulses from each tag to the gateways that heard it.
  const [ttnOrg, setTtnOrg] = useState(false);
  useEffect(() => {
    if (!canSeeData) {
      setPublicGatewaysOn(false);
      setTtnOrg(false);
      return;
    }
    let cancelled = false;
    api
      .fetchDiscoveryMode(orgId)
      .then((res) => {
        if (cancelled) return;
        setPublicGatewaysOn(res.publicGateways);
        setTtnOrg(res.ttn === true);
      })
      .catch(() => {
        if (cancelled) return;
        setPublicGatewaysOn(false);
        setTtnOrg(false);
      });
    return () => {
      cancelled = true;
    };
  }, [canSeeData, orgId, adminNonce]);

  // A right-click "Add gateway here", waiting on its name.
  const [gatewayDraftAt, setGatewayDraftAt] = useState<{ lat: number; lon: number } | null>(null);

  // The gateways that heard the selected tag's newest uplink — skipped
  // entirely while the organisation has no gateways at all.
  const [tagGateways, setTagGateways] = useState<GatewayReception[]>([]);
  useEffect(() => {
    if (!canSeeData || !selectedTagId || gateways.length === 0) {
      setTagGateways([]);
      return;
    }
    let cancelled = false;
    api
      .fetchTagGateways(orgId, selectedTagId)
      .then((res) => !cancelled && setTagGateways(res.receptions))
      .catch(() => !cancelled && setTagGateways([]));
    return () => {
      cancelled = true;
    };
  }, [canSeeData, orgId, selectedTagId, gateways.length, live.dataNonce]);

  // Link view in a TTN organisation: every tag's newest uplink and the
  // gateways that heard it, as of the round being browsed.
  const [gatewayLinks, setGatewayLinks] = useState<TagGatewayLink[]>([]);
  useEffect(() => {
    if (!canSeeData || !ttnOrg || !linkView) {
      setGatewayLinks([]);
      return;
    }
    let cancelled = false;
    api
      .fetchTagGatewayLinks(orgId, historyAt ?? undefined)
      .then((res) => !cancelled && setGatewayLinks(res.links))
      .catch(() => !cancelled && setGatewayLinks([]));
    return () => {
      cancelled = true;
    };
  }, [canSeeData, orgId, ttnOrg, linkView, historyAt, live.dataNonce]);

  // The main tag-list toggle, the marker-colour legend, and the last org
  // looked at are this user's own preferences, not this session's — loaded
  // once on login so they carry over from wherever they were last left,
  // saved back on every change.
  useEffect(() => {
    let cancelled = false;
    api
      .fetchPreferences()
      .then((res) => {
        if (cancelled) return;
        setColorMode(res.preferences.colorMode);
        setSavedOrgId(res.preferences.lastOrgId);
        setGeofencesView(res.preferences.geofencesView);
        setHiddenDeviceImeis(new Set(res.preferences.hiddenDeviceImeis));
      })
      .finally(() => {
        if (!cancelled) setPrefsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Applied once, and only once it's actually one of the orgs this user can
  // currently see — a stale saved org (deleted, or access since revoked)
  // just falls through to the ordinary "first available" default instead.
  useEffect(() => {
    if (!prefsLoaded || savedOrgId === null || viewOrgId !== null) return;
    if (availableOrgs.some((org) => org.id === savedOrgId)) setViewOrgId(savedOrgId);
  }, [prefsLoaded, savedOrgId, availableOrgs, viewOrgId]);

  // True once `orgId` has settled on its final value — the effect above will
  // never again change it, either because there was no saved org to restore,
  // it's already been applied, or it doesn't match anything this user can
  // see. Gating on this (not just `prefsLoaded`) is what stops the app
  // rendering the first-available org for a moment before jumping to the
  // actually-remembered one.
  const orgSelectionResolved =
    prefsLoaded &&
    orgsLoaded &&
    (savedOrgId === null || viewOrgId !== null || !availableOrgs.some((org) => org.id === savedOrgId));

  // Nothing is shown until every piece the first paint depends on — the
  // resolved org, its whitelist, and its snapshots — has actually arrived, so
  // there is never a moment showing the wrong org or an empty, unfitted map.
  const dataReady =
    orgSelectionResolved && (!canSeeData || (loadedWhitelistOrgId === orgId && hasLoaded));

  useEffect(() => {
    if (!prefsLoaded) return;
    void api
      .savePreferences({
        colorMode,
        lastOrgId: orgId,
        geofencesView,
        hiddenDeviceImeis: [...hiddenDeviceImeis],
      })
      .catch(() => {});
  }, [prefsLoaded, colorMode, orgId, geofencesView, hiddenDeviceImeis]);

  // Loads `snapHistory` once the first paint is done (see its declaration).
  useEffect(() => {
    if (!orgId || !dataReady) return;
    if (snapHistoryCurrent && !needsNewerHistory) return;
    let cancelled = false;
    api
      .fetchSnapshotHistory(orgId, HISTORY_PRELOAD_HOURS, excludeDeviceImeis)
      .then((data) => {
        if (!cancelled) setSnapHistory({ key: snapHistoryKey, data });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // `snapHistoryCurrent` is left out on purpose: its arrival must not refetch it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orgId, dataReady, snapHistoryKey, needsNewerHistory]);

  // Every tag starts toggled on in the battery trend, once per organisation —
  // not on every whitelist refetch, so a deliberate "None" or a manual toggle
  // isn't quietly overwritten a minute later.
  const trendTagsInitFor = useRef<string | null>(null);
  useEffect(() => {
    if (whitelist.length === 0 || trendTagsInitFor.current === orgId) return;
    trendTagsInitFor.current = orgId;
    setTrendTags(new Set(whitelist.map((t) => t.tagId)));
  }, [whitelist, orgId]);

  /** The sidebar list: every tag, search-filtered only — never by age — newest seen first. */
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = needle
      ? snapshots.filter(
          (tag: TagSnapshot) =>
            tag.tagId.toLowerCase().includes(needle) || (tag.label ?? '').toLowerCase().includes(needle),
        )
      : snapshots;
    return [...filtered].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }, [snapshots, query]);

  // What the map actually plots: the live state, unless a past discovery
  // round is picked, in which case it's that round's snapshot instead — same
  // shape, same search/hide filters, just a different source array. This is
  // the only thing that changes when browsing history; the map's own pan and
  // zoom are never touched by it (see MapView's markers effect).
  const mapSourceSnapshots =
    historyAt !== null ? (historyLocal?.snapshots ?? historySnapshots ?? snapshots) : snapshots;
  const mapSourceLinks = historyAt !== null ? (historyLocal?.links ?? historyLinks ?? links) : links;
  // Devices come back unfiltered (the list shows every reader dimmed, not
  // hidden) — the map, unlike the list, has to actually drop the marker for
  // one switched off, same as it drops that reader's tags.
  const mapSourceDevices = useMemo(
    () => (historyAt !== null && historyDevices !== null ? historyDevices : devices).filter((d) => !hiddenDeviceImeis.has(d.imei)),
    [historyAt, historyDevices, devices, hiddenDeviceImeis],
  );
  const mapVisible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle
      ? mapSourceSnapshots.filter(
          (tag: TagSnapshot) =>
            tag.tagId.toLowerCase().includes(needle) || (tag.label ?? '').toLowerCase().includes(needle),
        )
      : mapSourceSnapshots;
  }, [mapSourceSnapshots, query]);
  /** The map's markers: the same list, minus whatever the per-tag toggle hid. */
  const mapTags = useMemo(() => mapVisible.filter((tag) => !hiddenFromMap.has(tag.tagId)), [mapVisible, hiddenFromMap]);

  // The same per-tag list toggle also decides what counts as "toggled on" for
  // the unique-tag count and the alerts panel — a tag switched off is left out
  // of both, the same way it's left off the map.
  const toggledSnapshots = useMemo(() => snapshots.filter((s) => !hiddenFromMap.has(s.tagId)), [snapshots, hiddenFromMap]);
  const watchedTagIds = useMemo(() => new Set(toggledSnapshots.map((s) => s.tagId)), [toggledSnapshots]);
  // The live latest reading's bracket, regardless of what's being browsed. The
  // count panel only uses it as a "new round landed" signal; the time it shows
  // beside LIVE is the latest discovery's real time, fetched by the panel.
  const latestDiscoveryAt = useMemo(
    () => (toggledSnapshots.length > 0 ? Math.max(...toggledSnapshots.map((s) => s.lastSeenAt)) : null),
    [toggledSnapshots],
  );

  // What the count panel's own fraction counts against — whatever the map is
  // actually showing, live or a past round; the discovery-state legend no
  // longer shares this with the fraction (it colours strictly by the round
  // being shown, not by the fraction's own selectable window — see MapView).
  const mapToggledSnapshots = useMemo(
    () => mapSourceSnapshots.filter((s) => !hiddenFromMap.has(s.tagId)),
    [mapSourceSnapshots, hiddenFromMap],
  );
  // Every toggled-on tag lands in a geofence automatically (see
  // `allocateTagsToGeofences`), and each geofence's bubble counts the tags the
  // count panel itself counts — same set, same window, same round.
  const geofenceInfo = useMemo(() => {
    if (geofences.length === 0) return null;
    const refNow = historyAt ?? now;
    const allocations = allocateTagsToGeofences(mapToggledSnapshots, mapSourceDevices, geofences, discoveryWindow, refNow);
    return geofenceStats(allocations, geofences, checkedInTagIds(mapToggledSnapshots, discoveryWindow, refNow));
  }, [geofences, mapToggledSnapshots, mapSourceDevices, discoveryWindow, historyAt, now]);
  // A geofence that has gone away (another org, a re-read feed) can't stay highlighted.
  const activeHighlight = highlightRegionId !== null && geofenceInfo?.has(highlightRegionId) ? highlightRegionId : null;
  // What "Recentre" frames to on either map: every org tag's own position,
  // regardless of the list's toggles or search — unlike the global map's
  // "fit to shown", this is a fixed reference point, not a filtered one.
  const orgPoints = useMemo(
    () => snapshots.filter((s) => s.lat !== null && s.lon !== null).map((s) => [s.lat as number, s.lon as number] as [number, number]),
    [snapshots],
  );

  const selected = visible.find((t) => t.tagId === selectedTagId) ?? null;
  const selectedDeviceSource = historyAt !== null && historyDevices !== null ? historyDevices : devices;
  const selectedDevice = selectedDeviceSource.find((d) => d.imei === selectedDeviceImei) ?? null;

  /**
   * Switching a tag off is a write, not a local toggle. It says "this one is
   * known to be inactive — stop counting it", which is true for the whole
   * organisation, so 27/28 becomes 27/27 on every screen looking at this org
   * rather than only on the one that clicked.
   *
   * The list the server returns is applied directly instead of being guessed
   * at first: the round trip is one small request, and an optimistic update
   * here would be a second place for the answer to live.
   */
  const toggleMapVisibility = useCallback(
    (tagId: string): void => {
      if (!orgId) return;
      const hidden = !hiddenFromMap.has(tagId);
      void api
        .setOrgTagHidden(orgId, tagId, hidden)
        .then((res) => setWhitelist(res.tags))
        .catch(() => {});
    },
    [orgId, hiddenFromMap],
  );

  const toggleDevice = useCallback((imei: string): void => {
    setHiddenDeviceImeis((prev) => {
      const next = new Set(prev);
      if (next.has(imei)) next.delete(imei);
      else next.add(imei);
      return next;
    });
  }, []);

  // A tag and a device card never show at once — selecting one clears the other.
  const selectTag = useCallback((tagId: string | null): void => {
    setSelectedTagId(tagId);
    setSelectedDeviceImei(null);
  }, []);

  const selectDevice = useCallback((imei: string): void => {
    setSelectedDeviceImei(imei);
    setSelectedTagId(null);
  }, []);

  const selectHistory = useCallback((bracketAt: number): void => {
    setHistoryAt(bracketAt);
  }, []);

  const goLive = useCallback((): void => {
    setHistoryAt(null);
  }, []);

  const toggleTrendTag = useCallback((tagId: string): void => {
    setTrendTags((prev) => {
      const next = new Set(prev);
      if (next.has(tagId)) next.delete(tagId);
      else next.add(tagId);
      return next;
    });
  }, []);

  // Every hook above still runs on every render regardless — only the JSX
  // this returns is held back, so nothing half-loaded (the wrong org, an
  // empty unfitted map) is ever painted.
  if (!dataReady) return <LoadingScreen />;

  return (
    <div id="app">
      <header>
        <button className="mark" onClick={() => window.location.reload()} title="Reload the page">
          <img className="mark-logo" src="/farmranger-wordmark-notag-white.svg" alt="FarmRanger" width="139" height="36" />
          <span className="mark-product">Tags</span>
        </button>

        <div className="tally">
          <b>{whitelist.length}</b> tags · <b>{devices.length}</b> devices
          {loading && ' · loading…'}
          {error && <span className="status-error"> · {error}</span>}
        </div>

        <div className="header-right">
          {availableOrgs.length > 1 && (
            <select
              className="pill"
              value={orgId ?? ''}
              onChange={(e) => {
                setViewOrgId(e.target.value || null);
                setSelectedTagId(null);
                setSelectedDeviceImei(null);
                setTrendTags(new Set());
              }}
              title={isAdmin ? 'Look at another organisation' : 'Switch organisation'}
            >
              {availableOrgs.map((org) => (
                <option key={org.id} value={org.id}>
                  {org.name}
                </option>
              ))}
            </select>
          )}

          {isAdmin && (
            <button className="pill" onClick={() => setShowAdmin(true)}>
              Admin
            </button>
          )}
          <button className="pill" onClick={() => void auth.logout()}>
            {auth.user?.username} · log out
          </button>
        </div>
      </header>

      <aside>
        <ViewPanel view={mainView} onChange={setMainView} />
        <div className="aside-body">
          <div className="filters">
            <button
              className="pill"
              style={{ width: '100%' }}
              data-on={geofencesView ? '1' : '0'}
              onClick={() => setGeofencesView((v) => !v)}
              title="Geofence boundaries read off each reader's own events feed"
            >
              Enable Geofences
            </button>

            {mainView === 'global' && (
              <div className="filter-row-split">
                <button
                  className="pill"
                  data-on={heatmapView ? '1' : '0'}
                  disabled={linkView}
                  onClick={() => setHeatmapView((v) => !v)}
                  title={linkView ? 'Turn off Link view to use this' : undefined}
                >
                  Heatmap view
                </button>
                <button
                  className="pill"
                  data-on={linkView ? '1' : '0'}
                  disabled={heatmapView}
                  onClick={() => setLinkView((v) => !v)}
                  title={
                    heatmapView
                      ? 'Turn off Heatmap view to use this'
                      : ttnOrg
                        ? "Lines from each tag to the gateways that heard its latest uplink"
                        : 'Dotted lines from each tag in the latest discovery to the tag its data relayed through'
                  }
                >
                  Link view
                </button>
              </div>
            )}

            {mainView === 'global' && (
              <select
                value={heatmapHours}
                disabled={!heatmapView}
                onChange={(e) => setHeatmapHours(Number(e.target.value))}
                title={heatmapView ? 'Heatmap window' : 'Turn on Heatmap view to use this'}
              >
                {HEATMAP_WINDOWS.map((w) => (
                  <option key={w.hours} value={w.hours}>
                    {w.label}
                  </option>
                ))}
              </select>
            )}

            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="tag id or label"
              autoComplete="off"
            />
          </div>

          {!canSeeData && !isAdmin && <OrgRequestPanel />}
          {canSeeData && <ModeMismatchPanel orgId={orgId} liveNonce={live.dataNonce + adminNonce} />}
          <DeviceList
            devices={devices}
            selectedDeviceImei={selectedDeviceImei}
            onSelect={selectDevice}
            hiddenDeviceImeis={hiddenDeviceImeis}
            onToggle={toggleDevice}
          />
          <TagList
            snapshots={visible}
            selectedTagId={selectedTagId}
            onSelect={selectTag}
            now={now}
            hiddenFromMap={hiddenFromMap}
            onToggleMapVisibility={toggleMapVisibility}
          />
        </div>
      </aside>

      <MapView
        mode={mainView}
        snapshots={mapTags}
        selectedTagId={selectedTagId}
        onSelect={selectTag}
        fitNonce={fitNonce}
        autoFitKey={orgId}
        heatmapView={heatmapView}
        heatPoints={heatPoints}
        linkView={linkView}
        linkReadings={mapSourceLinks}
        devices={mapSourceDevices}
        onSelectDevice={selectDevice}
        selectedDeviceImei={selectedDeviceImei}
        geofences={geofences}
        geofencesView={geofencesView}
        geofenceStats={geofenceInfo}
        highlightRegionId={activeHighlight}
        onHighlightChange={setHighlightRegionId}
        gateways={gateways}
        selectedTagGateways={tagGateways}
        onAddGateway={isAdmin && orgId ? (lat, lon) => setGatewayDraftAt({ lat, lon }) : undefined}
        showPublicGateways={publicGatewaysOn}
        lorawan={ttnOrg}
        gatewayLinks={gatewayLinks}
        colorMode={colorMode}
        gpsWindow={discoveryWindow}
        historyAt={historyAt}
        orgId={orgId}
        movementSnapshots={toggledSnapshots}
        orgPoints={orgPoints}
      >
        <div className="map-topleft">
          <CountPanel
            snapshots={mapToggledSnapshots}
            now={historyAt ?? now}
            orgId={orgId}
            windowChoice={discoveryWindow}
            onWindowChange={setDiscoveryWindow}
            historyAt={historyAt}
            onSelectHistory={selectHistory}
            onSelectTag={selectTag}
            lorawan={ttnOrg}
            onGoLive={goLive}
            latestDiscoveryAt={latestDiscoveryAt}
            excludeDeviceImeis={excludeDeviceImeis}
            canSeeRawData={canSeeRawData}
            onShowRaw={setRawDiscoveryAt}
            liveNonce={live.dataNonce}
            streamConnected={live.connected}
          />
          <AlertsPanel
            watchedTagIds={watchedTagIds}
            snapshots={snapshots}
            tags={whitelist}
            now={now}
            onSelectTag={selectTag}
            orgId={orgId}
            liveNonce={live.dataNonce}
          />
          {selectedDevice && <DeviceCard device={selectedDevice} now={historyAt ?? now} onClose={() => setSelectedDeviceImei(null)} />}
          {selected && (
            <TagCard
              tag={selected}
              devices={devices}
              now={now}
              onClose={() => setSelectedTagId(null)}
              gateways={tagGateways}
              onShowTrend={(tagId) => {
                setTrendTags(new Set([tagId]));
                setTrendExpanded(true);
              }}
            />
          )}
        </div>
        <MapLegend mode={colorMode} onChange={setColorMode} gpsWindow={discoveryWindow} />
      </MapView>

      <BatteryTrends
        orgId={orgId}
        tags={whitelist}
        selected={trendTags}
        onToggle={toggleTrendTag}
        onSelectOnly={(ids) => setTrendTags(new Set(ids))}
        expanded={trendExpanded}
        onToggleExpanded={() => setTrendExpanded((v) => !v)}
      />

      {showAdmin && auth.user && (
        <AdminPanel
          currentUserId={auth.user.id}
          onClose={() => setShowAdmin(false)}
          onDataChanged={() => {
            refresh();
            setAdminNonce((n) => n + 1);
          }}
        />
      )}

      {gatewayDraftAt && orgId && (
        <GatewayModal
          orgName={availableOrgs.find((o) => o.id === orgId)?.name ?? 'this organisation'}
          lat={gatewayDraftAt.lat}
          lon={gatewayDraftAt.lon}
          onClose={() => setGatewayDraftAt(null)}
          onSave={async (draft) => {
            await api.createManualGateway({ orgId, ...draft });
            setAdminNonce((n) => n + 1);
          }}
        />
      )}

      {rawDiscoveryAt !== null && (
        <DiscoveryRawModal
          bracketAt={rawDiscoveryAt}
          orgId={orgId}
          excludeDeviceImeis={excludeDeviceImeis}
          onClose={() => setRawDiscoveryAt(null)}
        />
      )}
    </div>
  );
}
