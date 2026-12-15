import { useEffect, useState } from 'react';
import {
  AGE_LABEL,
  BATTERY_LABEL,
  batteryColor,
  batteryLevel,
  batteryPercent,
  formatAge,
  positionAge,
  OTHER_ORG_READER,
  shortDeviceId,
  type DeviceRow,
  type GatewayReception,
  type TagAlert,
  type TagSnapshot,
} from '@tagexplore/core';
import * as api from '../api.js';
import { alertText } from '../format.js';
import type { TagRow } from '../useOrgData.js';
import { Sheet } from './Sheet.js';
import { MapsLinkButton } from './MapsLinkButton.js';

const MOVEMENT: Record<number, string> = { 0: 'moving', 1: 'still' };

function timestamp(ms: number): string {
  // Johannesburg time, the clock the devices and the people reading this both work on.
  return new Date(ms).toLocaleString('en-ZA', { timeZone: 'Africa/Johannesburg', hour12: false });
}

/**
 * One tag's card, with the same fields as the desktop tag card. `snap` overrides
 * the live reading while the map is showing a past round.
 */
export function TagSheet(props: {
  orgId: string;
  tagId: string;
  row: TagRow | null;
  snap?: TagSnapshot | undefined;
  devices: DeviceRow[];
  /** Hidden when the card was opened from the map itself. */
  onShowOnMap?: ((tagId: string) => void) | undefined;
  onClose: () => void;
}): JSX.Element {
  const { row } = props;
  const tag = props.snap ?? row?.snap ?? null;
  const now = props.snap ? props.snap.lastSeenAt : Date.now();
  const realNow = Date.now();
  const historic = props.snap !== undefined;

  // A LoRaWAN tag's newest uplink and the gateways that heard it. Only for
  // the live card: a past round's card would otherwise list today's gateways.
  const [gateways, setGateways] = useState<GatewayReception[]>([]);
  const viaTtn = tag?.sourceDeviceImei?.startsWith('ttn:') === true;
  useEffect(() => {
    setGateways([]);
    if (historic || !viaTtn) return;
    let cancelled = false;
    api
      .fetchTagGateways(props.orgId, props.tagId)
      .then((res) => !cancelled && setGateways(res.receptions))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [props.orgId, props.tagId, historic, viaTtn, tag?.lastSeenAt]);

  return (
    <Sheet onClose={props.onClose} label={`Tag ${props.tagId}`}>
      <div className="sheet-head">
        <div>
          <div className="sheet-title">{props.tagId}</div>
          <div className="sheet-sub">{row?.label ?? tag?.label ?? (tag ? AGE_LABEL[positionAge(tag.fixAt, realNow)] : '')}</div>
        </div>
        {!historic && row?.alert && (
          <span className="pill bad">{row.alert.kind === 'still' ? 'Still' : alertText(row.alert, realNow)}</span>
        )}
        {historic && <span className="pill">Past round</span>}
        {row?.hidden && <span className="pill">Switched off</span>}
      </div>

      {!tag ? (
        <p className="empty">No reading from this tag in the last year.</p>
      ) : (
        <>
          {!historic && row?.alert?.kind === 'still' && <StillFacts alert={row.alert} now={realNow} />}
          <TagFacts tag={tag} devices={props.devices} now={historic ? now : realNow} gateways={gateways} />
        </>
      )}

      <div className="button-row">
        {props.onShowOnMap && tag?.lat != null && (
          <button className="primary" onClick={() => props.onShowOnMap!(props.tagId)}>
            Show on map
          </button>
        )}
        {tag?.lat != null && tag.lon != null && <MapsLinkButton lat={tag.lat} lon={tag.lon} />}
      </div>
    </Sheet>
  );
}

/** For a still alert: when it went still, and whether a GPS fix has come in since. */
function StillFacts({ alert, now }: { alert: TagAlert; now: number }): JSX.Element {
  const since = alert.stillSince ?? alert.lastSeenAt;
  const fix = alert.fixAfterStill ?? null;
  return (
    <dl className="facts still-facts">
      <div>
        <dt>Still since</dt>
        <dd>
          {formatAge(now - since)} ago
          <span className="mono small">{timestamp(since)}</span>
        </dd>
      </div>
      <div>
        <dt>Fix after still</dt>
        <dd className={fix === null ? 'fix-no' : 'fix-yes'}>{fix === null ? 'No fix' : `✓ ${formatAge(now - fix)} ago`}</dd>
      </div>
    </dl>
  );
}

function TagFacts({
  tag,
  devices,
  now,
  gateways,
}: {
  tag: TagSnapshot;
  devices: DeviceRow[];
  now: number;
  gateways: GatewayReception[];
}): JSX.Element {
  const device = devices.find((d) => d.imei === tag.sourceDeviceImei);
  const level = batteryLevel(tag.batteryMv);
  const pct = batteryPercent(tag.batteryMv);

  const rows: Array<[string, React.ReactNode]> = [
    ['Last seen', `${formatAge(now - tag.lastSeenAt)} ago`],
    [
      'Battery',
      <>
        <span className="level-text">
          <i className="level-dot" style={{ background: batteryColor(tag.batteryMv) }} aria-hidden="true" />
          {tag.batteryMv === null ? '—' : `${tag.batteryMv}mV`} · {BATTERY_LABEL[level]}
        </span>
        <span className="battery-bar">
          <span style={{ width: `${pct ?? 0}%`, background: batteryColor(tag.batteryMv) }} />
        </span>
      </>,
    ],
    ['Fix', tag.fixAt === null ? 'never reported' : `${formatAge(now - tag.fixAt)} ago`],
  ];
  if (tag.lat !== null && tag.lon !== null) rows.push(['Position', <span className="mono">{`${tag.lat.toFixed(6)}, ${tag.lon.toFixed(6)}`}</span>]);
  if (tag.gpsAgeSeconds !== null) rows.push(['Fix age', `${tag.gpsAgeSeconds}s at report`]);
  rows.push(['Signal', tag.rssi === null ? '—' : `${tag.rssi} dBm`]);
  if (tag.hops !== null) rows.push(['Hops', `${tag.hops}${tag.waveCount !== null ? ` · wave ${tag.waveCount}` : ''}`]);
  if (tag.movementState !== null) rows.push(['Movement', MOVEMENT[tag.movementState] ?? String(tag.movementState)]);
  if (tag.fwVersionPatch !== null) rows.push(['Firmware', `patch ${tag.fwVersionPatch}`]);
  if (tag.triggers !== null) rows.push(['Triggers', String(tag.triggers)]);
  if (gateways.length > 0) {
    rows.push([
      'Gateways',
      <span className="gateway-list">
        {gateways.map((g) => (
          <span key={g.gatewayId}>
            {g.name ?? g.gatewayId}
            {g.rssi !== null && <span className="mono small">{`${Math.round(g.rssi)} dBm${g.snr !== null ? ` · SNR ${g.snr}` : ''}`}</span>}
          </span>
        ))}
      </span>,
    ]);
  } else {
    rows.push([
      'Heard by',
      tag.sourceDeviceImei === null ? OTHER_ORG_READER : device?.label || shortDeviceId(tag.sourceDeviceImei),
    ]);
  }
  rows.push(['Rounds', `${tag.readingCount} in window`]);
  rows.push(['Reported', <span className="mono small">{timestamp(tag.lastSeenAt)}</span>]);

  return (
    <dl className="facts">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}
