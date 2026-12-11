import './env.mjs';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, OWNER_PASSWORD } from './helpers.mjs';
import { zonedParts } from '../server/time.js';

const SERVER_ZONE = 'Europe/Berlin';
const EVENT_ZONE = 'America/New_York';

let app, owner, ev, decideScan, windowInstant, scannerUser;

before(async () => {
  app = await startTestApp({ TZ: SERVER_ZONE });
  ({ decideScan } = await import('../server/scan-decision.js'));
  ({ windowInstant } = await import('../server/checks/window.js'));
  owner = await app.login('owner', OWNER_PASSWORD);
  ev = await app.event(owner, 'Windows');
  scannerUser = app.db.prepare('SELECT id, username, role FROM users WHERE username = ?').get(`scanner${ev.id}`);
});

const pad = n => String(n).padStart(2, '0');
/** The 'YYYY-MM-DDTHH:MM' wall clock of an instant in a zone. */
function wall(ms, timeZone) {
  const p = zonedParts(new Date(ms), timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}
const eventZone = async () => (await app.db.prepare('SELECT timezone FROM events WHERE id = ?').get(ev.id)).timezone;

let sectionCount = 0;
async function section(body = {}, count = 4) {
  const res = await ev.admin('POST', `/api/events/${ev.id}/sections`, { name: `W${++sectionCount}`, ...body });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  const codes = (await ev.admin('POST', `/api/sections/${res.data.id}/tickets`, { count })).data.uuids;
  return { ...res.data, codes };
}

const scan = code => ev.scanner('POST', '/api/scan', { code }).then(r => r.data);
const recorded = code => app.db.prepare('SELECT COUNT(*) AS n FROM scans WHERE ticket_uuid = ?').get(code).n;

test("before the section's from: NOT_YET_VALID, not recorded", async () => {
  const zone = await eventZone();
  const from = wall(Date.now() + 2 * 3_600_000, zone);
  const s = await section({ valid_from: from });
  assert.equal(s.valid_from, from);
  assert.equal(s.valid_until, null);

  const res = await scan(s.codes[0]);
  assert.deepEqual(res, {
    status: 'NOT_YET_VALID', code: 'CODE_NOT_YET_VALID', message: 'Code is not valid yet',
    uuid: s.codes[0], section: s.name, valid_from: from, valid_until: null,
  });
  assert.equal(recorded(s.codes[0]), 0);
});

test('until is inclusive through HH:MM:59', async () => {
  const zone = await eventZone();
  const until = wall(Date.now() - 3_600_000, zone);
  const s = await section({ valid_until: until });
  const end = windowInstant(until, zone);

  const ok = decideScan(scannerUser, s.codes[0], { at: end + 59_999, fromQueue: false });
  assert.equal(ok.status, 'OK');

  const expired = decideScan(scannerUser, s.codes[1], { at: end + 60_000, fromQueue: false });
  assert.equal(expired.status, 'EXPIRED');
  assert.equal(expired.code, 'CODE_EXPIRED');
  assert.equal(expired.valid_until, until);
  assert.equal(expired.valid_from, null);
  assert.equal(recorded(s.codes[1]), 0);

  assert.equal((await scan(s.codes[2])).status, 'EXPIRED', 'a live scan an hour later is expired too');
});

test('a code override beats the section window', async () => {
  const zone = await eventZone();
  const past = wall(Date.now() - 3_600_000, zone);
  const future = wall(Date.now() + 3_600_000, zone);
  const s = await section({ valid_until: past });

  const patched = await ev.admin('PATCH', `/api/tickets/${s.codes[0]}`, { valid_until: future });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.equal(patched.data.valid_until, future);
  assert.equal((await scan(s.codes[0])).status, 'OK');
  assert.equal((await scan(s.codes[1])).status, 'EXPIRED');

  await ev.admin('PATCH', `/api/tickets/${s.codes[2]}`, { valid_from: future });
  const early = await scan(s.codes[2]);
  assert.equal(early.status, 'NOT_YET_VALID');
  assert.equal(early.valid_from, future, 'the code value');
  assert.equal(early.valid_until, past, 'inherited from the section');

  const cleared = await ev.admin('PATCH', `/api/tickets/${s.codes[0]}`, { valid_until: null });
  assert.equal(cleared.data.valid_until, null);
  assert.equal((await ev.admin('PATCH', `/api/tickets/${s.codes[3]}`, { valid_until: '' })).data.valid_until, null);

  const list = (await ev.admin('GET', `/api/events/${ev.id}/tickets?section=${s.id}`)).data.items;
  const item = list.find(i => i.uuid === s.codes[2]);
  assert.equal(item.valid_from, future);
  assert.equal(item.valid_until, null);
  assert.equal(item.section_valid_from, null);
  assert.equal(item.section_valid_until, past);
  assert.ok(list.every(i => 'valid_from' in i && 'valid_until' in i && 'section_valid_from' in i && 'section_valid_until' in i));
});

test('the window is read in the event zone', async () => {
  const patched = await ev.admin('PATCH', `/api/events/${ev.id}`, { timezone: EVENT_ZONE });
  assert.equal(patched.data.timezone, EVENT_ZONE);
  assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, SERVER_ZONE);

  const from = wall(Date.now() + 3_600_000, EVENT_ZONE);
  const s = await section({ valid_from: from });
  // read in the server zone, `from` would have passed hours ago
  assert.ok(windowInstant(from, SERVER_ZONE) < Date.now());

  assert.equal((await scan(s.codes[0])).status, 'NOT_YET_VALID');
  const at = windowInstant(from, EVENT_ZONE);
  assert.equal(decideScan(scannerUser, s.codes[0], { at, fromQueue: false }).status, 'OK');
  assert.equal(decideScan(scannerUser, s.codes[1], { at: at - 1, fromQueue: false }).status, 'NOT_YET_VALID');
});

