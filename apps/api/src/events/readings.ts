import type { Store } from '../db/index.js';
import type { LiveBus } from './bus.js';

/**
 * Announces a batch of new readings to every organisation it matters to.
 *
 * That is the reader's own organisation, and also every organisation whose
 * whitelist lists one of the tags in the batch: a reader is only the way a
 * tag's reading reaches the server, so a tag another organisation has
 * whitelisted is that organisation's data whichever reader carried it in.
 *
 * Those other organisations are told without the reader's IMEI. A reader stays
 * with the organisation that owns it; the signal only says "you have new
 * data", and the client re-fetches through the org-scoped endpoints, which
 * withhold it as well.
 *
 * `from` and `to` bound the brackets the batch was written into, so the
 * lookup reads only this reader's rows in that span.
 */
export function publishReadings(
  bus: LiveBus | undefined,
  store: Store,
  event: { orgId: string; imei: string; at: number; bracketAt?: number; from: number; to: number },
): void {
  if (!bus) return;
  const { orgId, imei, at, bracketAt, from, to } = event;
  bus.publish({ type: 'readings', orgId, imei, at, ...(bracketAt === undefined ? {} : { bracketAt }) });
  for (const other of store.orgsListingTagsHeardBy(imei, from, to)) {
    if (other === orgId) continue;
    bus.publish({ type: 'readings', orgId: other, imei: '', at, ...(bracketAt === undefined ? {} : { bracketAt }) });
  }
}
