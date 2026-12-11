import './env.mjs';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, OWNER_PASSWORD } from './helpers.mjs';

let app, owner, ev, other, section, codes, live;

before(async () => {
  app = await startTestApp();
  live = await import('../server/live.js');
  owner = await app.login('owner', OWNER_PASSWORD);
  ev = await app.event(owner, 'Live');
  other = await app.event(owner, 'Elsewhere');
  section = (await ev.admin('POST', `/api/events/${ev.id}/sections`, { name: 'Gate' })).data;
  codes = (await ev.admin('POST', `/api/sections/${section.id}/tickets`, { count: 4 })).data.uuids;
});

function watch(eventId) {
  const seen = { count: 0 };
  seen.stop = live.subscribe(eventId, () => { seen.count++; });
  return seen;
}

test('a recorded scan and a void each notify the event', async () => {
  const mine = watch(ev.id);
  const theirs = watch(other.id);
  const scanned = (await ev.scanner('POST', '/api/scan', { code: codes[0] })).data;
  assert.equal(scanned.status, 'OK');
  assert.equal((await ev.scanner('POST', `/api/scans/${scanned.scan_id}/void`)).status, 200);
  mine.stop();
  theirs.stop();
  assert.equal(mine.count, 2);
  assert.equal(theirs.count, 0);
});

test('section changes notify', async () => {
  const mine = watch(ev.id);
  const created = await ev.admin('POST', `/api/events/${ev.id}/sections`, { name: 'Side' });
  assert.equal(created.status, 201);
  assert.equal(mine.count, 1);
  await ev.admin('PATCH', `/api/sections/${created.data.id}`, { name: 'Side door' });
  await ev.admin('POST', `/api/sections/${created.data.id}/tickets`, { count: 1 });
  await ev.admin('PATCH', `/api/events/${ev.id}`, { reset_time: '04:00' });
  await ev.admin('DELETE', `/api/sections/${created.data.id}`);
  assert.equal(mine.count, 5);
  mine.stop();
});

test('a refused change does not notify', async () => {
  const mine = watch(ev.id);
  const dup = await ev.admin('POST', `/api/events/${ev.id}/sections`, { name: 'Gate' });
  assert.equal(dup.status, 409);
  assert.equal(mine.count, 0);
  mine.stop();
});
