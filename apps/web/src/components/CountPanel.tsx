import { useEffect, useRef, useState } from 'react';
import {
  checkedInTagIds,
  DISCOVERY_WINDOWS,
  type DiscoveryCountPoint,
  type DiscoveryWindow,
  type LoRaWanUplinkRow,
  type TagSnapshot,
} from '@tagexplore/core';
import * as api from '../api.js';

interface Props {
  /**
   * Whatever the fraction actually counts against — the live toggled-on set
   * when showing live, or the browsed round's own set otherwise, same as
   * what the map itself is plotting. `snapshots.length` is the fraction's
   * denominator: tags in that set, not the whole whitelist.
   */
  snapshots: TagSnapshot[];
  /** The reference time `windowChoice`'s numeric windows count back from —
   *  the browsed round's own time while browsing history, live "now" otherwise. */
  now: number;
  orgId: string | null;
  /**
   * Lifted up to `App` rather than owned here: the discovery-state legend
   * colours markers by the same checked-in set this fraction counts, so both
   * need to agree on which window is picked.
   */
  windowChoice: DiscoveryWindow;
  onWindowChange: (window: DiscoveryWindow) => void;
  /** Which past discovery round the map is currently showing — `null` means
   *  the live/latest state, which is also what the LIVE badge reflects. */
  historyAt: number | null;
  onSelectHistory: (bracketAt: number) => void;
  /**
   * Tags report over TTN one uplink at a time, each on its own schedule, so
   * grouping them into rounds says nothing: the history lists every uplink
   * on its own instead, and picking one shows the map as of it with its tag
   * selected.
   */
  lorawan?: boolean;
  onSelectTag?: (tagId: string) => void;
  onGoLive: () => void;
  /** The live latest reading's bracket, from the tag snapshots. Not shown —
   *  it only tells this panel a new round has landed and it should refetch. */
  latestDiscoveryAt: number | null;
  /** Devices switched off in the main list — the count history's own fetch
   *  needs this too, since it comes from a separate query than `snapshots`. */
  excludeDeviceImeis?: string[];
  /**
   * Whether this account may open a round's raw data — `dev` and `admin` only.
   * The server enforces the same rule; this just keeps the icon off a client's
   * screen instead of offering them a button that answers 403.
   */
  canSeeRawData: boolean;
  /**
   * Opens a round's raw data. Owned by `App` rather than rendered here: this
   * panel sits inside a `.card`, whose `backdrop-filter` makes it the
   * containing block for anything `position: fixed` inside it — a full-screen
   * overlay opened from here would be trapped in the 272px card.
   */
  onShowRaw: (bracketAt: number) => void;
  /**
   * Bumped whenever the live stream says this org has new data. The history
   * list needs it as well as `latestDiscoveryAt`, because a round that adds no
   * *whitelisted* tag leaves that unchanged while still being a new row here.
   */
  liveNonce: number;
  /** Whether the live stream is up — what the LIVE badge actually reports. */
  streamConnected: boolean;
}

/** Rows per history fetch; scrolling near the bottom fetches the next page back. */
const HISTORY_PAGE = 50;
/** How close to the bottom (px) the scroll has to get before the next page loads. */
const LOAD_MORE_THRESHOLD = 40;

function timestamp(ms: number): string {
  return new Date(ms).toLocaleString('en-ZA', { timeZone: 'Africa/Johannesburg', hour12: false });
}

