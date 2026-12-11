import './env.mjs';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, OWNER_PASSWORD } from './helpers.mjs';

let app, owner;

before(async () => {
  app = await startTestApp();
  owner = await app.login('owner', OWNER_PASSWORD);
});

const BACKDROP = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x10, 0x7f, 0x00]);

async function ok(promise, status = 201) {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.data));
  return res.data;
}

async function section(ev, body) {
  return ok(ev.admin('POST', `/api/events/${ev.id}/sections`, body));
}

const clone = (id, body, who = owner) => who('POST', `/api/admin/events/${id}/clone`, body);
const sectionsOf = id => app.db.prepare(
  'SELECT id, name, color, capacity, valid_from, valid_until FROM sections WHERE event_id = ? ORDER BY id',
).all(id);
const subsectionsOf = sectionId => app.db.prepare('SELECT name FROM subsections WHERE section_id = ? ORDER BY id')
  .all(sectionId).map(r => r.name);
const ticketsOf = id => app.db.prepare(
  'SELECT COUNT(*) AS n FROM tickets t JOIN sections s ON s.id = t.section_id WHERE s.event_id = ?',
).get(id).n;
const scansOf = id => app.db.prepare(
  'SELECT COUNT(*) AS n FROM scans sc JOIN sections s ON s.id = sc.section_id WHERE s.event_id = ?',
).get(id).n;
const assigned = id => app.db.prepare('SELECT user_id FROM event_assignments WHERE event_id = ? ORDER BY user_id')
  .all(id).map(r => r.user_id);

test('clone copies structure and not codes or scans', async () => {
  const ev = await app.event(owner, 'Summer Fair');
  const main = await section(ev, { name: 'Main', color: '#123456', capacity: 250 });
  await section(ev, { name: 'Backstage', color: '#abcdef' });
  for (const name of ['Row B', 'Row A', 'Row C']) {
    await ok(ev.admin('POST', `/api/sections/${main.id}/subsections`, { name }));
  }
  await ok(ev.admin('PUT', `/api/events/${ev.id}/card`, { title: 'Welcome', text: 'Bring **this** card' }), 200);
  await ok(ev.admin('POST', `/api/events/${ev.id}/card/backdrop`, undefined,
    { raw: BACKDROP, headers: { 'Content-Type': 'image/png' } }));
  await ok(ev.admin('PATCH', `/api/events/${ev.id}`, { reset_time: '05:30', timezone: 'America/New_York' }), 200);
  for (const name of ['North Gate', 'East Door']) {
    await ok(ev.admin('POST', `/api/events/${ev.id}/stations`, { name }));
  }
  await ok(owner('PATCH', `/api/admin/events/${ev.id}`, { start_date: '2026-07-01', end_date: '2026-07-03' }), 200);
  const codes = (await ok(ev.admin('POST', `/api/sections/${main.id}/tickets`, { count: 3 }))).uuids;
  await ok(ev.scanner('POST', '/api/scan', { code: codes[0] }), 200);
  assert.equal(scansOf(ev.id), 1);

  const res = await clone(ev.id, { name: '  Summer Fair 2027  ' });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  const copy = res.data;
  assert.equal(copy.windows_reset, true);
  assert.notEqual(copy.id, ev.id);
  assert.equal(copy.name, 'Summer Fair 2027', 'the name is trimmed like event creation');
  assert.equal(copy.reset_time, '05:30');
  assert.equal(copy.timezone, 'America/New_York');
  assert.equal(copy.start_date, '', 'dates are not copied');
  assert.equal(copy.end_date, '');
  assert.equal(copy.archived_at, null);
  assert.equal(copy.card_title, 'Welcome');
  assert.equal(copy.card_text, 'Bring **this** card');
  assert.equal(copy.card_backdrop_mime, 'image/png');
  assert.equal(copy.card_backdrop, undefined, 'the response leaves the backdrop bytes out, like getEvent');

  const { card_backdrop: bytes } = app.db.prepare('SELECT card_backdrop FROM events WHERE id = ?').get(copy.id);
  assert.deepEqual(Buffer.from(bytes), BACKDROP, 'the backdrop bytes are copied unchanged');

  const sections = sectionsOf(copy.id);
  assert.deepEqual(sections.map(({ name, color, capacity }) => ({ name, color, capacity })), [
    { name: 'Main', color: '#123456', capacity: 250 },
    { name: 'Backstage', color: '#abcdef', capacity: null },
  ]);
  assert.deepEqual(subsectionsOf(sections[0].id), ['Row B', 'Row A', 'Row C'], 'subsections follow their section, in order');
  assert.deepEqual(subsectionsOf(sections[1].id), []);
  assert.ok(sections.every(s => !sectionsOf(ev.id).some(o => o.id === s.id)), 'new section rows');

  const stations = app.db.prepare('SELECT name FROM stations WHERE event_id = ? ORDER BY name').all(copy.id);
  assert.deepEqual(stations.map(s => s.name), ['East Door', 'North Gate']);

  assert.equal(ticketsOf(copy.id), 0, 'no codes');
  assert.equal(scansOf(copy.id), 0, 'no scans');
  assert.equal(ticketsOf(ev.id), 3, 'the source keeps its codes');
  assert.deepEqual(assigned(copy.id), [], 'assignments are off by default');

  const entry = app.db.prepare("SELECT * FROM audit_log WHERE action = 'event.clone' ORDER BY id DESC").get();
  assert.equal(entry.event_id, copy.id);
  assert.equal(entry.target, 'Summer Fair 2027');
  assert.equal(entry.username, 'owner');
  assert.deepEqual(JSON.parse(entry.details), { from: 'Summer Fair' });

  const listed = await ok(owner('GET', '/api/admin/events'), 200);
  assert.ok(listed.some(e => e.id === copy.id));
});

