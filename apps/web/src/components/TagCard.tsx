import {
  AGE_LABEL,
  BATTERY_LABEL,
  batteryColor,
  batteryLevel,
  formatAge,
  positionAge,
  OTHER_ORG_READER,
  shortDeviceId,
  type DeviceRow,
  type GatewayReception,
  type TagSnapshot,
} from '@tagexplore/core';
import { MapsLinkButton } from './MapsLinkButton.js';

interface Props {
  tag: TagSnapshot;
  devices: DeviceRow[];
  now: number;
  onClose: () => void;
  onShowTrend: (tagId: string) => void;
  /** Gateways that heard the tag's newest LoRaWAN uplink; empty for a mesh-only tag. */
  gateways?: GatewayReception[];
}

const MOVEMENT: Record<number, string> = { 0: 'moving', 1: 'still' };

function timestamp(ms: number): string {
  // Johannesburg time, because that is the clock the devices and the people
  // reading this both work on — not the browser's, which may be anywhere.
  return new Date(ms).toLocaleString('en-ZA', { timeZone: 'Africa/Johannesburg', hour12: false });
}

export function TagCard({ tag, devices, now, onClose, onShowTrend, gateways = [] }: Props): JSX.Element {
  const device = devices.find((d) => d.imei === tag.sourceDeviceImei);
  const level = batteryLevel(tag.batteryMv);
  const age = positionAge(tag.fixAt, now);

  return (
    <div className="card">
      <h3>
        {tag.tagId}
        <button className="card-close pill" onClick={onClose} aria-label="Close">
          ×
        </button>
      </h3>
      <div className="sub">{tag.label ?? AGE_LABEL[age]}</div>

      <dl>
        <dt>Last seen</dt>
        <dd>{formatAge(now - tag.lastSeenAt)} ago</dd>

        <dt>Battery</dt>
        <dd>
          <i className="level-dot" style={{ background: batteryColor(tag.batteryMv) }} />
          {tag.batteryMv === null ? '—' : `${tag.batteryMv}mV`} · {BATTERY_LABEL[level]}
        </dd>

        <dt>Fix</dt>
        <dd>{tag.fixAt === null ? 'never reported' : `${formatAge(now - tag.fixAt)} ago`}</dd>

        {tag.lat !== null && tag.lon !== null && (
          <>
            <dt>Position</dt>
            <dd>
              {tag.lat.toFixed(6)}, {tag.lon.toFixed(6)}
            </dd>
          </>
        )}

        {tag.gpsAgeSeconds !== null && (
          <>
            <dt>Fix age</dt>
            <dd>{tag.gpsAgeSeconds}s at report</dd>
          </>
        )}

        <dt>Signal</dt>
        <dd>{tag.rssi === null ? '—' : `${tag.rssi} dBm`}</dd>

        {tag.hops !== null && (
          <>
            <dt>Hops</dt>
            <dd>
              {tag.hops}
              {tag.waveCount !== null && ` · wave ${tag.waveCount}`}
            </dd>
          </>
        )}

        {tag.movementState !== null && (
          <>
            <dt>Movement</dt>
            <dd>{MOVEMENT[tag.movementState] ?? tag.movementState}</dd>
          </>
        )}

        {tag.fwVersionPatch !== null && (
          <>
            <dt>Firmware</dt>
            <dd>patch {tag.fwVersionPatch}</dd>
          </>
        )}

        {tag.triggers !== null && (
          <>
            <dt>Triggers</dt>
            <dd>{tag.triggers}</dd>
          </>
        )}

        <dt>Heard by</dt>
        <dd>
          {tag.sourceDeviceImei === null ? OTHER_ORG_READER : device?.label || shortDeviceId(tag.sourceDeviceImei)}
        </dd>

        {gateways.length > 0 && (
          <>
            <dt>Gateways</dt>
            <dd>
              {gateways.map((g) => (
                <div key={g.gatewayId} title={g.lat === null ? 'This gateway does not publish its location' : undefined}>
                  {g.name ?? g.gatewayId}
                  {g.rssi !== null && ` · ${Math.round(g.rssi)} dBm`}
                  {g.lat === null && ' · location private'}
                </div>
              ))}
            </dd>
          </>
        )}

        <dt>Rounds</dt>
        <dd>{tag.readingCount} in window</dd>

        <dt>Reported</dt>
        <dd style={{ fontSize: 11 }}>{timestamp(tag.lastSeenAt)}</dd>
      </dl>

      <div className="card-actions">
        <button className="pill" onClick={() => onShowTrend(tag.tagId)}>
          Battery trend
        </button>
        {tag.lat !== null && tag.lon !== null && <MapsLinkButton lat={tag.lat} lon={tag.lon} />}
      </div>
    </div>
  );
}
