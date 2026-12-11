import { HttpError } from '../errors.js';
import { wallToInstant, serverTimeZone } from '../time.js';

const WALL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const MINUTE_MS = 60_000;

/** Year, month, day, hour, minute of a 'YYYY-MM-DDTHH:MM' wall string, or null unless it names a real date and time. */
function wallParts(value) {
  const m = typeof value === 'string' && WALL_RE.exec(value);
  if (!m) return null;
  const [year, month, day, hour, minute] = m.slice(1).map(Number);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth || hour > 23 || minute > 59) return null;
  return [year, month, day, hour, minute];
}

function parseEnd(value) {
  if (value === null || value === '') return null;
  if (!wallParts(value)) throw new HttpError(400, 'WINDOW_INVALID');
  return value;
}

/**
 * Throws WINDOW_INVALID when both ends are set and from is after until. Valid wall strings are
 * fixed-width and zero-padded, so comparing them as strings compares them as times.
 */
export function assertWindowOrder(from, until) {
  if (from != null && until != null && from > until) throw new HttpError(400, 'WINDOW_INVALID');
}

/** Validity window columns from a create/edit body. Throws HttpError on bad input. */
export function parseWindow(body) {
  const { valid_from: from, valid_until: until } = body || {};
  const out = {};
  if (from !== undefined) out.valid_from = parseEnd(from);
  if (until !== undefined) out.valid_until = parseEnd(until);
  assertWindowOrder(out.valid_from, out.valid_until);
  return out;
}

/** The instant (ms) at which the wall clock of `timeZone` shows `wall`. */
export function windowInstant(wall, timeZone) {
  return wallToInstant(timeZone || serverTimeZone(), ...wallParts(wall));
}

/** Null when `at` lies inside the ticket's window (read in `event.timezone`), else NOT_YET_VALID or EXPIRED. */
export function checkWindow(ticket, event, at) {
  const validFrom = ticket.valid_from ?? ticket.section_valid_from ?? null;
  const validUntil = ticket.valid_until ?? ticket.section_valid_until ?? null;
  const window = { valid_from: validFrom, valid_until: validUntil };
  if (validFrom != null && at < windowInstant(validFrom, event.timezone)) return { status: 'NOT_YET_VALID', ...window };
  // until names a whole minute: valid through HH:MM:59.999
  if (validUntil != null && at >= windowInstant(validUntil, event.timezone) + MINUTE_MS) return { status: 'EXPIRED', ...window };
  return null;
}
