import express, { Router } from 'express';
import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import { db, pickSectionColor } from '../db.js';
import { requireRole, requireEventAccess, requireSectionAccess, requireWritable, canAccessEvent } from '../auth.js';
import { audit } from '../audit.js';
import { HttpError } from '../errors.js';
import { canonicalTimeZone } from '../time.js';
import { uniqueSheetName } from '../xlsx.js';
import { emptySheetName, excelHeaders, normalizeLang } from '../i18n.js';
import { requireName } from '../validate.js';
import { parseCapacity } from '../checks/capacity.js';
import { parseWindow, assertWindowOrder } from '../checks/window.js';
import { notifyEvent } from '../live.js';

/** Event Admin functionality: sections, UUIDs and QR codes are managed exclusively by the event's admins. */
export const eventsRouter = Router();
const manage = requireRole('EVENT_ADMIN');

const RESET_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Daily reset settings: the time of day and the IANA time zone it is read in (either or both). */
eventsRouter.patch('/events/:eventId', manage, requireEventAccess, requireWritable, (req, res) => {
  const { reset_time: resetTime, timezone } = req.body || {};
  if (resetTime === undefined && timezone === undefined) throw new HttpError(400, 'SETTINGS_REQUIRED');
  const changes = {};
  if (resetTime !== undefined) {
    if (typeof resetTime !== 'string' || !RESET_TIME_RE.test(resetTime)) throw new HttpError(400, 'RESET_TIME_INVALID');
    changes.reset_time = resetTime;
  }
  if (timezone !== undefined) {
    const zone = canonicalTimeZone(timezone);
    if (!zone) throw new HttpError(400, 'TIMEZONE_INVALID');
    changes.timezone = zone;
  }
  const next = { reset_time: req.event.reset_time, timezone: req.event.timezone, ...changes };
  db.prepare('UPDATE events SET reset_time = ?, timezone = ? WHERE id = ?').run(next.reset_time, next.timezone, req.event.id);
  audit(req, 'event.settings', { eventId: req.event.id, target: req.event.name, details: changes });
  notifyEvent(req.event.id);
  res.json({ ...req.event, ...next });
});

const COLOR_RE = /^#[0-9a-f]{6}$/i;

// the only section columns the feature parsers may set; their names go into SQL as-is
const SECTION_EXTRAS = ['capacity', 'valid_from', 'valid_until'];

/** Optional section settings from a create/edit body, as { column: value }. */
export function sectionExtras(body) {
  const extras = { ...parseCapacity(body), ...parseWindow(body) };
  for (const column of Object.keys(extras)) {
    if (!SECTION_EXTRAS.includes(column)) throw new Error(`unexpected section column: ${column}`);
  }
  return extras;
}

