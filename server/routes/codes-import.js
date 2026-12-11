import express, { Router } from 'express';
import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import { db } from '../db.js';
import { requireRole, requireEventAccess, requireWritable } from '../auth.js';
import { audit } from '../audit.js';
import { notifyEvent } from '../live.js';
import { normalizeUuid } from '../codes.js';
import { CODES, HttpError } from '../errors.js';
import { excelHeaders, headerNames, normalizeLang, templateSheetNames } from '../i18n.js';
import { IMPORT_TYPES, XLSX_MIME, readSheetRows } from '../holders-import.js';
import { MAX_HOLDER } from './tickets.js';

/** Event Admin: create codes (or fill in holders of existing ones) from a filled-in sheet. */
export const codesImportRouter = Router();
const manage = requireRole('EVENT_ADMIN');

const MAX_ROWS = 5000;
const MAX_ERRORS = 100;
const HEADER_SCAN_ROWS = 10;
const COLUMNS = ['section', 'subsection', 'name', 'uuid'];

/** Lower-cased header texts each column is recognised by, in either language. */
const HEADER_MATCH = Object.fromEntries(COLUMNS.map((column, i) => [
  column,
  // the name column of the codes export works too, so an exported sheet can be imported back
  [...headerNames('codesImport', i), ...(column === 'name' ? headerNames('tickets', 4) : [])]
    .map(text => text.toLowerCase()),
]));

const cellText = value => String(value ?? '').trim();
const isBlank = row => row.every(cell => cellText(cell) === '');

/** { headerIndex, columns: { section, subsection, name, uuid } } (-1 for a missing column), or null. */
function findHeader(rows) {
  for (let r = 0; r < rows.length && rows[r].number <= HEADER_SCAN_ROWS; r++) {
    const cells = rows[r].cells.map(cell => cellText(cell).toLowerCase());
    const columns = Object.fromEntries(COLUMNS.map(column =>
      [column, cells.findIndex(cell => HEADER_MATCH[column].includes(cell))]));
    if (columns.section >= 0) return { headerIndex: r, columns };
  }
  return null;
}

/**
 * Finds a section or subsection by the name typed into a sheet: trimmed, the exact name first,
 * otherwise the only one that matches ignoring case (names are unique per event only by exact case).
 */
function byName(items, raw) {
  const name = cellText(raw);
  if (!name) return null;
  const exact = items.find(item => item.name === name);
  if (exact) return exact;
  const folded = items.filter(item => item.name.toLowerCase() === name.toLowerCase());
  return folded.length === 1 ? folded[0] : null;
}

