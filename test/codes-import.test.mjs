import './env.mjs';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { startTestApp, OWNER_PASSWORD } from './helpers.mjs';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const CSV = 'text/csv';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let app, owner, ev, other, audio, video, stage, existing, otherCode;

before(async () => {
  app = await startTestApp();
  owner = await app.login('owner', OWNER_PASSWORD);
  ev = await app.event(owner, 'Import');
  other = await app.event(owner, 'Elsewhere');
  audio = (await ev.admin('POST', `/api/events/${ev.id}/sections`, { name: 'Audio' })).data;
  video = (await ev.admin('POST', `/api/events/${ev.id}/sections`, { name: 'Video' })).data;
  stage = (await ev.admin('POST', `/api/sections/${audio.id}/subsections`, { name: 'Stage' })).data;
  existing = (await ev.admin('POST', `/api/sections/${audio.id}/tickets`, { count: 3 })).data.uuids;
  const foreign = (await other.admin('POST', `/api/events/${other.id}/sections`, { name: 'Audio' })).data;
  otherCode = (await other.admin('POST', `/api/sections/${foreign.id}/tickets`, { count: 1 })).data.uuids[0];
});

async function xlsx(rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Codes');
  for (const row of rows) ws.addRow(row);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const upload = (body, type = XLSX, who = ev.admin, eventId = ev.id) =>
  who('POST', `/api/events/${eventId}/codes/import`, undefined, { raw: body, headers: { 'Content-Type': type } });
const findCode = async q => (await ev.admin('GET', `/api/events/${ev.id}/tickets?q=${encodeURIComponent(q)}&limit=200`)).data.items;
const codeCount = async () => (await ev.admin('GET', `/api/events/${ev.id}/tickets?limit=1`)).data.total;

test('creates codes with names, generating blank UUIDs', async () => {
  const given = '11111111-1111-4111-8111-111111111111';
  const before = await codeCount();
  const res = await upload(await xlsx([
    ['Section', 'Subsection', 'Name', 'UUID'],
    ['Audio', '', 'Anna', ''],
    ['audio ', 'stage', 'Bert', given.toUpperCase()], // names match trimmed and case-insensitively
    [],
    ['Video', '', '', ''],
  ]));
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.deepEqual(res.data, {
    created: 3, updated: 0,
    sections: [{ name: 'Audio', created: 2, updated: 0 }, { name: 'Video', created: 1, updated: 0 }],
  });
  assert.equal(await codeCount(), before + 3, 'the blank row is skipped');

  const [anna] = await findCode('Anna');
  assert.match(anna.uuid, UUID_RE);
  assert.equal(anna.section_id, audio.id);
  assert.equal(anna.subsection_id, null);
  const [bert] = await findCode(given);
  assert.equal(bert.holder, 'Bert');
  assert.equal(bert.subsection_id, stage.id);
  const videoCodes = (await ev.admin('GET', `/api/events/${ev.id}/tickets?section=${video.id}`)).data.items;
  assert.equal(videoCodes.length, 1);
  assert.equal(videoCodes[0].holder, '', 'a blank name makes a code without holder');

  const entries = (await owner('GET', '/api/admin/audit?limit=200')).data.items.filter(e => e.action === 'codes.import');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].event_id, ev.id);
  assert.equal(entries[0].details.created, 3);
  assert.equal(entries[0].details.updated, 0);
});

test('updates the holder of an existing code in this event', async () => {
  const before = await codeCount();
  const res = await upload(Buffer.from(`Abteilung,Unterabteilung,Name,UUID\nAudio,,Clara,${existing[0]}\nAudio,,Dora,\n`), CSV);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.deepEqual(res.data, { created: 1, updated: 1, sections: [{ name: 'Audio', created: 1, updated: 1 }] });
  assert.equal(await codeCount(), before + 1);
  const [code] = await findCode(existing[0]);
  assert.equal(code.holder, 'Clara');
  assert.equal(code.section_id, audio.id);
});

