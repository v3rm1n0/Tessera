import './env.mjs';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { startTestApp, OWNER_PASSWORD } from './helpers.mjs';
import { stationKey, readStation, rememberedStation, rememberStation } from '../public/js/stations.js';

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

test('a scan with a station stores it and the log shows it', async () => {
  const gate = await station(ev, 'Log Gate');
  const [code] = await codes(ev, 1);
  const ok = await scan(ev.scanner, code, gate.id);
  assert.equal(ok.status, 'OK');
  assert.equal(rowsOf(code)[0].station_id, gate.id);
  assert.equal((await scan(ev.admin, code, gate.id)).status, 'DOUBLE');
  assert.deepEqual(rowsOf(code).map(r => r.station_id), [gate.id, gate.id], 'the duplicate keeps the station too');

  const log = await ev.admin('GET', `/api/events/${ev.id}/scans?station=${gate.id}`);
  assert.equal(log.status, 200);
  assert.equal(log.data.items.length, 2);
  for (const item of log.data.items) {
    assert.equal(item.station_id, gate.id);
    assert.equal(item.station, 'Log Gate');
  }

  const [plain] = await codes(ev, 1);
  assert.equal((await scan(ev.scanner, plain)).status, 'OK');
  assert.equal(rowsOf(plain)[0].station_id, null, 'no station is allowed');
  const none = await ev.admin('GET', `/api/events/${ev.id}/scans?station=none`);
  assert.ok(none.data.items.some(i => i.uuid === plain));
  assert.ok(none.data.items.every(i => i.station_id === null && i.station === null));
  const all = await ev.admin('GET', `/api/events/${ev.id}/scans`);
  assert.ok(all.data.items.some(i => i.uuid === plain) && all.data.items.some(i => i.uuid === code));
});

test('a station of another event is STATION_INVALID and not recorded', async () => {
  const foreign = await station(other, 'Foreign Gate');
  const [code] = await codes(ev, 1);
  for (const bad of [foreign.id, 999999, 'abc', String(foreign.id), 1.5, true, {}]) {
    const res = await scan(ev.scanner, code, bad);
    assert.equal(res.status, 'ERROR', `station_id ${JSON.stringify(bad)}`);
    assert.equal(res.code, 'STATION_INVALID');
  }
  assert.equal(rowsOf(code).length, 0, 'nothing is recorded');
});

test('delete refused when in use, allowed when unused', async () => {
  const used = await station(ev, 'Busy');
  const unused = await station(ev, 'Idle');
  const [code] = await codes(ev, 1);
  await scan(ev.scanner, code, used.id);

  const refused = await ev.admin('DELETE', `/api/stations/${used.id}`);
  assert.equal(refused.status, 409);
  assert.equal(refused.data.code, 'STATION_IN_USE');
  assert.equal(rowsOf(code)[0].station_id, used.id);

  // a voided scan still references the station, so it still counts as in use
  await ev.admin('POST', `/api/scans/${rowsOf(code)[0].id}/void`);
  assert.equal((await ev.admin('DELETE', `/api/stations/${used.id}`)).data.code, 'STATION_IN_USE');

  const deleted = await ev.admin('DELETE', `/api/stations/${unused.id}`);
  assert.equal(deleted.status, 200);
  const names = (await ev.admin('GET', `/api/events/${ev.id}/stations`)).data.map(s => s.name);
  assert.ok(names.includes('Busy') && !names.includes('Idle'));
  assert.ok(auditActions().some(a => a.action === 'station.delete' && a.target === 'Idle'));
  assert.equal((await scan(ev.scanner, (await codes(ev, 1))[0], unused.id)).code, 'STATION_INVALID',
    'a deleted station can no longer be chosen');
});

test('history splits a day by station including No station', async () => {
  const fresh = await app.event(owner, 'History');
  const alpha = await station(fresh, 'alpha');
  const beta = await station(fresh, 'Beta');
  const list = await codes(fresh, 6);
  await scan(fresh.scanner, list[0], beta.id);
  await scan(fresh.scanner, list[1], alpha.id);
  await scan(fresh.scanner, list[2], alpha.id);
  await scan(fresh.scanner, list[3]);
  await scan(fresh.scanner, list[0], alpha.id); // DOUBLE: not an OK scan
  const voided = await scan(fresh.scanner, list[4], beta.id);
  await fresh.admin('POST', `/api/scans/${voided.scan_id}/void`);

  const history = await fresh.scanner('GET', `/api/events/${fresh.id}/history`);
  assert.equal(history.status, 200);
  assert.deepEqual(history.data.days[0].stations, [
    { id: alpha.id, name: 'alpha', ok: 2 },
    { id: beta.id, name: 'Beta', ok: 1 },
    { id: null, name: null, ok: 1 },
  ]);
});

test('scans.xlsx has a Station column', async () => {
  const fresh = await app.event(owner, 'Export');
  const gate = await station(fresh, 'Export Gate');
  const [a, b] = await codes(fresh, 2);
  await scan(fresh.scanner, a, gate.id);
  await scan(fresh.scanner, b);

  const load = async query => {
    const res = await fresh.admin('GET', `/api/events/${fresh.id}/scans.xlsx${query}`);
    assert.equal(res.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.data);
    return wb.worksheets[0];
  };
  const sheet = await load('');
  const header = sheet.getRow(1).values.slice(1);
  assert.equal(header.at(-1), 'Station');
  const col = header.length;
  assert.equal(sheet.getRow(2).getCell(col).value, 'Export Gate');
  assert.equal(sheet.getRow(3).getCell(col).value ?? '', '');
  assert.equal((await load('?lang=de')).getRow(1).values.slice(1).at(-1), 'Station');

  const filtered = await load(`?station=${gate.id}`);
  assert.equal(filtered.rowCount, 2, 'the station filter applies to the export');
});

test('the remembered station is kept only while it exists', () => {
  const store = new Map();
  const storage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: key => store.delete(key),
  };
  const stations = [{ id: 3, name: 'A' }, { id: 7, name: 'B' }];
  assert.equal(stationKey(5), 'tessera_station_5');
  assert.equal(readStation(storage, 5, stations), null, 'nothing remembered');

  rememberStation(storage, 5, 7);
  assert.equal(store.get('tessera_station_5'), '7');
  assert.equal(readStation(storage, 5, stations), 7);
  assert.equal(readStation(storage, 6, stations), null, 'remembered per event');
  assert.equal(rememberedStation(storage, 5), 7);
  assert.equal(rememberedStation(storage, 6), null);

  assert.equal(readStation(storage, 5, [{ id: 3, name: 'A' }]), null, 'a station that is gone is dropped');
  assert.equal(store.has('tessera_station_5'), false);

  store.set('tessera_station_5', 'junk');
  assert.equal(readStation(storage, 5, stations), null);
  assert.equal(store.has('tessera_station_5'), false);

  rememberStation(storage, 5, 3);
  rememberStation(storage, 5, null);
  assert.equal(store.has('tessera_station_5'), false, 'choosing no station forgets the choice');
});