test('a source without a backdrop gives a copy without one', async () => {
  const ev = await app.event(owner, 'Plain');
  const copy = await ok(clone(ev.id, { name: 'Plain copy' }));
  const row = app.db.prepare('SELECT card_backdrop, card_backdrop_mime, card_title FROM events WHERE id = ?').get(copy.id);
  assert.equal(row.card_backdrop, null);
  assert.equal(row.card_backdrop_mime, null);
  assert.equal(row.card_title, '');
});

test('windows are not copied', async () => {
  const ev = await app.event(owner, 'Windowed');
  const s = await section(ev, { name: 'Day 1', valid_from: '2026-06-01T08:00', valid_until: '2026-06-01T23:00' });
  await section(ev, { name: 'Day 2', valid_until: '2026-06-02T23:00' });
  assert.equal(sectionsOf(ev.id)[0].valid_from, '2026-06-01T08:00');
  assert.equal(s.valid_from, '2026-06-01T08:00');

  const copy = await ok(clone(ev.id, { name: 'Windowed again' }));
  assert.equal(copy.windows_reset, true);
  const sections = sectionsOf(copy.id);
  assert.deepEqual(sections.map(x => x.name), ['Day 1', 'Day 2']);
  for (const x of sections) {
    assert.equal(x.valid_from, null);
    assert.equal(x.valid_until, null);
  }
  assert.equal(sectionsOf(ev.id)[0].valid_until, '2026-06-01T23:00', 'the source keeps its windows');
});

test('assignments only when asked', async () => {
  const ev = await app.event(owner, 'Staffed');
  const staff = assigned(ev.id);
  assert.equal(staff.length, 2);

  const without = await ok(clone(ev.id, { name: 'Staffed (no staff)' }));
  assert.deepEqual(assigned(without.id), []);
  for (const value of ['true', 1, 'yes', {}]) {
    const copy = await ok(clone(ev.id, { name: 'Staffed (truthy)', copy_assignments: value }));
    assert.deepEqual(assigned(copy.id), [], `${JSON.stringify(value)} is not strictly true`);
  }
  const off = await ok(clone(ev.id, { name: 'Staffed (off)', copy_assignments: false }));
  assert.deepEqual(assigned(off.id), []);

  const withStaff = await ok(clone(ev.id, { name: 'Staffed (with staff)', copy_assignments: true }));
  assert.deepEqual(assigned(withStaff.id), staff);
  assert.deepEqual(assigned(ev.id), staff, 'the source keeps its staff');

  // the copied admin can manage the copy
  const sections = await ev.admin('GET', `/api/events/${withStaff.id}/dashboard`);
  assert.equal(sections.status, 200);
});

test('non-owner gets 403', async () => {
  const ev = await app.event(owner, 'Guarded');
  const before = app.db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  for (const who of [ev.admin, ev.scanner]) {
    const res = await clone(ev.id, { name: 'Sneaky' }, who);
    assert.equal(res.status, 403);
    assert.equal(res.data.code, 'NOT_AUTHORIZED');
  }
  assert.equal((await clone(ev.id, { name: 'Sneaky' }, app.as(null))).status, 401);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM events').get().n, before);
});

test('archived source gives an active copy', async () => {
  const ev = await app.event(owner, 'Last Year');
  await section(ev, { name: 'Hall' });
  await ok(owner('PATCH', `/api/admin/events/${ev.id}`, { archived: true }), 200);

  const copy = await ok(clone(ev.id, { name: 'This Year', copy_assignments: true }));
  assert.equal(copy.archived_at, null);
  assert.deepEqual(sectionsOf(copy.id).map(s => s.name), ['Hall']);
  assert.notEqual(app.db.prepare('SELECT archived_at FROM events WHERE id = ?').get(ev.id).archived_at, null,
    'the source stays archived');
  assert.equal((await ev.admin('POST', `/api/events/${ev.id}/sections`, { name: 'Annex' })).status, 409,
    'the archived source refuses writes');
  await ok(ev.admin('POST', `/api/events/${copy.id}/sections`, { name: 'Annex' }));
});

test('unknown source gives 404', async () => {
  const before = app.db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  const res = await clone(999999, { name: 'Ghost' });
  assert.equal(res.status, 404);
  assert.equal(res.data.code, 'EVENT_NOT_FOUND');
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM events').get().n, before);
});

test('an invalid name gives the errors event creation gives', async () => {
  const ev = await app.event(owner, 'Named');
  const before = app.db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  for (const [body, code] of [
    [{}, 'NAME_REQUIRED'],
    [{ name: '   ' }, 'NAME_REQUIRED'],
    [{ name: 42 }, 'NAME_REQUIRED'],
    [{ name: 'x'.repeat(101) }, 'NAME_TOO_LONG'],
  ]) {
    const res = await clone(ev.id, body);
    const created = await owner('POST', '/api/admin/events', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.data.code, code);
    assert.equal(created.status, res.status);
    assert.equal(created.data.code, res.data.code);
  }
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM events').get().n, before);

  // names need not be unique, as with event creation
  const same = await ok(clone(ev.id, { name: 'Named' }));
  assert.equal(same.name, 'Named');
});
