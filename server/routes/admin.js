import { Router } from 'express';
import { db, hashPassword, eventColumns, getEvent } from '../db.js';
import { requireRole } from '../auth.js';
import { audit, listAudit } from '../audit.js';
import { HttpError } from '../errors.js';
import { notifyEvent } from '../live.js';
import { serverTimeZone } from '../time.js';
import { requireName, requireNewAccount, requirePassword } from '../validate.js';

/** Owner-only administration: accounts, events, assignments. */
export const adminRouter = Router();
adminRouter.use(requireRole('OWNER'));

adminRouter.get('/users', (req, res) => {
  const users = db.prepare(`
    SELECT u.id, u.username, u.role, u.created_at,
           json_group_array(a.event_id) FILTER (WHERE a.event_id IS NOT NULL) AS event_ids
    FROM users u LEFT JOIN event_assignments a ON a.user_id = u.id
    GROUP BY u.id ORDER BY u.username
  `).all();
  res.json(users.map(u => ({ ...u, event_ids: JSON.parse(u.event_ids) })));
});

adminRouter.post('/users', (req, res) => {
  const { username, password, role } = requireNewAccount(req.body);
  try {
    const info = db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)')
      .run(username, hashPassword(password), role);
    audit(req, 'user.create', { target: username, details: { role } });
    res.status(201).json({ id: Number(info.lastInsertRowid), username, role });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) {
      throw new HttpError(409, 'USERNAME_TAKEN');
    }
    throw e;
  }
});

/** Sets a new password for an account (the Owner hands it over); the account is signed out everywhere. */
adminRouter.patch('/users/:id', (req, res) => {
  const id = Number(req.params.id);
  const user = db.prepare("SELECT id, username FROM users WHERE id = ? AND role != 'OWNER'").get(id);
  if (!user) throw new HttpError(404, 'USER_NOT_FOUND');
  const password = requirePassword(req.body?.password);
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  audit(req, 'user.password_reset', { target: user.username });
  res.json({ ok: true });
});

adminRouter.delete('/users/:id', (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) throw new HttpError(400, 'CANNOT_DELETE_SELF');
  const user = db.prepare("SELECT username FROM users WHERE id = ? AND role != 'OWNER'").get(id);
  const info = db.prepare("DELETE FROM users WHERE id = ? AND role != 'OWNER'").run(id);
  if (info.changes === 0) throw new HttpError(404, 'USER_NOT_FOUND');
  audit(req, 'user.delete', { target: user.username });
  res.json({ ok: true });
});

adminRouter.post('/events', (req, res) => {
  const name = requireName(req.body?.name);
  const timezone = serverTimeZone();
  const info = db.prepare('INSERT INTO events (name, timezone) VALUES (?, ?)').run(name, timezone);
  const id = Number(info.lastInsertRowid);
  audit(req, 'event.create', { eventId: id, target: name });
  res.status(201).json({ id, name, reset_time: '00:00', timezone });
});

/**
 * Copies an event's structure (sections, subsections, card, daily reset, stations and, on request,
 * the assignments) into a new active event. Codes, holders, scans, dates and validity windows stay behind:
 * windows are absolute times, so a copy of them would usually start out expired.
 */
