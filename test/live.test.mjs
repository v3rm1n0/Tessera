import './env.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startTestApp, OWNER_PASSWORD } from './helpers.mjs';

const HEARTBEAT_MS = 200;
let app, owner, ev, other, codes;
const open = new Set();

before(async () => {
  app = await startTestApp({ LIVE_HEARTBEAT_MS: String(HEARTBEAT_MS) });
  owner = await app.login('owner', OWNER_PASSWORD);
  ev = await app.event(owner, 'Live');
  other = await app.event(owner, 'Elsewhere');
  const section = (await ev.admin('POST', `/api/events/${ev.id}/sections`, { name: 'Gate' })).data;
  codes = (await ev.admin('POST', `/api/sections/${section.id}/tickets`, { count: 4 })).data.uuids;
});

after(() => {
  for (const req of open) req.destroy();
});

/**
 * Opens the stream with node:http, so headers and bytes are seen exactly as sent (no decompression).
 * Resolves once the response headers are in; `text` grows with every chunk.
 */
function openStream(eventId, token, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(new URL(`/api/events/${eventId}/stream`, app.base),
      { headers: { Authorization: `Bearer ${token}`, ...headers } }, res => {
        const stream = { req, res, status: res.statusCode, headers: res.headers, text: '', ended: false };
        res.setEncoding('utf8');
        res.on('data', chunk => { stream.text += chunk; });
        res.on('end', () => { stream.ended = true; });
        res.on('close', () => { stream.ended = true; open.delete(req); });
        resolve(stream);
      });
    req.on('error', reject);
    open.add(req);
  });
}

function close(stream) {
  stream.req.destroy();
  open.delete(stream.req);
}

async function until(check, ms, what) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise(r => setTimeout(r, 10));
  }
  return Date.now() - start;
}

const PING = 'data: {"type":"changed"}\n\n';

test('a scan pings the stream within 2 s, also with Accept-Encoding: gzip', async () => {
  const stream = await openStream(ev.id, ev.admin.token, { 'Accept-Encoding': 'gzip' });
  assert.equal(stream.status, 200);
  assert.match(stream.headers['content-type'], /^text\/event-stream/);
  assert.equal(stream.headers['cache-control'], 'no-cache');
  assert.equal(stream.headers['x-accel-buffering'], 'no');
  assert.equal(stream.headers['content-encoding'], undefined, 'the stream must not be gzipped (and so buffered)');
  await until(() => stream.text.startsWith(': connected\n\n'), 2000, 'the connected comment');

  const scanned = await ev.scanner('POST', '/api/scan', { code: codes[0] });
  assert.equal(scanned.data.status, 'OK');
  const waited = await until(() => stream.text.includes(PING), 2000, 'the ping');
  assert.ok(waited < 2000);
  close(stream);
});

test('the stream of another event gets no ping', async () => {
  const mine = await openStream(ev.id, ev.scanner.token);
  const theirs = await openStream(other.id, other.scanner.token);
  await until(() => mine.text && theirs.text, 2000, 'both streams to connect');
  await ev.scanner('POST', '/api/scan', { code: codes[1] });
  await until(() => mine.text.includes(PING), 2000, 'the ping');
  await new Promise(r => setTimeout(r, HEARTBEAT_MS * 2));
  assert.ok(!theirs.text.includes('data:'), 'no data line on the other event');
  assert.match(theirs.text, /: hb\n\n/, 'heartbeats still arrive');
  close(mine);
  close(theirs);
});

test('only event roles with access to the event may open the stream', async () => {
  const foreign = await openStream(ev.id, other.admin.token);
  assert.equal(foreign.status, 403);
  close(foreign);
  const anonymous = await openStream(ev.id, '');
  assert.equal(anonymous.status, 401);
  close(anonymous);
});

