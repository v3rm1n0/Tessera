import { db } from '../db.js';
import { HttpError } from '../errors.js';

/** Section columns for capacity from a create/edit body. Throws HttpError on bad input. */
export function parseCapacity(body) {
  const { capacity } = body || {};
  if (capacity === undefined) return {};
  if (capacity === null || capacity === '') return { capacity: null };
  if (!Number.isInteger(capacity) || capacity < 1) throw new HttpError(400, 'CAPACITY_INVALID');
  return { capacity };
}

/** Null when the ticket's section has room in [since, until), else the FULL result. No until: up to now. */
export function checkCapacity(ticket, since, until = Infinity) {
  const { capacity } = db.prepare('SELECT capacity FROM sections WHERE id = ?').get(ticket.section_id);
  if (capacity == null) return null;
  // counted like the dashboard's scans_today, so the bar and the door agree
  const { admitted } = db.prepare(`
    SELECT COUNT(*) AS admitted FROM scans
    WHERE section_id = ? AND result = 'OK' AND voided_at IS NULL AND scanned_at >= ? AND scanned_at < ?
  `).get(ticket.section_id, since, until);
  return admitted >= capacity ? { status: 'FULL', capacity, admitted } : null;
}
