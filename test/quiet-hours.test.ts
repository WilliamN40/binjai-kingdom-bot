import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatQuietHours, parseQuietHours, quietNow } from '../src/secretary/quiet-hours.js';

const TZ = 'Asia/Singapore';
const sg = (iso: string) => new Date(`${iso}+08:00`);

test('parses common spellings and rejects nonsense', () => {
  assert.equal(formatQuietHours(parseQuietHours('3:30-6:00')!), '03:30-06:00');
  assert.equal(formatQuietHours(parseQuietHours('03:30 – 06:00')!), '03:30-06:00');
  assert.equal(formatQuietHours(parseQuietHours('0330-0600')!), '03:30-06:00');
  assert.equal(formatQuietHours(parseQuietHours('23:00 to 06:00')!), '23:00-06:00');
  assert.equal(parseQuietHours('25:00-06:00'), undefined);
  assert.equal(parseQuietHours('06:00-06:00'), undefined);
  assert.equal(parseQuietHours('soon'), undefined);
  assert.equal(parseQuietHours(undefined), undefined);
});

test('same-day window: inside, edges, outside', () => {
  const w = parseQuietHours('03:30-06:00');
  assert.equal(quietNow(w, sg('2026-12-02T03:29:59'), TZ), undefined);
  assert.equal(quietNow(w, sg('2026-12-02T03:30:00'), TZ), '2026-12-02 03:30-06:00');
  assert.equal(quietNow(w, sg('2026-12-02T05:59:00'), TZ), '2026-12-02 03:30-06:00');
  assert.equal(quietNow(w, sg('2026-12-02T06:00:00'), TZ), undefined);
  assert.equal(quietNow(undefined, sg('2026-12-02T04:00:00'), TZ), undefined);
});

test('window crossing midnight keeps one key for the whole night', () => {
  const w = parseQuietHours('23:00-06:00');
  assert.equal(quietNow(w, sg('2026-12-01T23:30:00'), TZ), '2026-12-01 23:00-06:00');
  assert.equal(quietNow(w, sg('2026-12-02T02:00:00'), TZ), '2026-12-01 23:00-06:00');
  assert.equal(quietNow(w, sg('2026-12-02T12:00:00'), TZ), undefined);
});