adminRouter.post('/events/:id/clone', (req, res) => {
  const sourceId = Number(req.params.id);
  const source = db.prepare('SELECT id, name FROM events WHERE id = ?').get(sourceId);
  if (!source) throw new HttpError(404, 'EVENT_NOT_FOUND');
  const name = requireName(req.body?.name);
  const copyAssignments = req.body?.copy_assignments === true;

  let id;
  db.exec('BEGIN IMMEDIATE');
  try {
    // INSERT ... SELECT keeps the backdrop BLOB inside SQLite instead of round-tripping it through JS
    id = Number(db.prepare(`
      INSERT INTO events (name, reset_time, timezone, card_title, card_text, card_backdrop, card_backdrop_mime)
      SELECT ?, reset_time, timezone, card_title, card_text, card_backdrop, card_backdrop_mime FROM events WHERE id = ?
    `).run(name, sourceId).lastInsertRowid);

    const insertSection = db.prepare('INSERT INTO sections (event_id, name, color, capacity) VALUES (?, ?, ?, ?)');
    const copySubsections = db.prepare(`
      INSERT INTO subsections (section_id, name) SELECT ?, name FROM subsections WHERE section_id = ? ORDER BY id
    `);
    for (const section of db.prepare('SELECT id, name, color, capacity FROM sections WHERE event_id = ? ORDER BY id').all(sourceId)) {
      const sectionId = insertSection.run(id, section.name, section.color, section.capacity).lastInsertRowid;
      copySubsections.run(sectionId, section.id);
    }
    db.prepare('INSERT INTO stations (event_id, name) SELECT ?, name FROM stations WHERE event_id = ? ORDER BY id')
      .run(id, sourceId);
    if (copyAssignments) {
      db.prepare('INSERT INTO event_assignments (user_id, event_id) SELECT user_id, ? FROM event_assignments WHERE event_id = ?')
        .run(id, sourceId);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  notifyEvent(id);
  audit(req, 'event.clone', { eventId: id, target: name, details: { from: source.name } });
  res.status(201).json({ ...getEvent(id), windows_reset: true });
});

adminRouter.get('/events', (req, res) => {
  res.json(db.prepare(`SELECT ${eventColumns()} FROM events ORDER BY name`).all());
});

/** '' (no date) or a real calendar date as YYYY-MM-DD. */
function validDate(value) {
  if (value === '') return true;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Rename an event, set its (optional) period, archive or unarchive it. Any combination. */
adminRouter.patch('/events/:id', (req, res) => {
  const id = Number(req.params.id);
  const event = db.prepare('SELECT id, name, start_date, end_date, archived_at FROM events WHERE id = ?').get(id);
  if (!event) throw new HttpError(404, 'EVENT_NOT_FOUND');
  const { name, start_date: startDate, end_date: endDate, archived } = req.body || {};
  if ([name, startDate, endDate, archived].every(value => value === undefined)) {
    throw new HttpError(400, 'NOTHING_TO_UPDATE');
  }

  const next = { name: event.name, start_date: event.start_date, end_date: event.end_date, archived_at: event.archived_at };
  if (name !== undefined) next.name = requireName(name);
  for (const [key, value] of [['start_date', startDate], ['end_date', endDate]]) {
    if (value === undefined) continue;
    if (!validDate(value)) throw new HttpError(400, 'DATE_INVALID');
    next[key] = value;
  }
  if (next.start_date && next.end_date && next.end_date < next.start_date) throw new HttpError(400, 'DATE_INVALID');
  if (archived !== undefined) {
    if (typeof archived !== 'boolean') throw new HttpError(400, 'INVALID_REQUEST');
    next.archived_at = archived ? (event.archived_at ?? Date.now()) : null;
  }

  db.prepare('UPDATE events SET name = ?, start_date = ?, end_date = ?, archived_at = ? WHERE id = ?')
    .run(next.name, next.start_date, next.end_date, next.archived_at, id);
  if (next.name !== event.name) {
    audit(req, 'event.rename', { eventId: id, target: next.name, details: { from: event.name } });
  }
  if (next.start_date !== event.start_date || next.end_date !== event.end_date) {
    audit(req, 'event.dates', { eventId: id, target: next.name, details: { start_date: next.start_date, end_date: next.end_date } });
  }
  if ((event.archived_at === null) !== (next.archived_at === null)) {
    audit(req, next.archived_at === null ? 'event.unarchive' : 'event.archive', { eventId: id, target: next.name });
  }
  res.json(getEvent(id));
});

adminRouter.delete('/events/:id', (req, res) => {
  const id = Number(req.params.id);
  const event = db.prepare('SELECT name FROM events WHERE id = ?').get(id);
  const info = db.prepare('DELETE FROM events WHERE id = ?').run(id);
  if (info.changes === 0) throw new HttpError(404, 'EVENT_NOT_FOUND');
  audit(req, 'event.delete', { eventId: id, target: event.name });
  res.json({ ok: true });
});

/** Creates an account and assigns it to the event in one step. */
adminRouter.post('/events/:id/users', (req, res) => {
  const eventId = Number(req.params.id);
  const event = db.prepare('SELECT id, name FROM events WHERE id = ?').get(eventId);
  if (!event) throw new HttpError(404, 'EVENT_NOT_FOUND');
  const { username, password, role } = requireNewAccount(req.body);
  db.exec('BEGIN');
  try {
    const info = db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)')
      .run(username, hashPassword(password), role);
    db.prepare('INSERT INTO event_assignments (user_id, event_id) VALUES (?, ?)')
      .run(Number(info.lastInsertRowid), eventId);
    db.exec('COMMIT');
    audit(req, 'user.create', { eventId, target: username, details: { role } });
    audit(req, 'assignment.add', { eventId, target: username, details: { event: event.name } });
    res.status(201).json({ id: Number(info.lastInsertRowid), username, role });
  } catch (e) {
    db.exec('ROLLBACK');
    if (String(e.message).includes('UNIQUE')) {
      throw new HttpError(409, 'USERNAME_TAKEN');
    }
    throw e;
  }
});

adminRouter.post('/events/:id/assignments', (req, res) => {
  const eventId = Number(req.params.id);
  const userId = Number(req.body?.userId);
  const event = db.prepare('SELECT id, name FROM events WHERE id = ?').get(eventId);
  const user = db.prepare('SELECT id, role, username FROM users WHERE id = ?').get(userId);
  if (!event || !user) throw new HttpError(404, 'EVENT_OR_USER_NOT_FOUND');
  if (user.role === 'OWNER') throw new HttpError(400, 'OWNER_NO_ASSIGNMENT');
  const info = db.prepare('INSERT OR IGNORE INTO event_assignments (user_id, event_id) VALUES (?, ?)')
    .run(userId, eventId);
  if (info.changes > 0) {
    audit(req, 'assignment.add', { eventId, target: user.username, details: { event: event.name } });
  }
  res.status(201).json({ ok: true });
});

adminRouter.delete('/events/:id/assignments/:userId', (req, res) => {
  const eventId = Number(req.params.id);
  const userId = Number(req.params.userId);
  const who = db.prepare(`
    SELECT u.username, e.name AS event FROM users u, events e WHERE u.id = ? AND e.id = ?
  `).get(userId, eventId);
  const info = db.prepare('DELETE FROM event_assignments WHERE event_id = ? AND user_id = ?')
    .run(eventId, userId);
  if (info.changes > 0 && who) {
    audit(req, 'assignment.remove', { eventId, target: who.username, details: { event: who.event } });
  }
  res.json({ ok: true });
});

/** Activity log of administrative actions, newest first; page with ?before=<next_before>. */
adminRouter.get('/audit', (req, res) => {
  const before = Number(req.query.before);
  res.json(listAudit({
    limit: Number(req.query.limit),
    before: Number.isInteger(before) && before > 0 ? before : null,
  }));
});
