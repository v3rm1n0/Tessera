import { Router } from 'express';
import { db } from '../db.js';
import { requireRole, canAccessEvent } from '../auth.js';
import { audit } from '../audit.js';
import { HttpError } from '../errors.js';
import { decideScan } from '../scan-decision.js';
import { notifyEvent } from '../live.js';

export const scanRouter = Router();

// a scanner may take back their own scan this long after making it (event admins may always)
export const UNDO_WINDOW_MS = 60_000;

scanRouter.post('/scan', requireRole('EVENT_ADMIN', 'SCANNER'), (req, res) => {
  const { code, client_id: clientId = null, station_id: stationId = null } = req.body || {};
  res.json(decideScan(req.user, code, { clientId, stationId }));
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
