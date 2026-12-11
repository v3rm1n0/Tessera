import './env.mjs';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startTestApp, OWNER_PASSWORD } from './helpers.mjs';

let app, owner, ev, gate2, section, codes;

before(async () => {
  app = await startTestApp();
  owner = await app.login('owner', OWNER_PASSWORD);
  ev = await app.event(owner, 'Decisions');
  await owner('POST', `/api/admin/events/${ev.id}/users`, { username: 'gate2', password: 'pw-gate2-12345', role: 'SCANNER' });
  gate2 = await app.login('gate2', 'pw-gate2-12345');

  section = (await ev.admin('POST', `/api/events/${ev.id}/sections`, { name: 'Gate' })).data;
  codes = (await ev.admin('POST', `/api/sections/${section.id}/tickets`, { count: 12 })).data.uuids;
});

const scan = (who, body) => who('POST', '/api/scan', body).then(r => r.data);
let next = 0;
const fresh = () => codes[next++];
const scannerUser = () => app.db.prepare('SELECT id, username, role FROM users WHERE username = ?').get(`scanner${ev.id}`);

test('same client_id twice replays the first answer', async () => {
  const code = fresh();
  const clientId = randomUUID();
  const first = await scan(ev.scanner, { code, client_id: clientId });
  // past the debounce window, so only the replay can answer OK again
  app.db.prepare('UPDATE scans SET scanned_at = scanned_at - 60000 WHERE id = ?').run(first.scan_id);
  const again = await scan(ev.scanner, { code, client_id: clientId });
  assert.equal(first.status, 'OK');
  assert.deepEqual(again, first);
  const rows = app.db.prepare('SELECT COUNT(*) AS n FROM scans WHERE ticket_uuid = ?').get(code).n;
  assert.equal(rows, 1);
});

test('a replayed DOUBLE names who scanned the code first', async () => {
  const code = fresh();
  await scan(gate2, { code });
  const clientId = randomUUID();
  const first = await scan(ev.scanner, { code, client_id: clientId });
  const again = await scan(ev.scanner, { code, client_id: clientId });
  assert.equal(first.status, 'DOUBLE');
  assert.deepEqual(again, first);
});

test('client_id of another user is refused', async () => {
  const clientId = randomUUID();
  assert.equal((await scan(ev.scanner, { code: fresh(), client_id: clientId })).status, 'OK');
  const reused = await scan(gate2, { code: fresh(), client_id: clientId });
  assert.equal(reused.status, 'ERROR');
  assert.equal(reused.code, 'CLIENT_ID_INVALID');
});

test('malformed client_id is refused', async () => {
  const res = await scan(ev.scanner, { code: fresh(), client_id: 'x' });
  assert.equal(res.status, 'ERROR');
  assert.equal(res.code, 'CLIENT_ID_INVALID');
});

test('decideScan with fromQueue rejects stale times', async () => {
  const { decideScan } = await import('../server/scan-decision.js');
  const user = scannerUser();
  const boundary = app.dbModule.eventBoundary(ev.id);

  const future = decideScan(user, fresh(), { at: Date.now() + 6 * 60_000, fromQueue: true });
  assert.equal(future.status, 'ERROR');
  assert.equal(future.code, 'STALE_SCAN');

  const old = decideScan(user, fresh(), { at: boundary - 25 * 3_600_000, fromQueue: true });
  assert.equal(old.code, 'STALE_SCAN');

  const code = fresh();
  const at = Date.now() - 60_000;
  const ok = decideScan(user, code, { at, clientId: randomUUID(), fromQueue: true });
  assert.equal(ok.status, 'OK');
  const row = app.db.prepare('SELECT scanned_at FROM scans WHERE id = ?').get(ok.scan_id);
  assert.equal(row.scanned_at, at);

  const refused = app.db.prepare('SELECT COUNT(*) AS n FROM scans WHERE ticket_uuid IN (?, ?)').get(codes[next - 3], codes[next - 2]).n;
  assert.equal(refused, 0, 'stale scans are not recorded');
});

test('a station id is refused until stations exist', async () => {
  const code = fresh();
  const res = await scan(ev.scanner, { code, station_id: 1 });
  assert.equal(res.status, 'ERROR');
  assert.equal(res.code, 'STATION_INVALID');
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM scans WHERE ticket_uuid = ?').get(code).n, 0);
});

test('section create and patch accept and return the extra columns', async () => {
  const created = await ev.admin('POST', `/api/events/${ev.id}/sections`, { name: 'Extras' });
  assert.equal(created.status, 201);
  assert.equal(created.data.name, 'Extras');
  assert.ok('capacity' in created.data && 'valid_from' in created.data, 'the full row comes back');

  const empty = await ev.admin('PATCH', `/api/sections/${created.data.id}`, {});
  assert.equal(empty.status, 400);
  assert.equal(empty.data.code, 'NOTHING_TO_UPDATE');
});