eventsRouter.post('/events/:eventId/sections', manage, requireEventAccess, requireWritable, (req, res) => {
  const name = requireName(req.body?.name);
  const custom = req.body?.color;
  if (custom !== undefined && !COLOR_RE.test(custom)) {
    throw new HttpError(400, 'COLOR_INVALID');
  }
  const color = custom || pickSectionColor(req.event.id);
  const extras = sectionExtras(req.body);
  const columns = ['event_id', 'name', 'color', ...Object.keys(extras)];
  try {
    const info = db.prepare(`INSERT INTO sections (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
      .run(req.event.id, name, color, ...Object.values(extras));
    audit(req, 'section.create', { eventId: req.event.id, target: name });
    notifyEvent(req.event.id);
    res.status(201).json(db.prepare('SELECT * FROM sections WHERE id = ?').get(info.lastInsertRowid));
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) {
      throw new HttpError(409, 'SECTION_EXISTS');
    }
    throw e;
  }
});

/** Rename, recolor or change the settings of a section. */
eventsRouter.patch('/sections/:sectionId', manage, requireSectionAccess, requireWritable, (req, res) => {
  const { name, color } = req.body || {};
  const extras = sectionExtras(req.body);
  if (name === undefined && color === undefined && Object.keys(extras).length === 0) {
    throw new HttpError(400, 'NOTHING_TO_UPDATE');
  }
  assertWindowOrder(extras.valid_from === undefined ? req.section.valid_from : extras.valid_from,
    extras.valid_until === undefined ? req.section.valid_until : extras.valid_until);
  const nextName = name === undefined ? req.section.name : requireName(name);
  if (color !== undefined && (typeof color !== 'string' || !COLOR_RE.test(color))) {
    throw new HttpError(400, 'COLOR_INVALID');
  }
  try {
    const sets = ['name = ?', 'color = ?', ...Object.keys(extras).map(column => `${column} = ?`)];
    db.prepare(`UPDATE sections SET ${sets.join(', ')} WHERE id = ?`)
      .run(nextName, color ?? req.section.color, ...Object.values(extras), req.section.id);
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw new HttpError(409, 'SECTION_EXISTS');
    throw e;
  }
  if (nextName !== req.section.name) {
    audit(req, 'section.rename', { eventId: req.event.id, target: nextName, details: { from: req.section.name } });
  }
  notifyEvent(req.event.id);
  res.json(db.prepare('SELECT * FROM sections WHERE id = ?').get(req.section.id));
});

eventsRouter.delete('/sections/:sectionId', manage, requireSectionAccess, requireWritable, (req, res) => {
  const tickets = db.prepare('SELECT COUNT(*) AS n FROM tickets WHERE section_id = ?').get(req.section.id).n;
  db.prepare('DELETE FROM sections WHERE id = ?').run(req.section.id);
  audit(req, 'section.delete', { eventId: req.event.id, target: req.section.name, details: { tickets } });
  notifyEvent(req.event.id);
  res.json({ ok: true });
});

eventsRouter.post('/sections/:sectionId/subsections', manage, requireSectionAccess, requireWritable, (req, res) => {
  const name = requireName(req.body?.name);
  try {
    const info = db.prepare('INSERT INTO subsections (section_id, name) VALUES (?, ?)')
      .run(req.section.id, name);
    audit(req, 'subsection.create', { eventId: req.event.id, target: name, details: { section: req.section.name } });
    notifyEvent(req.event.id);
    res.status(201).json({ id: Number(info.lastInsertRowid), section_id: req.section.id, name });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) {
      throw new HttpError(409, 'SUBSECTION_EXISTS');
    }
    throw e;
  }
});

eventsRouter.patch('/subsections/:id', manage, (req, res) => {
  const sub = db.prepare(`
    SELECT sub.id, sub.name, sub.section_id, s.name AS section, s.event_id, e.archived_at FROM subsections sub
    JOIN sections s ON s.id = sub.section_id JOIN events e ON e.id = s.event_id WHERE sub.id = ?
  `).get(Number(req.params.id));
  if (!sub) throw new HttpError(404, 'SUBSECTION_NOT_FOUND');
  if (!canAccessEvent(req.user, sub.event_id)) throw new HttpError(403, 'NOT_AUTHORIZED_EVENT');
  if (sub.archived_at) throw new HttpError(409, 'EVENT_ARCHIVED');
  const name = requireName(req.body?.name);
  try {
    db.prepare('UPDATE subsections SET name = ? WHERE id = ?').run(name, sub.id);
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw new HttpError(409, 'SUBSECTION_EXISTS');
    throw e;
  }
  if (name !== sub.name) {
    audit(req, 'subsection.rename', {
      eventId: sub.event_id, target: name, details: { from: sub.name, section: sub.section },
    });
  }
  notifyEvent(sub.event_id);
  res.json({ id: sub.id, section_id: sub.section_id, name });
});

eventsRouter.get('/sections/:sectionId/subsections', manage, requireSectionAccess, (req, res) => {
  res.json(db.prepare('SELECT id, name FROM subsections WHERE section_id = ? ORDER BY name')
    .all(req.section.id));
});

eventsRouter.delete('/subsections/:id', manage, (req, res) => {
  const sub = db.prepare(`
    SELECT sub.id, sub.name, s.name AS section, s.event_id, e.archived_at FROM subsections sub
    JOIN sections s ON s.id = sub.section_id JOIN events e ON e.id = s.event_id WHERE sub.id = ?
  `).get(Number(req.params.id));
  if (!sub) throw new HttpError(404, 'SUBSECTION_NOT_FOUND');
  if (!canAccessEvent(req.user, sub.event_id)) throw new HttpError(403, 'NOT_AUTHORIZED_EVENT');
  if (sub.archived_at) throw new HttpError(409, 'EVENT_ARCHIVED');
  // the codes of a subsection go with it (their scans follow via ON DELETE CASCADE); without this
  // they would silently turn into section-level codes under a different label
  db.exec('BEGIN');
  try {
    const { changes } = db.prepare('DELETE FROM tickets WHERE subsection_id = ?').run(sub.id);
    db.prepare('DELETE FROM subsections WHERE id = ?').run(sub.id);
    db.exec('COMMIT');
    audit(req, 'subsection.delete', {
      eventId: sub.event_id, target: sub.name, details: { section: sub.section, tickets: Number(changes) },
    });
    notifyEvent(sub.event_id);
    res.json({ ok: true, deleted_tickets: Number(changes) });
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
});

eventsRouter.post('/sections/:sectionId/tickets', manage, requireSectionAccess, requireWritable, (req, res) => {
  const count = Number(req.body?.count);
  if (!Number.isInteger(count) || count < 1 || count > 10000) {
    throw new HttpError(400, 'COUNT_INVALID');
  }
  let subsectionId = null;
  let subsectionName = null;
  if (req.body?.subsection_id != null) {
    const sub = db.prepare('SELECT id, name FROM subsections WHERE id = ? AND section_id = ?')
      .get(Number(req.body.subsection_id), req.section.id);
    if (!sub) throw new HttpError(400, 'SUBSECTION_MISMATCH');
    subsectionId = sub.id;
    subsectionName = sub.name;
  }
  const insert = db.prepare(
    'INSERT INTO tickets (uuid, section_id, subsection_id) VALUES (?, ?, ?)');
  const uuids = [];
  db.exec('BEGIN');
  try {
    for (let i = 0; i < count; i++) {
      const uuid = randomUUID();
      insert.run(uuid, req.section.id, subsectionId);
      uuids.push(uuid);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  audit(req, 'tickets.generate', {
    eventId: req.event.id, target: req.section.name,
    details: subsectionName ? { count, subsection: subsectionName } : { count },
  });
  notifyEvent(req.event.id);
  res.status(201).json({ created: count, uuids });
});

function sectionTickets(sectionId) {
  return db.prepare(`
    SELECT t.uuid, t.created_at, sub.name AS subsection, t.holder, t.revoked_at
    FROM tickets t LEFT JOIN subsections sub ON sub.id = t.subsection_id
    WHERE t.section_id = ? ORDER BY t.created_at, t.uuid
  `).all(sectionId);
}

eventsRouter.get('/sections/:sectionId/tickets', manage, requireSectionAccess, (req, res) => {
  res.json(sectionTickets(req.section.id));
});

// admission card: defined once per event (title, text, backdrop); cards are
// composited client-side on a <canvas>, so the server only stores the config
const CARD_MIMES = ['image/png', 'image/jpeg', 'image/webp'];

eventsRouter.get('/events/:eventId/card', manage, requireEventAccess, (req, res) => {
  const e = db.prepare(
    'SELECT card_title, card_text, card_backdrop_mime FROM events WHERE id = ?'
  ).get(req.event.id);
  const total = db.prepare(`
    SELECT COUNT(*) AS n FROM tickets t
    JOIN sections s ON s.id = t.section_id WHERE s.event_id = ?
  `).get(req.event.id).n;
  // first section/subsection drives the live preview's color and label
  const first = db.prepare(`
    SELECT s.name AS section, s.color, sub.name AS subsection
    FROM sections s LEFT JOIN subsections sub ON sub.section_id = s.id
    WHERE s.event_id = ? ORDER BY s.name, sub.name LIMIT 1
  `).get(req.event.id);
  // what can be exported: one entry per section/subsection that has codes (direct codes: subsection null)
  const groups = db.prepare(`
    SELECT s.id AS section_id, s.name AS section, sub.id AS subsection_id, sub.name AS subsection, COUNT(*) AS count
    FROM tickets t
    JOIN sections s ON s.id = t.section_id
    LEFT JOIN subsections sub ON sub.id = t.subsection_id
    WHERE s.event_id = ?
    GROUP BY s.id, sub.id
    ORDER BY s.name COLLATE NOCASE, sub.name COLLATE NOCASE
  `).all(req.event.id);
  res.json({
    event: req.event.name,
    title: e.card_title,
    text: e.card_text,
    has_backdrop: !!e.card_backdrop_mime,
    total_tickets: total,
    groups,
    sample: first
      ? { color: first.color, label: first.subsection ? `${first.section} – ${first.subsection}` : first.section }
      : null,
  });
});

eventsRouter.put('/events/:eventId/card', manage, requireEventAccess, requireWritable, (req, res) => {
  const title = String(req.body?.title ?? '').slice(0, 200);
  const text = String(req.body?.text ?? '').slice(0, 4000);
  db.prepare('UPDATE events SET card_title = ?, card_text = ? WHERE id = ?')
    .run(title, text, req.event.id);
  res.json({ ok: true });
});

eventsRouter.post('/events/:eventId/card/backdrop',
  manage, requireEventAccess, requireWritable,
  express.raw({ type: CARD_MIMES, limit: '8mb' }),
  (req, res) => {
    const mime = req.headers['content-type'];
    if (!CARD_MIMES.includes(mime)) {
      throw new HttpError(400, 'IMAGE_TYPE_INVALID');
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      throw new HttpError(400, 'IMAGE_MISSING');
    }
    db.prepare('UPDATE events SET card_backdrop = ?, card_backdrop_mime = ? WHERE id = ?')
      .run(req.body, mime, req.event.id);
    res.status(201).json({ ok: true });
  });

eventsRouter.get('/events/:eventId/card/backdrop', manage, requireEventAccess, (req, res) => {
  const e = db.prepare('SELECT card_backdrop, card_backdrop_mime FROM events WHERE id = ?')
    .get(req.event.id);
  if (!e.card_backdrop) throw new HttpError(404, 'NO_BACKDROP');
  res.setHeader('Content-Type', e.card_backdrop_mime);
  res.setHeader('Cache-Control', 'no-store');
  res.end(Buffer.from(e.card_backdrop));
});

eventsRouter.delete('/events/:eventId/card/backdrop', manage, requireEventAccess, requireWritable, (req, res) => {
  db.prepare('UPDATE events SET card_backdrop = NULL, card_backdrop_mime = NULL WHERE id = ?')
    .run(req.event.id);
  res.json({ ok: true });
});

/** Flat ticket list (with section color + label parts) for bulk card export. */
eventsRouter.get('/events/:eventId/card/tickets', manage, requireEventAccess, (req, res) => {
  res.json(db.prepare(`
    SELECT t.uuid, s.id AS section_id, s.name AS section, s.color, t.subsection_id, sub.name AS subsection
    FROM tickets t
    JOIN sections s ON s.id = t.section_id
    LEFT JOIN subsections sub ON sub.id = t.subsection_id
    WHERE s.event_id = ?
    ORDER BY s.name, sub.name, t.created_at
  `).all(req.event.id));
});

/** One UUID-list workbook per export folder (grouped by section/subsection), returned as base64 for the client to place. */
eventsRouter.get('/events/:eventId/card/xlsx', manage, requireEventAccess, async (req, res) => {
  const headers = excelHeaders(req.query.lang, 'cardList');
  const rows = db.prepare(`
    SELECT t.uuid, t.holder, s.id AS section_id, s.name AS section,
           t.subsection_id, sub.name AS subsection
    FROM tickets t
    JOIN sections s ON s.id = t.section_id
    LEFT JOIN subsections sub ON sub.id = t.subsection_id
    WHERE s.event_id = ?
    ORDER BY s.name, sub.name, t.created_at
  `).all(req.event.id);

  const groups = new Map();
  for (const r of rows) {
    const key = `${r.section_id}|${r.subsection_id ?? ''}`;
    if (!groups.has(key)) {
      groups.set(key, {
        section_id: r.section_id, section: r.section,
        subsection_id: r.subsection_id, subsection: r.subsection, tickets: [],
      });
    }
    groups.get(key).tickets.push({ uuid: r.uuid, holder: r.holder });
  }

  const out = [];
  for (const g of groups.values()) {
    const label = g.subsection ? `${g.section} – ${g.subsection}` : g.section;
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('UUIDs');
    sheet.columns = [
      { header: headers[0], key: 'label', width: 34 },
      { header: headers[1], key: 'uuid', width: 40 },
      { header: headers[2], key: 'name', width: 30 },
    ];
    sheet.getRow(1).font = { bold: true };
    for (const t of g.tickets) sheet.addRow({ label, uuid: t.uuid, name: t.holder });
    const buf = await wb.xlsx.writeBuffer();
    out.push({
      section_id: g.section_id, section: g.section,
      subsection_id: g.subsection_id, subsection: g.subsection,
      base64: Buffer.from(buf).toString('base64'),
    });
  }
  res.json({ groups: out });
});

eventsRouter.get('/events/:eventId/tickets.xlsx', manage, requireEventAccess, async (req, res) => {
  const lang = normalizeLang(req.query.lang);
  const headers = excelHeaders(lang, 'tickets');
  const sections = db.prepare('SELECT * FROM sections WHERE event_id = ? ORDER BY name')
    .all(req.event.id);
  const wb = new ExcelJS.Workbook();
  const usedSheetNames = new Set(['history']);
  for (const section of sections) {
    const sheet = wb.addWorksheet(uniqueSheetName(section.name, usedSheetNames));
    sheet.columns = [
      { header: headers[0], key: 'section', width: 30 },
      { header: headers[1], key: 'subsection', width: 30 },
      { header: headers[2], key: 'uuid', width: 40 },
      { header: headers[3], key: 'created', width: 22 },
      { header: headers[4], key: 'name', width: 30 },
    ];
    sheet.getRow(1).font = { bold: true };
    for (const t of sectionTickets(section.id)) {
      sheet.addRow({
        section: section.name,
        subsection: t.subsection || '',
        uuid: t.uuid,
        created: new Date(t.created_at),
        name: t.holder,
      });
    }
  }
  if (sections.length === 0) wb.addWorksheet(emptySheetName(lang));
  res.setHeader('Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition',
    `attachment; filename="uuids-event-${req.event.id}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
});
