/**
 * An organisation runs one discovery mode (see `DiscoveryMode` in core), and
 * data that arrives in the other one is refused rather than mixed in: the two
 * report different things, and a map half of hop counts and half of fix ages
 * reads as neither. A refusal is never silent — it is counted in
 * `mode_mismatches`, which is the list the organisation sees.
 */

import type { DiscoveryMode, DiscoverySource } from '@tagexplore/core';
import type { Store } from '../db/index.js';

/** An unset organisation mode, or data whose mode is unknown, is accepted. */
export function modeAccepted(orgMode: DiscoveryMode | null, mode: DiscoveryMode | null | undefined): boolean {
  return orgMode === null || mode == null || orgMode === mode;
}

/**
 * Checks one arrival against its organisation's mode, and records it when it
 * is refused. Returns true when it may be stored.
 */
export function admitDiscovery(
  store: Store,
  input: {
    orgId: string;
    deviceImei: string;
    mode: DiscoveryMode | null | undefined;
    source: DiscoverySource;
    sender: string;
    detail?: string | null;
    readingCount: number;
    at: number;
  },
): boolean {
  const orgMode = store.getOrgDiscoveryMode(input.orgId);
  if (modeAccepted(orgMode, input.mode)) return true;
  store.recordModeMismatch({
    orgId: input.orgId,
    deviceImei: input.deviceImei,
    sender: input.sender,
    detail: input.detail ?? null,
    mode: input.mode as DiscoveryMode,
    source: input.source,
    readingCount: input.readingCount,
    at: input.at,
  });
  return false;
}
