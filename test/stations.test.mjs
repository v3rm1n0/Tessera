import './env.mjs';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { startTestApp, OWNER_PASSWORD } from './helpers.mjs';

let app, owner, ev, other;

before(async () => {
  app = await startTestApp();
  owner = await app.login('owner', OWNER_PASSWORD);
  ev = await app.event(owner, 'Stations');
  other = await app.event(owner, 'Elsewhere');
});

let sectionCount = 0;
async function codes(target, count) {
  const sec = await target.admin('POST', `/api/events/${target.id}/sections`, { name: `S${++sectionCount}` });
  assert.equal(sec.status, 201, JSON.stringify(sec.data));
  return (await target.admin('POST', `/api/sections/${sec.data.id}/tickets`, { count })).data.uuids;
}

async function station(target, name) {
  const res = await target.admin('POST', `/api/events/${target.id}/stations`, { name });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data;
}

const scan = (who, code, stationId) =>
  who('POST', '/api/scan', stationId === undefined ? { code } : { code, station_id: stationId }).then(r => r.data);
const rowsOf = uuid => app.db.prepare('SELECT * FROM scans WHERE ticket_uuid = ?').all(uuid);
const auditActions = () => app.db.prepare("SELECT action, target FROM audit_log WHERE action LIKE 'station.%' ORDER BY id").all();

test('CRUD and permissions: the scanner can list but not create', async () => {
  const created = await ev.admin('POST', `/api/events/${ev.id}/stations`, { name: '  North Gate  ' });
  assert.equal(created.status, 201);
  assert.deepEqual(Object.keys(created.data).sort(), ['id', 'name']);
  assert.equal(created.data.name, 'North Gate', 'the name is trimmed');
  await station(ev, 'East Door');

  const listed = await ev.scanner('GET', `/api/events/${ev.id}/stations`);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.map(s => s.name), ['East Door', 'North Gate'], 'sorted by name');

  const refused = await ev.scanner('POST', `/api/events/${ev.id}/stations`, { name: 'Side' });
  assert.equal(refused.status, 403);
  assert.equal(refused.data.code, 'NOT_AUTHORIZED');

  const dup = await ev.admin('POST', `/api/events/${ev.id}/stations`, { name: 'north gate' });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.code, 'STATION_NAME_TAKEN');
  assert.equal((await other.admin('POST', `/api/events/${other.id}/stations`, { name: 'North Gate' })).status, 201,
    'the same name is fine in another event');

  const blank = await ev.admin('POST', `/api/events/${ev.id}/stations`, { name: '   ' });
  assert.equal(blank.status, 400);
  assert.equal(blank.data.code, 'NAME_REQUIRED');

  const renamed = await ev.admin('PATCH', `/api/stations/${created.data.id}`, { name: 'North Gate 2' });
  assert.equal(renamed.status, 200);
  assert.deepEqual(renamed.data, { id: created.data.id, name: 'North Gate 2' });
  const clash = await ev.admin('PATCH', `/api/stations/${created.data.id}`, { name: 'EAST DOOR' });
  assert.equal(clash.status, 409);
  assert.equal(clash.data.code, 'STATION_NAME_TAKEN');
  assert.equal((await ev.scanner('PATCH', `/api/stations/${created.data.id}`, { name: 'X' })).status, 403);

  const foreign = await other.admin('PATCH', `/api/stations/${created.data.id}`, { name: 'Mine' });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.data.code, 'NOT_AUTHORIZED_EVENT');
  assert.equal((await other.admin('DELETE', `/api/stations/${created.data.id}`)).data.code, 'NOT_AUTHORIZED_EVENT');
  assert.equal((await other.scanner('GET', `/api/events/${ev.id}/stations`)).data.code, 'NOT_AUTHORIZED_EVENT');

  const missing = await ev.admin('PATCH', '/api/stations/999999', { name: 'Ghost' });
  assert.equal(missing.status, 404);
  assert.equal(missing.data.code, 'STATION_NOT_FOUND');
  assert.equal((await ev.admin('DELETE', '/api/stations/999999')).data.code, 'STATION_NOT_FOUND');

  const actions = auditActions().filter(a => a.target.startsWith('North Gate'));
  assert.deepEqual(actions.map(a => a.action), ['station.create', 'station.create', 'station.rename']);
});

test('every station change notifies the event', async () => {
  const { subscribe } = await import('../server/live.js');
  let calls = 0;
  const stop = subscribe(ev.id, () => calls++);
  try {
    const s = await station(ev, 'Notify');
    await ev.admin('PATCH', `/api/stations/${s.id}`, { name: 'Notified' });
    await ev.admin('DELETE', `/api/stations/${s.id}`);
  } finally {
    stop();
  }
  assert.equal(calls, 3);
});

test('an archived event refuses station changes but still lists them', async () => {
  const arch = await app.event(owner, 'Archived');
  const s = await station(arch, 'Gate');
  assert.equal((await owner('PATCH', `/api/admin/events/${arch.id}`, { archived: true })).status, 200);
  assert.equal((await arch.admin('POST', `/api/events/${arch.id}/stations`, { name: 'New' })).data.code, 'EVENT_ARCHIVED');
  assert.equal((await arch.admin('PATCH', `/api/stations/${s.id}`, { name: 'New' })).data.code, 'EVENT_ARCHIVED');
  assert.equal((await arch.admin('DELETE', `/api/stations/${s.id}`)).data.code, 'EVENT_ARCHIVED');
  assert.equal((await arch.scanner('GET', `/api/events/${arch.id}/stations`)).data.length, 1);
});