/** Day, month and time to the second — short enough to leave an uplink row room for its tag. */
function shortTimestamp(ms: number): string {
  return new Date(ms).toLocaleString('en-ZA', {
    timeZone: 'Africa/Johannesburg',
    hour12: false,
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/** e.g. `1m26s`, or `59s` under a minute. What the number *measures* depends on
 *  how the round arrived — the firmware's own campaign timer on a pushed round,
 *  the old bracket-to-last-block estimate on a scraped one. */
function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m${String(s).padStart(2, '0')}s`;
}

/**
 * Every whitelisted tag already loads with its own latest reading regardless
 * of the window picked here, so "how many unique tags" is just counting that
 * already-loaded set two ways — no extra request for either "latest" or an
 * hour window. Only the scrollable history (one row per past discovery round)
 * needs its own fetch, and only once asked for.
 */
export function CountPanel({
  snapshots,
  now,
  orgId,
  windowChoice,
  onWindowChange,
  historyAt,
  onSelectHistory,
  lorawan = false,
  onSelectTag,
  onGoLive,
  latestDiscoveryAt,
  excludeDeviceImeis,
  canSeeRawData,
  onShowRaw,
  liveNonce,
  streamConnected,
}: Props): JSX.Element {
  const [showHistory, setShowHistory] = useState(false);
  const [history, setHistory] = useState<DiscoveryCountPoint[] | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  // False once a page comes back short — the first discovery is on screen.
  const [historyHasMore, setHistoryHasMore] = useState(true);
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false);
  // Bumped whenever the list is replaced outright (org or device filter
  // changed), so an older page still in flight isn't appended onto rows from
  // a different query.
  const historyGeneration = useRef(0);
  // The newest discovery, fetched on its own (the history list only loads
  // once asked for) so the time beside LIVE is the same real time its history
  // row shows — the arrival time for a pushed round — and so it moves on a
  // round that heard no whitelisted tag too.
  const [latest, setLatest] = useState<DiscoveryCountPoint | null>(null);
  // A TTN organisation's newest uplink, for the time beside LIVE.
  const [latestUplinkAt, setLatestUplinkAt] = useState<number | null>(null);

  const count = checkedInTagIds(snapshots, windowChoice, now).size;

  const toggleHistory = (): void => {
    if (!showHistory && history === null) {
      setHistoryLoading(true);
      const generation = historyGeneration.current;
      api
        .fetchDiscoveryCounts(orgId, HISTORY_PAGE, excludeDeviceImeis)
        .then((res) => {
          if (generation !== historyGeneration.current) return;
          setHistory(res.counts);
          setHistoryHasMore(res.counts.length === HISTORY_PAGE);
        })
        .catch(() => setHistory([]))
        .finally(() => setHistoryLoading(false));
    }
    setShowHistory((v) => !v);
  };

  const loadMoreHistory = (): void => {
    const oldest = history?.[history.length - 1]?.bracketAt;
    if (oldest === undefined || !historyHasMore || historyLoadingMore) return;
    const generation = historyGeneration.current;
    setHistoryLoadingMore(true);
    api
      .fetchDiscoveryCounts(orgId, HISTORY_PAGE, excludeDeviceImeis, oldest)
      .then((res) => {
        if (generation !== historyGeneration.current) return;
        // Filtered against the current tail rather than trusted blindly, in
        // case a live refresh reshaped the list while this page was in flight.
        setHistory((prev) => {
          if (!prev) return res.counts;
          const tail = prev[prev.length - 1]?.bracketAt ?? Infinity;
          return [...prev, ...res.counts.filter((h) => h.bracketAt < tail)];
        });
        setHistoryHasMore(res.counts.length === HISTORY_PAGE);
      })
      .catch(() => {})
      .finally(() => setHistoryLoadingMore(false));
  };

  const onHistoryScroll = (e: React.UIEvent<HTMLDivElement>): void => {
    const el = e.currentTarget;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - LOAD_MORE_THRESHOLD) loadMoreHistory();
  };

  // Once loaded, keeps itself in sync instead of going stale until the page is
  // reloaded. `latestDiscoveryAt` moves when a new round adds a whitelisted
  // tag; `liveNonce` covers the rounds that don't, which are still rows here.
  // A device switched off refetches the same way, since that changes every
  // row's own count too.
  useEffect(() => {
    let cancelled = false;
    if (lorawan) {
      api
        .fetchLoRaWanUplinks(orgId, 1)
        .then((res) => !cancelled && setLatestUplinkAt(res.uplinks[0]?.receivedAt ?? null))
        .catch(() => {});
    } else {
      setLatestUplinkAt(null);
    }
    api
      .fetchDiscoveryCounts(orgId, 1, excludeDeviceImeis)
      .then((res) => {
        if (!cancelled) setLatest(res.counts[0] ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [latestDiscoveryAt, liveNonce, orgId, excludeDeviceImeis, lorawan]);

  // A different org or device filter changes every row's count, so the list
  // starts over from the newest page rather than patching what's loaded.
  useEffect(() => {
    historyGeneration.current += 1;
    if (history === null) return;
    const generation = historyGeneration.current;
    api
      .fetchDiscoveryCounts(orgId, HISTORY_PAGE, excludeDeviceImeis)
      .then((res) => {
        if (generation !== historyGeneration.current) return;
        setHistory(res.counts);
        setHistoryHasMore(res.counts.length === HISTORY_PAGE);
      })
      .catch(() => {});
  }, [orgId, excludeDeviceImeis]);

  // A new round only touches the newest rows, so refresh the first page and
  // keep every older page already scrolled into view.
  useEffect(() => {
    if (history === null) return;
    const generation = historyGeneration.current;
    api
      .fetchDiscoveryCounts(orgId, HISTORY_PAGE, excludeDeviceImeis)
      .then((res) => {
        if (generation !== historyGeneration.current) return;
        setHistory((prev) => {
          const pageOldest = res.counts[res.counts.length - 1]?.bracketAt;
          if (!prev || pageOldest === undefined || res.counts.length < HISTORY_PAGE) return res.counts;
          return [...res.counts, ...prev.filter((h) => h.bracketAt < pageOldest)];
        });
        if (res.counts.length < HISTORY_PAGE) setHistoryHasMore(false);
      })
      .catch(() => {});
  }, [latestDiscoveryAt, liveNonce]);

  const isLive = historyAt === null;

  return (
    <div className="card count-panel">
      <div className="live-status">
        {lorawan && latestUplinkAt !== null ? (
          <span className="live-at" title="When the latest uplink arrived">
            {timestamp(latestUplinkAt)}
          </span>
        ) : latest !== null && (
          <span
            className="live-at"
            title={
              latest.receivedAt !== null
                ? "When the latest discovery round's data arrived"
                : 'Latest discovery round — scraped from the log, so this is its bracket'
            }
          >
            {timestamp(latest.receivedAt ?? latest.bracketAt)}
          </span>
        )}
        {/* Two different things, deliberately in one control: whether the map
            is showing the latest round, and whether new rounds are still
            reaching this browser. With no Refresh button to fall back on, a
            stream that has quietly died has to say so. */}
        <button
          type="button"
          className="live-badge"
          data-live={isLive ? '1' : '0'}
          data-stream={streamConnected ? 'up' : 'down'}
          onClick={onGoLive}
          title={
            !streamConnected
              ? 'Live updates are reconnecting — showing the last data that arrived'
              : isLive
                ? 'Showing the latest snapshot, updating as rounds arrive'
                : 'Jump back to the latest snapshot'
          }
        >
          <span className="live-dot" aria-hidden="true" />
          {streamConnected ? 'LIVE' : 'RECONNECTING'}
        </button>
      </div>
      <h3>
        {count}/{snapshots.length}
      </h3>
      <div className="sub">unique tags</div>

      <select value={windowChoice} onChange={(e) => onWindowChange(e.target.value as DiscoveryWindow)}>
        {DISCOVERY_WINDOWS.map((w) => (
          <option key={w.value} value={w.value}>
            {w.label}
          </option>
        ))}
      </select>

      <button className="pill" style={{ width: '100%', marginTop: 8 }} onClick={toggleHistory}>
        {showHistory ? 'Hide history' : 'Count history'}
      </button>

      {showHistory && lorawan && (
        <UplinkHistory
          orgId={orgId}
          liveNonce={liveNonce}
          historyAt={historyAt}
          onSelect={(u) => {
            onSelectHistory(u.bracketAt);
            onSelectTag?.(u.tagId);
          }}
        />
      )}

      {showHistory && !lorawan && (
        <div className="count-history" onScroll={onHistoryScroll}>
          {historyLoading ? (
            <div className="empty" style={{ padding: '10px 0' }}>
              Loading…
            </div>
          ) : history && history.length > 0 ? (
            <>
              {history.map((h) => (
                <div key={h.bracketAt} className={`count-history-row${h.bracketAt === historyAt ? ' active' : ''}`}>
                  <button
                    type="button"
                    className="count-history-pick"
                    onClick={() => onSelectHistory(h.bracketAt)}
                    title={
                      h.receivedAt !== null
                        ? `Data arrived ${timestamp(h.receivedAt)} — click to show this round's snapshot on the map`
                        : `Scraped from the log into the ${timestamp(h.bracketAt)} bracket — click to show this round's snapshot on the map`
                    }
                  >
                    {/* The exact arrival time when the unit pushed the round to
                        us; only a scraped round falls back to its bracket, which
                        is the only time it has. */}
                    <span>{timestamp(h.receivedAt ?? h.bracketAt)}</span>
                    <span className="count-history-duration">
                      {h.durationSeconds !== null ? formatDuration(h.durationSeconds) : '—'}
                    </span>
                    <span className="count-history-count">{h.count}</span>
                  </button>
                  {canSeeRawData && (
                    <button
                      type="button"
                      className="count-history-info"
                      onClick={() => onShowRaw(h.bracketAt)}
                      title="Show this round's raw data"
                      aria-label={`Raw data for the round at ${timestamp(h.receivedAt ?? h.bracketAt)}`}
                    >
                      i
                    </button>
                  )}
                </div>
              ))}
              {historyLoadingMore && (
                <div className="empty" style={{ padding: '6px 0' }}>
                  Loading more…
                </div>
              )}
            </>
          ) : (
            <div className="empty" style={{ padding: '10px 0' }}>
              No discovery history yet.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * A TTN organisation's count history: every uplink of a whitelisted tag on
 * its own row, newest first — time, tag, and how strongly and by how many
 * gateways it was heard.
 */
function UplinkHistory({
  orgId,
  liveNonce,
  historyAt,
  onSelect,
}: {
  orgId: string | null;
  liveNonce: number;
  historyAt: number | null;
  onSelect: (uplink: LoRaWanUplinkRow) => void;
}): JSX.Element {
  const [rows, setRows] = useState<LoRaWanUplinkRow[] | null>(null);
  const [hasMore, setHasMore] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const generation = useRef(0);

  useEffect(() => {
    generation.current += 1;
    setRows(null);
    setHasMore(true);
  }, [orgId]);

  // New uplinks only touch the top: refresh the first page and keep older
  // pages already scrolled into view.
  useEffect(() => {
    const gen = generation.current;
    api
      .fetchLoRaWanUplinks(orgId, HISTORY_PAGE)
      .then((res) => {
        if (gen !== generation.current) return;
        setRows((prev) => {
          const pageOldest = res.uplinks[res.uplinks.length - 1]?.receivedAt;
          if (!prev || pageOldest === undefined || res.uplinks.length < HISTORY_PAGE) return res.uplinks;
          return [...res.uplinks, ...prev.filter((u) => u.receivedAt < pageOldest)];
        });
        if (res.uplinks.length < HISTORY_PAGE) setHasMore(false);
      })
      .catch(() => setRows((prev) => prev ?? []));
  }, [orgId, liveNonce]);

  // Back to live clears the picked row.
  useEffect(() => {
    if (historyAt === null) setActiveKey(null);
  }, [historyAt]);

  const loadMore = (): void => {
    const oldest = rows?.[rows.length - 1]?.receivedAt;
    if (oldest === undefined || !hasMore || loadingMore) return;
    const gen = generation.current;
    setLoadingMore(true);
    api
      .fetchLoRaWanUplinks(orgId, HISTORY_PAGE, oldest)
      .then((res) => {
        if (gen !== generation.current) return;
        setRows((prev) => {
          const tail = prev?.[prev.length - 1]?.receivedAt ?? Infinity;
          return [...(prev ?? []), ...res.uplinks.filter((u) => u.receivedAt < tail)];
        });
        setHasMore(res.uplinks.length === HISTORY_PAGE);
      })
      .catch(() => {})
      .finally(() => setLoadingMore(false));
  };

  return (
    <div
      className="count-history"
      onScroll={(e) => {
        const el = e.currentTarget;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - LOAD_MORE_THRESHOLD) loadMore();
      }}
    >
      {rows === null ? (
        <div className="empty" style={{ padding: '10px 0' }}>
          Loading…
        </div>
      ) : rows.length === 0 ? (
        <div className="empty" style={{ padding: '10px 0' }}>
          No uplinks yet.
        </div>
      ) : (
        <>
          {rows.map((u) => (
            <div key={u.key} className={`count-history-row${u.key === activeKey && historyAt !== null ? ' active' : ''}`}>
              <button
                type="button"
                className="count-history-pick uplink"
                onClick={() => {
                  setActiveKey(u.key);
                  onSelect(u);
                }}
                title={`${u.label ? `${u.tagId} · ${u.label}` : u.tagId} — heard by ${u.gatewayCount} gateway${
                  u.gatewayCount === 1 ? '' : 's'
                }${u.rssi !== null ? `, best ${u.rssi} dBm` : ''}. Click to show the map as of this uplink.`}
              >
                <span>{shortTimestamp(u.receivedAt)}</span>
                <span className="count-history-tag">{u.label ?? u.tagId}</span>
                <span className="count-history-count">{u.rssi !== null ? `${u.rssi}` : '—'}</span>
              </button>
            </div>
          ))}
          {loadingMore && (
            <div className="empty" style={{ padding: '6px 0' }}>
              Loading more…
            </div>
          )}
        </>
      )}
    </div>
  );
}
