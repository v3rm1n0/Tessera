import { db, eventBoundary } from './db.js';
import { canAccessEvent } from './auth.js';
import { CODES } from './errors.js';
import { parseCodeInput, UUID_RE } from './codes.js';
import { notifyEvent } from './live.js';
import { checkCapacity } from './checks/capacity.js';
import { checkWindow } from './checks/window.js';
import { resolveStation } from './checks/station.js';

// same user re-scanning the same code within this window repeats the OK response instead of recording a DOUBLE
export const DEBOUNCE_MS = 5000;

// a queued scan may be at most this far ahead of the server clock, or this far behind the current reset boundary
const MAX_FUTURE_MS = 5 * 60_000;
const MAX_PAST_MS = 24 * 3_600_000;

/** Scan problems are 200 responses with a status the scanner UI renders; the code lets it translate them. */
export const scanError = code => ({ status: 'ERROR', code, message: CODES[code] });

/** The holder's name belongs in a scan response only when there is one. */
export const holderField = ticket => (ticket.holder ? { holder: ticket.holder } : {});

const REFUSAL_CODES = { FULL: 'SECTION_FULL', NOT_YET_VALID: 'CODE_NOT_YET_VALID', EXPIRED: 'CODE_EXPIRED' };

export const TICKET_FOR_SCAN = `
  SELECT t.uuid, t.section_id, t.holder, t.revoked_at, t.valid_from, t.valid_until,
         s.event_id, s.valid_from AS section_valid_from, s.valid_until AS section_valid_until,
         e.archived_at, e.timezone,
         CASE WHEN sub.name IS NULL THEN s.name
              ELSE s.name || ' – ' || sub.name END AS section_name
  FROM tickets t
  JOIN sections s ON s.id = t.section_id
  JOIN events e ON e.id = s.event_id
  LEFT JOIN subsections sub ON sub.id = t.subsection_id
`;

/**
 * The ticket for what was scanned or typed: a whole uuid, or the first digits of one (printed on the
 * card for entering by hand). A prefix is only looked up among the caller's own events, so it says
 * nothing about anybody else's tickets. Returns { ticket } or { error } (a scan error code).
 */
export function findTicket(input, user) {
  if (input.kind === 'full') return { ticket: db.prepare(`${TICKET_FOR_SCAN} WHERE t.uuid = ?`).get(input.uuid) };
  const matches = db.prepare(`
    ${TICKET_FOR_SCAN}
    WHERE t.uuid LIKE ? || '%'
      AND s.event_id IN (SELECT event_id FROM event_assignments WHERE user_id = ?)
    LIMIT 2
  `).all(input.prefix, user.id);
  return matches.length > 1 ? { error: 'CODE_AMBIGUOUS' } : { ticket: matches[0] };
}

const okBody = (ticket, scanId, scanNumber) => ({
  status: 'OK',
  scan_id: scanId,
  scan_number: scanNumber,
  uuid: ticket.uuid,
  section: ticket.section_name,
  ...holderField(ticket),
});

function doubleBody(ticket, scanId, first) {
  const firstBy = first?.scanned_by == null ? null
    : db.prepare('SELECT username FROM users WHERE id = ?').get(first.scanned_by);
  return {
    status: 'DOUBLE',
    scan_id: scanId,
    uuid: ticket.uuid,
    section: ticket.section_name,
    first_scanned_at: first?.scanned_at ?? null,
    first_scanned_by: firstBy?.username ?? null,
    ...holderField(ticket),
    message: `Code already scanned: ${ticket.uuid}`,
  };
}

const refusal = (ticket, { status, ...details }) => ({
  status,
  code: REFUSAL_CODES[status],
  message: CODES[REFUSAL_CODES[status]],
  uuid: ticket.uuid,
  section: ticket.section_name,
  ...holderField(ticket),
  ...details,
});

/**
 * The event day `at` falls in, as [since, until). Event days are 23 to 25 hours long, so the
 * boundary at or before since + 26 h is the next one.
 */
function eventDay(eventId, at) {
  const since = eventBoundary(eventId, new Date(at));
  return [since, eventBoundary(eventId, new Date(since + 26 * 3_600_000))];
}

/**
 * A client that lost the response to a scan sends it again with the same client_id; it gets the
 * first answer back instead of a false DOUBLE against its own scan. The DOUBLE replay names the OK
 * row recorded before it (voided or not), because that is what the first answer named.
 */
