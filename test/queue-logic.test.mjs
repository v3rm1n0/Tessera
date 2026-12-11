import { test } from 'node:test';
import assert from 'node:assert/strict';
import { entriesFor, chunk, clockOffset, correctedNow, summarize, removable } from '../public/js/queue-logic.js';

const rec = (n, extra = {}) => ({ client_id: `c${n}`, user_id: 1, event_id: 7, code: `code${n}`, scanned_at: n, station_id: null, ...extra });

test('entriesFor drops the other user\'s and the other event\'s entries', () => {
  const mine = rec(1);
  const entries = [mine, rec(2, { user_id: 2 }), rec(3, { event_id: 8 }), rec(4)];
  assert.deepEqual(entriesFor(entries, 1, 7).map(e => e.client_id), ['c1', 'c4']);
  assert.deepEqual(entriesFor([], 1, 7), []);
});

test('chunk(450) gives sizes [200, 200, 50] in time order', () => {
  const entries = Array.from({ length: 450 }, (_, i) => rec(450 - i));
  const chunks = chunk(entries);
  assert.deepEqual(chunks.map(c => c.length), [200, 200, 50]);
  const flat = chunks.flat().map(e => e.scanned_at);
  assert.deepEqual(flat, [...flat].sort((a, b) => a - b));
  assert.equal(flat[0], 1);
  assert.equal(entries[0].scanned_at, 450, 'the input is not reordered in place');
});

test('chunk keeps array order for equal times and honours the size', () => {
  const entries = [rec(5, { client_id: 'a' }), rec(5, { client_id: 'b' }), rec(1, { client_id: 'c' })];
  assert.deepEqual(chunk(entries, 2).map(c => c.map(e => e.client_id)), [['c', 'a'], ['b']]);
  assert.deepEqual(chunk([]), []);
});

test('clockOffset reads the server Date header', () => {
  assert.equal(clockOffset('Fri, 11 Dec 2026 12:00:10 GMT', Date.UTC(2026, 11, 11, 12, 0, 0)), 10000);
  assert.equal(clockOffset('Fri, 11 Dec 2026 11:59:55 GMT', Date.UTC(2026, 11, 11, 12, 0, 0)), -5000);
  assert.equal(clockOffset('garbage', 123), 0);
  assert.equal(clockOffset(null, 123), 0);
  assert.equal(clockOffset('', 123), 0);
});

test('correctedNow adds the offset', () => {
  assert.equal(correctedNow(10000, 1000), 11000);
  assert.equal(correctedNow(0, 1000), 1000);
});

test('summarize counts per status and lists every non-OK result', () => {
  const results = [
    { client_id: 'a', status: 'OK' },
    { client_id: 'b', status: 'DOUBLE' },
    { client_id: 'c', status: 'OK' },
    { client_id: 'd', status: 'FULL' },
    { client_id: 'e', status: 'ERROR', code: 'STALE_SCAN' },
  ];
  const { counts, problems } = summarize(results);
  assert.deepEqual(counts, { OK: 2, DOUBLE: 1, FULL: 1, ERROR: 1 });
  assert.deepEqual(problems.map(p => p.client_id), ['b', 'd', 'e']);
  assert.deepEqual(summarize([]), { counts: {}, problems: [] });
});

test('removable keeps INTERNAL answers queued and drops every other answer', () => {
  const part = [rec(1), rec(2), rec(3), rec(4)];
  const results = [
    { client_id: 'c1', status: 'OK' },
    { client_id: 'c2', status: 'ERROR', code: 'INTERNAL' },
    { client_id: 'c3', status: 'ERROR', code: 'STALE_SCAN' },
    { client_id: 'c4', status: 'FULL' },
    { client_id: 'elsewhere', status: 'OK' },
  ];
  assert.deepEqual(removable(part, results), ['c1', 'c3', 'c4']);
  assert.deepEqual(removable(part, results.slice(0, 1)), ['c1'], 'a short response only removes answered ids');
  assert.deepEqual(removable(part, []), []);
});
