import { Router } from 'express';
import { db } from '../db.js';
import { requireRole, canAccessEvent } from '../auth.js';
import { audit } from '../audit.js';
import { HttpError } from '../errors.js';
import { decideScan, scanError } from '../scan-decision.js';
import { UUID_RE } from '../codes.js';
import { notifyEvent } from '../live.js';

export const scanRouter = Router();

// a scanner may take back their own scan this long after making it (event admins may always)
export const UNDO_WINDOW_MS = 60_000;

scanRouter.post('/scan', requireRole('EVENT_ADMIN', 'SCANNER'), (req, res) => {
  const { code, client_id: clientId = null, station_id: stationId = null } = req.body || {};
  res.json(decideScan(req.user, code, { clientId, stationId }));
});

export const MAX_BATCH = 200;

const validEntry = e => e !== null && typeof e === 'object'
  && Number.isInteger(e.scanned_at)
  && typeof e.client_id === 'string' && UUID_RE.test(e.client_id);

/**
 * Syncs scans an offline phone queued. Each entry is decided on its own at its captured time, in
 * captured order, so the earliest capture gets the last place in a full section.
 */
scanRouter.post('/scan/batch', requireRole('EVENT_ADMIN', 'SCANNER'), (req, res) => {
  const { scans } = req.body || {};
  if (!Array.isArray(scans)) throw new HttpError(400, 'INVALID_REQUEST');
  if (scans.length > MAX_BATCH) throw new HttpError(400, 'BATCH_TOO_LARGE');
  if (!scans.every(validEntry)) throw new HttpError(400, 'INVALID_REQUEST');

  // Array.prototype.sort is stable, so equal times keep the order the phone sent them in
  const ordered = [...scans].sort((a, b) => a.scanned_at - b.scanned_at);
  const results = ordered.map(({ code, scanned_at: at, client_id: clientId, station_id: stationId = null }) => {
    try {
      return { client_id: clientId, ...decideScan(req.user, code, { at, clientId, stationId, fromQueue: true }) };
    } catch (err) {
      // decideScan rolled its transaction back; answer this entry like the live route answers a crash
      console.error(err);
      return { client_id: clientId, ...scanError('INTERNAL') };
    }
  });
  res.json({ results });
});

/** Takes back a scan (soft delete: the row stays, it just stops counting). */
scanRouter.post('/scans/:id/void', requireRole('EVENT_ADMIN', 'SCANNER'), (req, res) => {
  const id = Number(req.params.id);
  const scan = db.prepare(`
    SELECT sc.id, sc.ticket_uuid, sc.result, sc.scanned_by, sc.scanned_at, sc.voided_at,
           s.event_id, s.name AS section, e.archived_at
    FROM scans sc JOIN sections s ON s.id = sc.section_id JOIN events e ON e.id = s.event_id
    WHERE sc.id = ?
  `).get(id);
  if (!scan) throw new HttpError(404, 'SCAN_NOT_FOUND');
  if (!canAccessEvent(req.user, scan.event_id)) throw new HttpError(403, 'NOT_AUTHORIZED_EVENT');
  if (scan.archived_at) throw new HttpError(409, 'EVENT_ARCHIVED');
  if (req.user.role !== 'EVENT_ADMIN') {
    if (scan.scanned_by !== req.user.id) throw new HttpError(403, 'NOT_AUTHORIZED');
    if (Date.now() - scan.scanned_at > UNDO_WINDOW_MS) throw new HttpError(403, 'UNDO_EXPIRED');
  }
  if (scan.voided_at) throw new HttpError(409, 'ALREADY_VOIDED');

  db.prepare('UPDATE scans SET voided_at = ?, voided_by = ? WHERE id = ?').run(Date.now(), req.user.id, id);
  audit(req, 'scan.void', {
    eventId: scan.event_id, target: scan.ticket_uuid, details: { result: scan.result, section: scan.section },
  });
  notifyEvent(scan.event_id);
  res.json({ ok: true });
});
