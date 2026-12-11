// Pure helpers for the offline scan queue; no DOM or IndexedDB, so Node tests can import them.

export const BATCH_SIZE = 200;

/** Only the signed-in user's entries for this event are synced, so scanned_by stays truthful. */
export const entriesFor = (entries, userId, eventId) =>
  entries.filter(e => e.user_id === userId && e.event_id === eventId);

/** Batches in captured order; equal times keep their array order. */
export function chunk(entries, size = BATCH_SIZE) {
  const sorted = [...entries].sort((a, b) => a.scanned_at - b.scanned_at);
  const out = [];
  for (let i = 0; i < sorted.length; i += size) out.push(sorted.slice(i, i + size));
  return out;
}

/** Server clock minus the local clock, from an HTTP Date header; 0 when it cannot be read. */
export function clockOffset(dateHeader, localNow) {
  const server = dateHeader ? Date.parse(dateHeader) : NaN;
  return Number.isFinite(server) ? server - localNow : 0;
}

export const correctedNow = (offset, localNow) => localNow + offset;

/**
 * The client_ids of a sent chunk that may leave the queue. An INTERNAL answer means the server rolled the
 * scan back without recording it, so that entry stays queued for the next sync.
 */
export function removable(part, results) {
  const sent = new Set(part.map(e => e.client_id));
  return results.filter(r => sent.has(r.client_id) && r.code !== 'INTERNAL').map(r => r.client_id);
}

export function summarize(results) {
  const counts = {};
  for (const r of results) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return { counts, problems: results.filter(r => r.status !== 'OK') };
}