test('one bad row rejects the whole file and nothing is written', async () => {
  const before = await codeCount();
  const res = await upload(await xlsx([
    ['Section', 'Subsection', 'Name', 'UUID'],
    ['Audio', '', 'Fine', ''],
    ['Lighting', '', 'Nowhere', ''],
    ['Audio', 'Backstage', 'Nobody', ''],
    ['Audio', '', 'Bad', 'not-a-uuid'],
    ['Audio', '', 'Stranger', otherCode],
    ['Video', '', 'Mover', existing[1]],
    ['Audio', '', 'Renamed', existing[2]],
  ]));
  assert.equal(res.status, 400);
  assert.equal(res.data.code, 'IMPORT_ROWS_INVALID');
  assert.equal(typeof res.data.error, 'string');
  assert.deepEqual(res.data.errors, [
    { row: 3, reason: 'SECTION_UNKNOWN' },
    { row: 4, reason: 'SUBSECTION_UNKNOWN' },
    { row: 5, reason: 'UUID_INVALID' },
    { row: 6, reason: 'UUID_OTHER_EVENT' },
    { row: 7, reason: 'UUID_OTHER_SECTION' },
  ]);
  assert.equal(await codeCount(), before);
  assert.equal((await findCode('Fine')).length, 0);
  assert.notEqual((await findCode(existing[2]))[0].holder, 'Renamed');
  const foreign = await other.admin('GET', `/api/events/${other.id}/tickets?q=${otherCode}`);
  assert.equal(foreign.data.items[0].holder, '');
});

test('a code never moves into or out of a subsection', async () => {
  const res = await upload(Buffer.from(`Section,Subsection,Name,UUID\nAudio,Stage,X,${existing[1]}\n`), CSV);
  assert.deepEqual(res.data.errors, [{ row: 2, reason: 'UUID_OTHER_SECTION' }]);
});

test('the same UUID twice in one file is a row error', async () => {
  const uuid = '22222222-2222-4222-8222-222222222222';
  const res = await upload(Buffer.from(`Section,Name,UUID\nAudio,A,${uuid}\nAudio,B,${uuid.toUpperCase()}\n`), CSV);
  assert.equal(res.status, 400);
  assert.deepEqual(res.data.errors, [{ row: 3, reason: 'UUID_DUPLICATE_IN_FILE' }]);
  assert.equal((await findCode(uuid)).length, 0);
});

test('at most 100 row errors are listed', async () => {
  const lines = ['Section,Name'];
  for (let i = 0; i < 150; i++) lines.push(`Nowhere,N${i}`);
  const res = await upload(Buffer.from(lines.join('\n')), CSV);
  assert.equal(res.status, 400);
  assert.equal(res.data.errors.length, 100);
  assert.deepEqual(res.data.errors[0], { row: 2, reason: 'SECTION_UNKNOWN' });
});

test('semicolon CSV with a BOM parses', async () => {
  const csv = '﻿Abteilung;Unterabteilung;Name;UUID\r\n'
    + 'Video;;"Meier; Max";\r\n'
    + 'Audio;Stage;"Anna ""Annie"" Schmidt";\r\n';
  const res = await upload(Buffer.from(csv, 'utf8'), 'text/csv; charset=utf-8');
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.created, 2);
  assert.equal((await findCode('Meier; Max'))[0].section_id, video.id);
  assert.equal((await findCode('Annie'))[0].holder, 'Anna "Annie" Schmidt');
});

test('5001 rows gives IMPORT_TOO_LARGE', async () => {
  const before = await codeCount();
  const lines = ['Section,Name'];
  for (let i = 0; i < 5001; i++) lines.push('Audio,');
  const res = await upload(Buffer.from(lines.join('\n')), CSV);
  assert.equal(res.status, 413);
  assert.equal(res.data.code, 'IMPORT_TOO_LARGE');
  assert.equal(await codeCount(), before);
});

test('uploads over 2 MB, other file types and unreadable files are refused', async () => {
  const big = await upload(Buffer.alloc(2 * 1024 * 1024 + 16, 97), CSV);
  assert.equal(big.status, 413);
  assert.equal(big.data.code, 'PAYLOAD_TOO_LARGE');
  assert.equal((await upload(Buffer.from('%PDF-1.4'), 'application/pdf')).data.code, 'UNSUPPORTED_MEDIA_TYPE');
  assert.equal((await upload(Buffer.from('garbage'), XLSX)).data.code, 'IMPORT_INVALID');
  const noHeader = await upload(Buffer.from('a,b\nc,d\n'), CSV);
  assert.equal(noHeader.status, 400);
  assert.equal(noHeader.data.code, 'IMPORT_INVALID');
  const headerOnly = await upload(Buffer.from('Section,Name\n'), CSV);
  assert.equal(headerOnly.status, 400);
  assert.equal(headerOnly.data.code, 'IMPORT_EMPTY');
});

test('only event admins of the event may import', async () => {
  const body = Buffer.from('Section,Name\nAudio,Mallory\n');
  assert.equal((await upload(body, CSV, ev.scanner)).status, 403);
  assert.equal((await upload(body, CSV, owner)).status, 403);
  assert.equal((await upload(body, CSV, other.admin)).data.code, 'NOT_AUTHORIZED_EVENT');
  assert.equal((await upload(body, CSV, app.as(null))).status, 401);
  assert.equal((await findCode('Mallory')).length, 0);
});

