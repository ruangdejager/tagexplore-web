import { useEffect, useState } from 'react';
import { shortDeviceId, type DiscoveryMode, type ModeMismatchRow } from '@tagexplore/core';
import * as api from '../api.js';

/** How often the list is re-read: a refusal sends no live event of its own. */
const REFRESH_MS = 5 * 60_000;

export const MODE_LABEL: Record<DiscoveryMode, string> = {
  advanced: 'Advanced (mesh)',
  basic: 'Basic / LoRaWAN',
};

const SOURCE_LABEL = { cbor: 'push', log: 'log', ttn: 'LoRaWAN' } as const;

function ago(ms: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - ms) / 60_000));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

/**
 * Everything allocated to this organisation that reported in the discovery
 * mode it does not run. That data was refused, so this list is the only place
 * it shows: a reader or tag configured for the wrong mode is otherwise just a
 * tag that went quiet.
 */
export function ModeMismatchPanel({ orgId, liveNonce }: { orgId: string | null; liveNonce: number }): JSX.Element | null {
  const [mode, setMode] = useState<DiscoveryMode | null>(null);
  const [rows, setRows] = useState<ModeMismatchRow[]>([]);
  const [open, setOpen] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const id = window.setInterval(() => setTick((t) => t + 1), REFRESH_MS);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .fetchDiscoveryMode(orgId)
      .then((res) => {
        if (cancelled) return;
        setMode(res.mode);
        setRows(res.mismatches);
      })
      .catch(() => {
        if (!cancelled) setRows([]);
      });
    return () => {
      cancelled = true;
    };
  }, [orgId, liveNonce, tick]);

  if (rows.length === 0 || mode === null) return null;

  const senders = new Set(rows.map((r) => `${r.deviceImei}|${r.sender}`)).size;
  const now = Date.now();

  return (
    <div className="demo-banner mode-mismatch">
      <button className="mode-mismatch-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span>
          {senders} {senders === 1 ? 'device' : 'devices'} not in {MODE_LABEL[mode]} mode
        </span>
        <span aria-hidden>{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <>
          <p className="mode-mismatch-note">
            This organisation runs {MODE_LABEL[mode]} discovery. What these sent was refused and is not on the map.
          </p>
          <ul className="mode-mismatch-list">
            {rows.map((r) => (
              <li key={`${r.deviceImei}|${r.sender}|${r.mode}`}>
                <div>
                  <b>{r.sender || r.deviceLabel || `Reader ${shortDeviceId(r.deviceImei)}`}</b>
                  {r.sender && <span> via {r.deviceLabel || shortDeviceId(r.deviceImei)}</span>}
                </div>
                <div className="mode-mismatch-meta">
                  {MODE_LABEL[r.mode]} · {SOURCE_LABEL[r.source]} · {r.rejectedCount}× refused ({r.readingCount} readings) ·
                  last {ago(r.lastSeenAt, now)}
                </div>
                {r.detail && <div className="mode-mismatch-meta">{r.detail}</div>}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