function replay(row) {
  const ticket = db.prepare(`${TICKET_FOR_SCAN} WHERE t.uuid = ?`).get(row.ticket_uuid);
  if (row.result === 'OK') return okBody(ticket, row.id, row.scan_number);
  const [since, until] = eventDay(ticket.event_id, row.scanned_at);
  const first = db.prepare(`
    SELECT scanned_by, scanned_at FROM scans
    WHERE ticket_uuid = ? AND result = 'OK' AND id < ? AND scanned_at >= ? AND scanned_at < ?
    ORDER BY id DESC LIMIT 1
  `).get(row.ticket_uuid, row.id, since, until);
  return doubleBody(ticket, row.id, first);
}

/**
 * Decides one scan and records it when it counts (OK or DOUBLE). Returns the response body.
 * `at` is when the code was read; `fromQueue` marks a scan synced from the offline queue, whose
 * time is checked against the server clock and the reset boundary.
 */
export function decideScan(user, rawCode, { at = Date.now(), clientId = null, stationId = null, fromQueue = false } = {}) {
  if (clientId != null) {
    if (typeof clientId !== 'string' || !UUID_RE.test(clientId)) return scanError('CLIENT_ID_INVALID');
    clientId = clientId.toLowerCase();
    const row = db.prepare('SELECT * FROM scans WHERE client_id = ?').get(clientId);
    if (row) return row.scanned_by === user.id ? replay(row) : scanError('CLIENT_ID_INVALID');
  }

  const input = parseCodeInput(rawCode);
  if (!input) return scanError('INVALID_CODE');

  const { ticket, error } = findTicket(input, user);
  if (error) return scanError(error);
  if (!ticket) return scanError('UNKNOWN_CODE');
  if (!canAccessEvent(user, ticket.event_id)) return scanError('NOT_AUTHORIZED_EVENT');
  if (ticket.archived_at) return scanError('EVENT_ARCHIVED');
  if (ticket.revoked_at) {
    // a revoked code is refused outright and not recorded as a scan
    return {
      status: 'REVOKED', code: 'CODE_REVOKED', message: CODES.CODE_REVOKED,
      uuid: ticket.uuid, section: ticket.section_name, ...holderField(ticket),
    };
  }

  if (fromQueue && (at > Date.now() + MAX_FUTURE_MS || at < eventBoundary(ticket.event_id) - MAX_PAST_MS)) {
    return scanError('STALE_SCAN');
  }

  const station = resolveStation(stationId, ticket.event_id);
  if (station.error) return scanError(station.error);

  const outside = checkWindow(ticket, { timezone: ticket.timezone }, at);
  if (outside) return refusal(ticket, outside);

  db.exec('BEGIN IMMEDIATE');
  let outcome;
  try {
    outcome = admit(user, ticket, at, station.stationId, clientId);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  if (outcome.recorded) notifyEvent(ticket.event_id);
  return outcome.body;
}

/** The part of a scan decision that must not interleave with another scan; runs inside BEGIN IMMEDIATE. */
function admit(user, ticket, at, stationId, clientId) {
  const [since, until] = eventDay(ticket.event_id, at);
  // voided scans are as good as never made
  const prev = db.prepare(`
    SELECT * FROM scans
    WHERE ticket_uuid = ? AND result = 'OK' AND voided_at IS NULL AND scanned_at >= ? AND scanned_at < ?
    ORDER BY scanned_at DESC LIMIT 1
  `).get(ticket.uuid, since, until);

  if (prev && prev.scanned_by === user.id && Math.abs(at - prev.scanned_at) <= DEBOUNCE_MS) {
    return { body: okBody(ticket, prev.id, prev.scan_number) };
  }

  if (prev) {
    const info = db.prepare(`
      INSERT INTO scans (ticket_uuid, section_id, scanned_by, result, scanned_at, station_id, client_id)
      VALUES (?, ?, ?, 'DOUBLE', ?, ?, ?)
    `).run(ticket.uuid, ticket.section_id, user.id, at, stationId, clientId);
    return { recorded: true, body: doubleBody(ticket, Number(info.lastInsertRowid), prev) };
  }

  const full = checkCapacity(ticket, since, until);
  if (full) return { body: refusal(ticket, full) };

  // numbers come from the highest one handed out today (voided scans included), so a number
  // taken back by an undo is never given to somebody else
  const { n } = db.prepare(`
    SELECT COALESCE(MAX(scan_number), 0) AS n FROM scans
    WHERE section_id = ? AND result = 'OK' AND scanned_at >= ? AND scanned_at < ?
  `).get(ticket.section_id, since, until);
  const scanNumber = n + 1;

  const info = db.prepare(`
    INSERT INTO scans (ticket_uuid, section_id, scanned_by, result, scan_number, scanned_at, station_id, client_id)
    VALUES (?, ?, ?, 'OK', ?, ?, ?, ?)
  `).run(ticket.uuid, ticket.section_id, user.id, scanNumber, at, stationId, clientId);
  return { recorded: true, body: okBody(ticket, Number(info.lastInsertRowid), scanNumber) };
}