test('the 11th stream gives STREAM_LIMIT', async () => {
  const streams = [];
  for (let i = 0; i < 10; i++) {
    const s = await openStream(ev.id, ev.admin.token);
    assert.equal(s.status, 200, `stream ${i + 1} opens`);
    streams.push(s);
  }
  const eleventh = await openStream(ev.id, ev.admin.token);
  assert.equal(eleventh.status, 429);
  assert.match(eleventh.headers['content-type'], /json/);
  await until(() => eleventh.ended, 2000, 'the refusal body');
  assert.deepEqual(JSON.parse(eleventh.text), { error: 'Too many live connections, please try again later', code: 'STREAM_LIMIT' });

  const elsewhere = await openStream(ev.id, ev.scanner.token);
  assert.equal(elsewhere.status, 200, 'the cap is per user');
  close(elsewhere);

  close(streams.pop());
  let again;
  // the server notices the closed socket a moment later
  for (let tries = 0; tries < 50; tries++) {
    again = await openStream(ev.id, ev.admin.token);
    if (again.status === 200) break;
    close(again);
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(again.status, 200, 'closing a stream frees its slot');
  close(again);
  for (const s of streams) close(s);
});

test('the stream ends when the session is logged out', async () => {
  const session = await app.login(`admin${ev.id}`, `pw-admin${ev.id}-12345`);
  const stream = await openStream(ev.id, session.token);
  await until(() => stream.text.startsWith(': connected'), 2000, 'the connected comment');
  assert.equal((await session('POST', '/api/logout')).status, 200);
  await until(() => stream.ended, HEARTBEAT_MS * 5, 'the stream to end after the next heartbeat');
});

test('the stream ends when the account loses access to the event', async () => {
  const created = await owner('POST', `/api/admin/events/${ev.id}/users`, { username: 'gone', password: 'pw-gone-12345', role: 'SCANNER' });
  assert.equal(created.status, 201);
  const gone = await app.login('gone', 'pw-gone-12345');
  const stream = await openStream(ev.id, gone.token);
  assert.equal(stream.status, 200);
  await until(() => stream.text.startsWith(': connected'), 2000, 'the connected comment');

  assert.equal((await owner('DELETE', `/api/admin/events/${ev.id}/assignments/${created.data.id}`)).status, 200);
  await until(() => stream.ended, HEARTBEAT_MS * 10, 'the stream to end after the next heartbeat');
  await ev.admin('POST', '/api/scan', { code: codes[2] });
  assert.ok(!stream.text.includes('data:'), 'no ping after access was removed');
});

// --- client side (public/js/live.js) ---

const client = await import('../public/js/live.js');

test('parseSse handles split chunks and comments', () => {
  const first = client.parseSse(': connected\n\ndata: {"type":"chan');
  assert.deepEqual(first.events, []);
  assert.equal(first.rest, 'data: {"type":"chan');

  const second = client.parseSse(first.rest + 'ged"}\n\n: hb\n\ndata: {"type":"changed"}\n');
  assert.deepEqual(second.events, [{ type: 'changed' }]);
  assert.equal(second.rest, 'data: {"type":"changed"}\n');

  const third = client.parseSse(second.rest + '\n');
  assert.deepEqual(third.events, [{ type: 'changed' }]);
  assert.equal(third.rest, '');
});

test('parseSse skips data that is not JSON and keeps going', () => {
  const { events, rest } = client.parseSse('data: nope\n\ndata:{"type":"changed"}\n\n');
  assert.deepEqual(events, [{ type: 'changed' }]);
  assert.equal(rest, '');
});

test('reconnects back off 1, 2, 4, 8, 16 s and then stay at 30 s', () => {
  const delays = Array.from({ length: 8 }, (_, i) => client.backoffMs(i));
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
});

test('changes are passed on at most once per second, the last one never lost', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let calls = 0;
  const changed = client.throttle(() => { calls++; }, 1000);
  changed();
  assert.equal(calls, 1, 'the first change goes through at once');
  changed();
  changed();
  assert.equal(calls, 1);
  t.mock.timers.tick(999);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  assert.equal(calls, 2, 'the burst ends in one trailing call');
  t.mock.timers.tick(5000);
  assert.equal(calls, 2);
  changed();
  assert.equal(calls, 3);
  changed();
  changed.cancel();
  t.mock.timers.tick(5000);
  assert.equal(calls, 3, 'a cancelled throttle calls nothing later');
});