test('invalid windows', async () => {
  const s = await section();
  const bad = [
    { valid_from: '2026-02-30T10:00' },
    { valid_from: '18:00' },
    { valid_until: '2026-12-11T24:00' },
    { valid_until: '2026-13-01T10:00' },
    { valid_from: '2026-12-11T10:00:00' },
    { valid_from: 42 },
    { valid_from: '2026-12-12T10:00', valid_until: '2026-12-11T10:00' },
  ];
  for (const body of bad) {
    const created = await ev.admin('POST', `/api/events/${ev.id}/sections`, { name: 'bad', ...body });
    assert.equal(created.status, 400, `create ${JSON.stringify(body)}`);
    assert.equal(created.data.code, 'WINDOW_INVALID');
    const edited = await ev.admin('PATCH', `/api/sections/${s.id}`, body);
    assert.equal(edited.status, 400, `edit ${JSON.stringify(body)}`);
    assert.equal(edited.data.code, 'WINDOW_INVALID');
    const code = await ev.admin('PATCH', `/api/tickets/${s.codes[0]}`, body);
    assert.equal(code.status, 400, `code ${JSON.stringify(body)}`);
    assert.equal(code.data.code, 'WINDOW_INVALID');
  }

  assert.equal((await ev.admin('PATCH', `/api/sections/${s.id}`, { valid_from: '2024-02-29T00:00' })).status, 200, 'leap day');
  const same = await ev.admin('PATCH', `/api/sections/${s.id}`, { valid_from: '2026-12-11T10:00', valid_until: '2026-12-11T10:00' });
  assert.equal(same.status, 200, 'from equal to until is a one-minute window');

  const flipped = await ev.admin('PATCH', `/api/sections/${s.id}`, { valid_from: '2026-12-11T11:00' });
  assert.equal(flipped.status, 400, 'a single end is checked against the stored other end');
  assert.equal(flipped.data.code, 'WINDOW_INVALID');

  const cleared = await ev.admin('PATCH', `/api/sections/${s.id}`, { valid_from: null, valid_until: '' });
  assert.equal(cleared.data.valid_from, null);
  assert.equal(cleared.data.valid_until, null);
  assert.equal((await ev.admin('PATCH', `/api/sections/${s.id}`, { name: `${s.name}-x` })).data.valid_from, null);
});

test('revoked wins over window', async () => {
  const s = await section({ valid_until: '2020-01-01T00:00' });
  await ev.admin('PATCH', `/api/tickets/${s.codes[0]}`, { revoked: true });
  const res = await scan(s.codes[0]);
  assert.equal(res.status, 'REVOKED');
  assert.equal(recorded(s.codes[0]), 0);
});

test('a window write tells live listeners', async () => {
  const { subscribe } = await import('../server/live.js');
  const s = await section();
  let pings = 0;
  const off = subscribe(ev.id, () => pings++);
  await ev.admin('PATCH', `/api/sections/${s.id}`, { valid_from: '2026-12-11T10:00' });
  await ev.admin('PATCH', `/api/tickets/${s.codes[0]}`, { valid_until: '2026-12-12T10:00' });
  off();
  assert.ok(pings >= 2, `pings: ${pings}`);
});
