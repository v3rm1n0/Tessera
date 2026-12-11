import './env.mjs';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startTestApp, OWNER_PASSWORD } from './helpers.mjs';

let app, owner, ev, gate2;

before(async () => {
  app = await startTestApp();
  owner = await app.login('owner', OWNER_PASSWORD);
  ev = await app.event(owner, 'Batch');
  await owner('POST', `/api/admin/events/${ev.id}/users`, { username: 'gate2', password: 'pw-gate2-12345', role: 'SCANNER' });
  gate2 = await app.login('gate2', 'pw-gate2-12345');
});

let sectionCount = 0;
async function codes(count, body = {}) {
  const sec = await ev.admin('POST', `/api/events/${ev.id}/sections`, { name: `S${++sectionCount}`, ...body });
  assert.equal(sec.status, 201, JSON.stringify(sec.data));
  return (await ev.admin('POST', `/api/sections/${sec.data.id}/tickets`, { count })).data.uuids;
}

const entry = (code, agoMs, extra = {}) => ({ code, scanned_at: Date.now() - agoMs, client_id: randomUUID(), ...extra });
const batch = (who, scans) => who('POST', '/api/scan/batch', { scans });
const byClient = (results, e) => results.find(r => r.client_id === e.client_id);
const rowsOf = uuid => app.db.prepare('SELECT * FROM scans WHERE ticket_uuid = ?').all(uuid);

test('batch records in captured order and evaluates at scanned_at', async () => {
  const [c1, c2] = await codes(2);
  const later = entry(c1, 60_000);
  const earlier = entry(c2, 120_000);
  const res = await batch(ev.scanner, [later, earlier]);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.results.length, 2);

  const a = byClient(res.data.results, earlier);
  const b = byClient(res.data.results, later);
  assert.equal(a.status, 'OK');
  assert.equal(b.status, 'OK');
  assert.ok(a.scan_number < b.scan_number, 'the earlier capture gets the lower number');
  assert.equal(rowsOf(c2)[0].scanned_at, earlier.scanned_at);
  assert.equal(rowsOf(c2)[0].client_id, earlier.client_id);
});

test('batch replays a client_id that was already recorded live', async () => {
  const [code] = await codes(1);
  const clientId = randomUUID();
  const live = (await ev.scanner('POST', '/api/scan', { code, client_id: clientId })).data;
  assert.equal(live.status, 'OK');

  // the response was lost, so the phone queued the same scan; it syncs well past the debounce window
  app.db.prepare('UPDATE scans SET scanned_at = scanned_at - 60000 WHERE id = ?').run(live.scan_id);
  const res = await batch(ev.scanner, [{ code, scanned_at: Date.now() - 61_000, client_id: clientId }]);
  const [result] = res.data.results;
  assert.equal(result.client_id, clientId);
  assert.equal(result.status, 'OK');
  assert.equal(result.scan_id, live.scan_id);
  const rows = rowsOf(code);
  assert.equal(rows.length, 1);
  assert.equal(rows.filter(r => r.result === 'DOUBLE').length, 0);
});

test('a live-debounced repeat that is synced again is debounced again, not DOUBLE', async () => {
  const [code] = await codes(1);
  const first = (await ev.scanner('POST', '/api/scan', { code, client_id: randomUUID() })).data;
  const repeatId = randomUUID();
  const repeat = (await ev.scanner('POST', '/api/scan', { code, client_id: repeatId })).data;
  assert.equal(repeat.scan_id, first.scan_id, 'live debounce repeats the first answer');

  const res = await batch(ev.scanner, [{ code, scanned_at: Date.now(), client_id: repeatId }]);
  const [result] = res.data.results;
  assert.equal(result.status, 'OK');
  assert.equal(result.scan_id, first.scan_id);
  assert.equal(rowsOf(code).length, 1);
});

test('batch applies capacity: the earliest captured gets the last place', async () => {
  const [c1, c2, c3] = await codes(3, { capacity: 2 });
  assert.equal((await ev.scanner('POST', '/api/scan', { code: c1 })).data.status, 'OK');

  const late = entry(c2, 30_000);
  const early = entry(c3, 90_000);
  const res = await batch(ev.scanner, [late, early]);
  assert.equal(byClient(res.data.results, early).status, 'OK');
  const full = byClient(res.data.results, late);
  assert.equal(full.status, 'FULL');
  assert.equal(full.code, 'SECTION_FULL');
  assert.equal(rowsOf(c2).length, 0);
});

test('batch refuses stale, revoked and full without recording', async () => {
  const [stale, revoked, admitted, full] = await codes(4, { capacity: 1 });
  await ev.admin('PATCH', `/api/tickets/${revoked}`, { revoked: true });
  assert.equal((await ev.scanner('POST', '/api/scan', { code: admitted })).data.status, 'OK');

  const entries = [
    { code: stale, scanned_at: Date.now() + 10 * 60_000, client_id: randomUUID() },
    entry(revoked, 10_000),
    entry(full, 5_000),
  ];
  const res = await batch(ev.scanner, entries);
  assert.equal(res.status, 200);
  const [s, r, f] = entries.map(e => byClient(res.data.results, e));
  assert.equal(s.code, 'STALE_SCAN');
  assert.equal(r.status, 'REVOKED');
  assert.equal(f.status, 'FULL');
  for (const uuid of [stale, revoked, full]) assert.equal(rowsOf(uuid).length, 0, uuid);
});

