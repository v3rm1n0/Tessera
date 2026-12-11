import { Router } from 'express';
import { db } from '../db.js';
import { requireRole, requireEventAccess, requireWritable, canAccessEvent } from '../auth.js';
import { audit } from '../audit.js';
import { HttpError } from '../errors.js';
import { requireName } from '../validate.js';
import { notifyEvent } from '../live.js';

/** Scanner stations of an event: listed for event roles, managed by the event admin. */
export const stationsRouter = Router();
const manage = requireRole('EVENT_ADMIN');
const eventRoles = requireRole('EVENT_ADMIN', 'SCANNER');

const isUniqueError = e => String(e.message).includes('UNIQUE');

/** The station of `:id` with its event, after the access and archive checks every mutation needs. */
function editableStation(req) {
  const station = db.prepare(`
    SELECT st.id, st.name, st.event_id, e.archived_at FROM stations st
    JOIN events e ON e.id = st.event_id WHERE st.id = ?
  `).get(Number(req.params.id));
  if (!station) throw new HttpError(404, 'STATION_NOT_FOUND');
  if (!canAccessEvent(req.user, station.event_id)) throw new HttpError(403, 'NOT_AUTHORIZED_EVENT');
  if (station.archived_at) throw new HttpError(409, 'EVENT_ARCHIVED');
  return station;
}

stationsRouter.get('/events/:eventId/stations', eventRoles, requireEventAccess, (req, res) => {
  res.json(db.prepare('SELECT id, name FROM stations WHERE event_id = ? ORDER BY name, id').all(req.event.id));
});

stationsRouter.post('/events/:eventId/stations', manage, requireEventAccess, requireWritable, (req, res) => {
  const name = requireName(req.body?.name);
  let info;
  try {
    info = db.prepare('INSERT INTO stations (event_id, name) VALUES (?, ?)').run(req.event.id, name);
  } catch (e) {
    if (isUniqueError(e)) throw new HttpError(409, 'STATION_NAME_TAKEN');
    throw e;
  }
  audit(req, 'station.create', { eventId: req.event.id, target: name });
  notifyEvent(req.event.id);
  res.status(201).json({ id: Number(info.lastInsertRowid), name });
});

stationsRouter.patch('/stations/:id', manage, (req, res) => {
  const station = editableStation(req);
  const name = requireName(req.body?.name);
  try {
    db.prepare('UPDATE stations SET name = ? WHERE id = ?').run(name, station.id);
  } catch (e) {
    if (isUniqueError(e)) throw new HttpError(409, 'STATION_NAME_TAKEN');
    throw e;
  }
  if (name !== station.name) {
    audit(req, 'station.rename', { eventId: station.event_id, target: name, details: { from: station.name } });
  }
  notifyEvent(station.event_id);
  res.json({ id: station.id, name });
});

stationsRouter.delete('/stations/:id', manage, (req, res) => {
  const station = editableStation(req);
  // voided scans count too: they keep their station, and the column would otherwise be cleared
  const used = db.prepare('SELECT 1 FROM scans WHERE station_id = ? LIMIT 1').get(station.id);
  if (used) throw new HttpError(409, 'STATION_IN_USE');
  db.prepare('DELETE FROM stations WHERE id = ?').run(station.id);
  audit(req, 'station.delete', { eventId: station.event_id, target: station.name });
  notifyEvent(station.event_id);
  res.json({ ok: true });
});
