import './env.mjs';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, OWNER_PASSWORD } from './helpers.mjs';
import { capacityState, capacityPercent, capacityInput } from '../public/js/capacity.js';

let app, owner, ev, gate2;

before(async () => {
  app = await startTestApp();
  owner = await app.login('owner', OWNER_PASSWORD);
  ev = await app.event(owner, 'Capacity');
  await owner('POST', `/api/admin/events/${ev.id}/users`, { username: 'gate2', password: 'pw-gate2-12345', role: 'SCANNER' });
  gate2 = await app.login('gate2', 'pw-gate2-12345');
});

let sectionCount = 0;
/** A fresh section with `count` codes; extra fields go into the create body. */
async function section(body = {}, count = 4) {
  const res = await ev.admin('POST', `/api/events/${ev.id}/sections`, { name: `S${++sectionCount}`, ...body });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  const codes = (await ev.admin('POST', `/api/sections/${res.data.id}/tickets`, { count })).data.uuids;
  return { ...res.data, codes };
}

const scan = (who, code) => who('POST', '/api/scan', { code }).then(r => r.data);
const dashSection = async id =>
  (await ev.scanner('GET', `/api/events/${ev.id}/dashboard`)).data.sections.find(s => s.id === id);

test('capacity 2 admits two then refuses with FULL, not recorded', async () => {
  const s = await section({ capacity: 2 });
  assert.equal(s.capacity, 2);
  assert.equal((await scan(ev.scanner, s.codes[0])).status, 'OK');
  assert.equal((await scan(ev.scanner, s.codes[1])).status, 'OK');

  const full = await scan(ev.scanner, s.codes[2]);
  assert.deepEqual(full, {
    status: 'FULL', code: 'SECTION_FULL', message: 'Section is full',
    uuid: s.codes[2], section: s.name, capacity: 2, admitted: 2,
  });
  const rows = app.db.prepare('SELECT COUNT(*) AS n FROM scans WHERE ticket_uuid = ?').get(s.codes[2]).n;
  assert.equal(rows, 0);

  const dash = await dashSection(s.id);
  assert.equal(dash.scans_today, 2);
  assert.equal(dash.capacity, 2);
});

test('FULL names the holder when the ticket has one', async () => {
  const s = await section({ capacity: 1 });
  app.db.prepare('UPDATE tickets SET holder = ? WHERE uuid = ?').run('Ada', s.codes[1]);
  await scan(ev.scanner, s.codes[0]);
  const full = await scan(ev.scanner, s.codes[1]);
  assert.equal(full.status, 'FULL');
  assert.equal(full.holder, 'Ada');
});

test('a duplicate in a full section is DOUBLE, not FULL', async () => {
  const s = await section({ capacity: 1 });
  assert.equal((await scan(ev.scanner, s.codes[0])).status, 'OK');
  assert.equal((await scan(gate2, s.codes[0])).status, 'DOUBLE');
});

test('voiding a scan frees a place', async () => {
  const s = await section({ capacity: 1 });
  const ok = await scan(ev.scanner, s.codes[0]);
  assert.equal((await scan(ev.scanner, s.codes[1])).status, 'FULL');
  assert.equal((await ev.scanner('POST', `/api/scans/${ok.scan_id}/void`)).status, 200);
  assert.equal((await scan(ev.scanner, s.codes[1])).status, 'OK');
});

test('two scanners racing for the last place: one OK, one FULL', async () => {
  const s = await section({ capacity: 1 });
  const results = await Promise.all([scan(ev.scanner, s.codes[0]), scan(gate2, s.codes[1])]);
  assert.deepEqual(results.map(r => r.status).sort(), ['FULL', 'OK']);
  assert.equal((await dashSection(s.id)).scans_today, 1);
});

test('subsections share their section capacity', async () => {
  const s = await section({ capacity: 2 }, 0);
  const subs = [];
  for (const name of ['A', 'B']) {
    const sub = (await ev.admin('POST', `/api/sections/${s.id}/subsections`, { name })).data;
    subs.push((await ev.admin('POST', `/api/sections/${s.id}/tickets`, { count: 2, subsection_id: sub.id })).data.uuids);
  }
  assert.equal((await scan(ev.scanner, subs[0][0])).status, 'OK');
  assert.equal((await scan(ev.scanner, subs[1][0])).status, 'OK');
  assert.equal((await scan(ev.scanner, subs[0][1])).status, 'FULL');
});

test('capacity validation', async () => {
  for (const capacity of [0, 1.5, 'x', -3, true]) {
    const res = await ev.admin('POST', `/api/events/${ev.id}/sections`, { name: `bad-${capacity}`, capacity });
    assert.equal(res.status, 400, `create with ${capacity}`);
    assert.equal(res.data.code, 'CAPACITY_INVALID');
  }
  const s = await section({ capacity: 5 });
  for (const capacity of [0, 1.5, 'x']) {
    const res = await ev.admin('PATCH', `/api/sections/${s.id}`, { capacity });
    assert.equal(res.status, 400, `patch with ${capacity}`);
    assert.equal(res.data.code, 'CAPACITY_INVALID');
  }

  const renamed = await ev.admin('PATCH', `/api/sections/${s.id}`, { name: `${s.name}-x` });
  assert.equal(renamed.data.capacity, 5, 'leaving capacity out keeps it');
  assert.equal((await ev.admin('PATCH', `/api/sections/${s.id}`, { capacity: null })).data.capacity, null);
  assert.equal((await ev.admin('PATCH', `/api/sections/${s.id}`, { capacity: 3 })).data.capacity, 3);
  assert.equal((await ev.admin('PATCH', `/api/sections/${s.id}`, { capacity: '' })).data.capacity, null);
  assert.equal((await dashSection(s.id)).capacity, null);

  const none = await section();
  assert.equal(none.capacity, null);
});

test('lowering below the count blocks further entry', async () => {
  const s = await section({ capacity: 4 });
  for (const code of s.codes.slice(0, 3)) assert.equal((await scan(ev.scanner, code)).status, 'OK');
  assert.equal((await ev.admin('PATCH', `/api/sections/${s.id}`, { capacity: 2 })).status, 200);
  const full = await scan(ev.scanner, s.codes[3]);
  assert.equal(full.status, 'FULL');
  assert.equal(full.admitted, 3);
  assert.equal(full.capacity, 2);
});


test('capacityState thresholds', () => {
  assert.equal(capacityState(8, 10), 'ok');
  assert.equal(capacityState(9, 10), 'high');
  assert.equal(capacityState(10, 10), 'full');
  assert.equal(capacityState(12, 10), 'full');
  assert.equal(capacityState(3, null), 'none');
  assert.equal(capacityState(0, 1), 'ok');
});

test('capacityPercent stays between 0 and 100', () => {
  assert.equal(capacityPercent(3, 10), 30);
  assert.equal(capacityPercent(12, 10), 100);
  assert.equal(capacityPercent(0, 10), 0);
  assert.equal(capacityPercent(5, null), 0);
});

test('capacityInput: empty clears, numbers go as numbers, gibberish goes as typed', () => {
  assert.equal(capacityInput(''), null);
  assert.equal(capacityInput('  '), null);
  assert.equal(capacityInput(' 40 '), 40);
  assert.equal(capacityInput('1.5'), 1.5);
  assert.equal(capacityInput('abc'), 'abc');
});