test('two phones out of order: the first synced wins', async () => {
  const [code] = await codes(1);
  const now = Date.now();
  const fromB = { code, scanned_at: now - 60_000, client_id: randomUUID() };
  const fromA = { code, scanned_at: now - 240_000, client_id: randomUUID() };

  const b = (await batch(gate2, [fromB])).data.results[0];
  assert.equal(b.status, 'OK');
  const a = (await batch(ev.scanner, [fromA])).data.results[0];
  assert.equal(a.status, 'DOUBLE');
  assert.equal(a.first_scanned_by, 'gate2');
  assert.equal(a.first_scanned_at, fromB.scanned_at);
  assert.equal(a.client_id, fromA.client_id);
});

test('201 entries gives BATCH_TOO_LARGE', async () => {
  const [code] = await codes(1);
  const scans = Array.from({ length: 201 }, () => entry(code, 1000));
  const res = await batch(ev.scanner, scans);
  assert.equal(res.status, 400);
  assert.equal(res.data.code, 'BATCH_TOO_LARGE');
  assert.equal(rowsOf(code).length, 0);

  const ok = await batch(ev.scanner, scans.slice(0, 200));
  assert.equal(ok.status, 200);
  assert.equal(ok.data.results.length, 200);
});

test('a malformed request is refused as a whole before anything is recorded', async () => {
  const [code] = await codes(1);
  const good = () => entry(code, 1000);
  const bad = [
    {},
    { scans: 'nope' },
    { scans: { 0: good() } },
    { scans: [good(), null] },
    { scans: [good(), { code, client_id: randomUUID() }] },
    { scans: [good(), { code, scanned_at: 1.5, client_id: randomUUID() }] },
    { scans: [good(), { code, scanned_at: String(Date.now()), client_id: randomUUID() }] },
    { scans: [good(), { code, scanned_at: Date.now() }] },
    { scans: [good(), { code, scanned_at: Date.now(), client_id: 'not-a-uuid' }] },
  ];
  for (const body of bad) {
    const res = await ev.scanner('POST', '/api/scan/batch', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.data.code, 'INVALID_REQUEST', JSON.stringify(body));
  }
  assert.equal(rowsOf(code).length, 0);
  assert.deepEqual((await batch(ev.scanner, [])).data, { results: [] });
});

test('a code that is not a string is answered per entry as INVALID_CODE', async () => {
  const [code] = await codes(1);
  const odd = { code: 42, scanned_at: Date.now(), client_id: randomUUID() };
  const fine = entry(code, 1000);
  const res = await batch(ev.scanner, [odd, fine]);
  assert.equal(res.status, 200);
  assert.equal(byClient(res.data.results, odd).code, 'INVALID_CODE');
  assert.equal(byClient(res.data.results, fine).status, 'OK');
});

test('station_id is checked per entry', async () => {
  const [c1, c2] = await codes(2);
  const st = (await ev.admin('POST', `/api/events/${ev.id}/stations`, { name: 'Batch Gate' })).data;
  const atStation = entry(c1, 2000, { station_id: st.id });
  const wrong = entry(c2, 1000, { station_id: 999_999 });
  const res = await batch(ev.scanner, [atStation, wrong]);
  assert.equal(byClient(res.data.results, atStation).status, 'OK');
  assert.equal(rowsOf(c1)[0].station_id, st.id);
  assert.equal(byClient(res.data.results, wrong).code, 'STATION_INVALID');
  assert.equal(rowsOf(c2).length, 0);
});

test('an unexpected failure in one entry leaves nothing half-recorded and the rest goes on', async () => {
  const [broken, fine] = await codes(2);
  app.db.exec(`
    CREATE TEMP TRIGGER batch_boom BEFORE INSERT ON scans WHEN NEW.ticket_uuid = '${broken}'
    BEGIN SELECT RAISE(ABORT, 'boom'); END
  `);
  const original = console.error;
  console.error = () => {};
  try {
    const bad = entry(broken, 2000);
    const good = entry(fine, 1000);
    const res = await batch(ev.scanner, [bad, good]);
    assert.equal(res.status, 200);
    const failed = byClient(res.data.results, bad);
    assert.equal(failed.status, 'ERROR');
    assert.equal(failed.code, 'INTERNAL');
    assert.equal(byClient(res.data.results, good).status, 'OK');
    assert.equal(rowsOf(broken).length, 0);
    assert.equal((await ev.scanner('POST', '/api/scan', { code: fine })).data.status, 'OK', 'no transaction left open');
  } finally {
    console.error = original;
    app.db.exec('DROP TRIGGER batch_boom');
  }
});

test('only event admins and scanners may sync', async () => {
  const [code] = await codes(1);
  assert.equal((await batch(owner, [entry(code, 1000)])).status, 403);
  assert.equal((await batch(app.as(null), [entry(code, 1000)])).status, 401);
  assert.equal((await batch(ev.admin, [entry(code, 1000)])).data.results[0].status, 'OK');
});