test('the template has both sheets', async () => {
  for (const [lang, headers, pairsSheet] of [
    ['en', ['Section', 'Subsection', 'Name', 'UUID'], ['Section', 'Subsection']],
    ['de', ['Abteilung', 'Unterabteilung', 'Name', 'UUID'], ['Abteilung', 'Unterabteilung']],
  ]) {
    const res = await ev.admin('GET', `/api/events/${ev.id}/codes-template.xlsx?lang=${lang}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /spreadsheetml/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.data);
    assert.equal(wb.worksheets.length, 2);
    assert.deepEqual(wb.worksheets[0].getRow(1).values.slice(1), headers);
    const rows = [];
    wb.worksheets[1].eachRow(row => rows.push(row.values.slice(1).map(v => v ?? '')));
    assert.deepEqual(rows[0], pairsSheet);
    assert.deepEqual(rows.slice(1), [['Audio', ''], ['Audio', 'Stage'], ['Video', '']]);
  }
  assert.equal((await ev.scanner('GET', `/api/events/${ev.id}/codes-template.xlsx`)).status, 403);
  assert.equal((await other.admin('GET', `/api/events/${ev.id}/codes-template.xlsx`)).status, 403);
});

test('the filled-in template imports as it is', async () => {
  const res = await ev.admin('GET', `/api/events/${ev.id}/codes-template.xlsx?lang=de`);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(res.data);
  wb.worksheets[0].addRow(['Video', '', 'Template Tom', '']);
  const imported = await upload(Buffer.from(await wb.xlsx.writeBuffer()));
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.deepEqual(imported.data, { created: 1, updated: 0, sections: [{ name: 'Video', created: 1, updated: 0 }] });
});

test('a tiny workbook with one cell far down the sheet is refused quickly by both imports', async () => {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('Codes').getCell('A50000000').value = 'far away';
  const body = Buffer.from(await wb.xlsx.writeBuffer());
  const started = Date.now();
  const codes = await upload(body);
  assert.equal(codes.status, 400);
  assert.equal(codes.data.code, 'IMPORT_INVALID');
  const holders = await ev.admin('POST', `/api/events/${ev.id}/holders`, undefined,
    { raw: body, headers: { 'Content-Type': XLSX } });
  assert.equal(holders.status, 400);
  assert.equal(holders.data.code, 'IMPORT_EMPTY');
  assert.ok(Date.now() - started < 10_000, 'no row-by-row padding up to the far row');
  assert.equal((await upload(Buffer.from('Section,Name\nAudio,Still Up\n'), CSV)).status, 200);
});

test('a csv of nothing but line breaks is refused quickly by both imports', async () => {
  const body = Buffer.alloc(2 * 1024 * 1024, '\n');
  const started = Date.now();
  const codes = await upload(body, CSV);
  assert.equal(codes.status, 413);
  assert.equal(codes.data.code, 'IMPORT_TOO_LARGE');
  const holders = await ev.admin('POST', `/api/events/${ev.id}/holders`, undefined,
    { raw: body, headers: { 'Content-Type': CSV } });
  assert.equal(holders.status, 413);
  assert.equal(holders.data.code, 'IMPORT_TOO_LARGE');
  assert.ok(Date.now() - started < 10_000);
  assert.equal((await upload(Buffer.from('Section,Name\nAudio,After Breaks\n'), CSV)).status, 200);
  const named = await ev.admin('POST', `/api/events/${ev.id}/holders`, undefined,
    { raw: Buffer.from(`UUID,Name\n${existing[0]},After Breaks\n`), headers: { 'Content-Type': CSV } });
  assert.equal(named.status, 200);
  assert.equal(named.data.updated, 1);
});

test('row numbers count the empty rows of a sheet', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Codes');
  ws.getRow(3).values = ['Section', 'Name'];
  ws.getRow(7).values = ['Nowhere', 'Gap'];
  const res = await upload(Buffer.from(await wb.xlsx.writeBuffer()));
  assert.deepEqual(res.data.errors, [{ row: 7, reason: 'SECTION_UNKNOWN' }]);
});

test('archived event refused', async () => {
  const archivedEv = await app.event(owner, 'Old');
  await archivedEv.admin('POST', `/api/events/${archivedEv.id}/sections`, { name: 'Audio' });
  await owner('PATCH', `/api/admin/events/${archivedEv.id}`, { archived: true });
  const res = await upload(Buffer.from('Section,Name\nAudio,Late\n'), CSV, archivedEv.admin, archivedEv.id);
  assert.equal(res.status, 409);
  assert.equal(res.data.code, 'EVENT_ARCHIVED');
});
