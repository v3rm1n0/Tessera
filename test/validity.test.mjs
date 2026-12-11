import { test } from 'node:test';
import assert from 'node:assert/strict';
import { windowInput, effectiveWindow, formatWall } from '../public/js/validity.js';

test('windowInput normalises what a datetime-local field gives', () => {
  assert.equal(windowInput(''), null);
  assert.equal(windowInput('  '), null);
  assert.equal(windowInput(undefined), null);
  assert.equal(windowInput('2026-12-11T18:00'), '2026-12-11T18:00');
  assert.equal(windowInput('2026-12-11T18:00:30'), '2026-12-11T18:00');
  assert.equal(windowInput('2026-12-11T18:00:30.500'), '2026-12-11T18:00');
  assert.equal(windowInput('junk'), 'junk');
});

test('effectiveWindow prefers the code and marks inherited ends', () => {
  assert.deepEqual(
    effectiveWindow({ valid_from: null, valid_until: '2026-12-12T02:00', section_valid_from: '2026-12-11T18:00', section_valid_until: '2026-12-12T01:00' }),
    { from: '2026-12-11T18:00', until: '2026-12-12T02:00', fromInherited: true, untilInherited: false });
  assert.deepEqual(
    effectiveWindow({ valid_from: null, valid_until: null, section_valid_from: null, section_valid_until: null }),
    { from: null, until: null, fromInherited: false, untilInherited: false });
});

test('formatWall shows the wall time as written, in no zone', () => {
  assert.equal(formatWall('2026-12-12T18:05', 'en-GB'), 'Sat, 12/12/2026 18:05');
  assert.equal(formatWall('2026-12-12T00:00', 'de-DE'), 'Sa., 12.12.2026 00:00');
  assert.equal(formatWall(null, 'en-GB'), '');
  assert.equal(formatWall('18:00', 'en-GB'), '');
});