codesImportRouter.get('/events/:eventId/codes-template.xlsx', manage, requireEventAccess, async (req, res) => {
  const lang = normalizeLang(req.query.lang);
  const headers = excelHeaders(lang, 'codesImport');
  const [codesName, sectionsName] = templateSheetNames(lang);
  const pairs = db.prepare(`
    SELECT s.name AS section, sub.name AS subsection FROM sections s
    LEFT JOIN subsections sub ON sub.section_id = s.id
    WHERE s.event_id = ? ORDER BY s.name, sub.name IS NOT NULL, sub.name
  `).all(req.event.id);

  const wb = new ExcelJS.Workbook();
  const codes = wb.addWorksheet(codesName);
  codes.columns = headers.map((header, i) => ({ header, width: i === 3 ? 40 : 30 }));
  codes.getRow(1).font = { bold: true };

  const sections = wb.addWorksheet(sectionsName);
  sections.columns = headers.slice(0, 2).map(header => ({ header, width: 30 }));
  sections.getRow(1).font = { bold: true };
  const seen = new Set();
  for (const { section, subsection } of pairs) {
    // every section gets a row of its own, also when it has subsections
    if (!seen.has(section)) {
      seen.add(section);
      sections.addRow([section, '']);
    }
    if (subsection !== null) sections.addRow([section, subsection]);
  }

  res.setHeader('Content-Type', XLSX_MIME);
  res.setHeader('Content-Disposition', `attachment; filename="codes-template-event-${req.event.id}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
});

const importBody = express.raw({ type: IMPORT_TYPES, limit: '2mb' });

/**
 * Every row creates one code in its section (and subsection) with the name as holder; a row whose
 * UUID already belongs to this event only sets that code's holder. All rows are checked first and
 * any error rejects the whole file.
 */
codesImportRouter.post('/events/:eventId/codes/import', manage, requireEventAccess, requireWritable, importBody, async (req, res) => {
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!IMPORT_TYPES.includes(type)) throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE');
  const rows = await readSheetRows(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), type);
  const header = findHeader(rows);
  if (!header) throw new HttpError(400, rows.some(row => !isBlank(row.cells)) ? 'IMPORT_INVALID' : 'IMPORT_EMPTY');
  const { headerIndex, columns } = header;
  const cell = (row, column) => (columns[column] >= 0 ? row[columns[column]] : '');

  const data = [];
  for (const { number, cells } of rows.slice(headerIndex + 1)) {
    if (!isBlank(cells)) data.push({ number, row: cells });
  }
  if (data.length === 0) throw new HttpError(400, 'IMPORT_EMPTY');
  if (data.length > MAX_ROWS) throw new HttpError(413, 'IMPORT_TOO_LARGE');

  const eventId = req.event.id;
  const sections = db.prepare('SELECT id, name FROM sections WHERE event_id = ?').all(eventId);
  const subsectionsOf = db.prepare('SELECT id, name FROM subsections WHERE section_id = ?');
  const findTicket = db.prepare(`
    SELECT t.section_id, t.subsection_id, s.event_id FROM tickets t
    JOIN sections s ON s.id = t.section_id WHERE t.uuid = ?
  `);
  const insert = db.prepare('INSERT INTO tickets (uuid, section_id, subsection_id, holder) VALUES (?, ?, ?, ?)');
  const setHolder = db.prepare('UPDATE tickets SET holder = ? WHERE uuid = ?');

  const subsectionCache = new Map();
  const subsections = section => {
    if (!subsectionCache.has(section.id)) subsectionCache.set(section.id, subsectionsOf.all(section.id));
    return subsectionCache.get(section.id);
  };

  /** What one row would do, or { reason } when it cannot be imported. */
  function plan(row, seenUuids) {
    const section = byName(sections, cell(row, 'section'));
    if (!section) return { reason: 'SECTION_UNKNOWN' };
    let subsection = null;
    if (cellText(cell(row, 'subsection'))) {
      subsection = byName(subsections(section), cell(row, 'subsection'));
      if (!subsection) return { reason: 'SUBSECTION_UNKNOWN' };
    }
    const holder = cellText(cell(row, 'name')).slice(0, MAX_HOLDER);
    const typed = cellText(cell(row, 'uuid'));
    if (!typed) return { action: 'create', uuid: randomUUID(), section, subsection, holder };

    const uuid = normalizeUuid(typed);
    if (!uuid) return { reason: 'UUID_INVALID' };
    if (seenUuids.has(uuid)) return { reason: 'UUID_DUPLICATE_IN_FILE' };
    seenUuids.add(uuid);
    const ticket = findTicket.get(uuid);
    if (!ticket) return { action: 'create', uuid, section, subsection, holder };
    if (ticket.event_id !== eventId) return { reason: 'UUID_OTHER_EVENT' };
    if (ticket.section_id !== section.id || ticket.subsection_id !== (subsection?.id ?? null)) {
      return { reason: 'UUID_OTHER_SECTION' };
    }
    return { action: 'update', uuid, section, holder };
  }

  const counts = new Map(); // section id -> { name, created, updated }
  let created = 0;
  let updated = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const seenUuids = new Set();
    const errors = [];
    const plans = [];
    for (const { number, row } of data) {
      const step = plan(row, seenUuids);
      if (step.reason) errors.push({ row: number, reason: step.reason });
      else plans.push(step);
    }
    if (errors.length > 0) {
      db.exec('ROLLBACK');
      return res.status(400).json({
        code: 'IMPORT_ROWS_INVALID', error: CODES.IMPORT_ROWS_INVALID, errors: errors.slice(0, MAX_ERRORS),
      });
    }
    for (const step of plans) {
      if (!counts.has(step.section.id)) counts.set(step.section.id, { name: step.section.name, created: 0, updated: 0 });
      const count = counts.get(step.section.id);
      if (step.action === 'create') {
        insert.run(step.uuid, step.section.id, step.subsection?.id ?? null, step.holder);
        count.created++;
        created++;
      } else if (step.holder) {
        // a blank name leaves an existing code's holder as it is, like the holder import does
        setHolder.run(step.holder, step.uuid);
        count.updated++;
        updated++;
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }

  const perSection = [...counts.values()].sort((a, b) => a.name.localeCompare(b.name));
  audit(req, 'codes.import', { eventId, details: { created, updated, sections: perSection.length } });
  notifyEvent(eventId);
  res.json({ created, updated, sections: perSection });
});
