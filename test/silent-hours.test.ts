import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatSilentHours, parseSilentHours, shouldSilence, silentNow } from '../src/secretary/silent-hours.js';

const TZ = 'Asia/Singapore';
const sg = (iso: string) => new Date(`${iso}+08:00`);

test('parses common spellings and rejects nonsense', () => {
  assert.equal(formatSilentHours(parseSilentHours('3:30-6:00')!), '03:30-06:00');
  assert.equal(formatSilentHours(parseSilentHours('03:30 – 06:00')!), '03:30-06:00');
  assert.equal(formatSilentHours(parseSilentHours('0330-0600')!), '03:30-06:00');
  assert.equal(formatSilentHours(parseSilentHours('23:00 to 06:00')!), '23:00-06:00');
  assert.equal(parseSilentHours('25:00-06:00'), undefined);
  assert.equal(parseSilentHours('06:00-06:00'), undefined);
  assert.equal(parseSilentHours('soon'), undefined);
  assert.equal(parseSilentHours(undefined), undefined);
});

test('same-day window: inside, edges, outside', () => {
  const w = parseSilentHours('03:30-06:00');
  assert.equal(silentNow(w, sg('2026-12-02T03:29:59'), TZ), undefined);
  assert.equal(silentNow(w, sg('2026-12-02T03:30:00'), TZ), '2026-12-02 03:30-06:00');
  assert.equal(silentNow(w, sg('2026-12-02T05:59:00'), TZ), '2026-12-02 03:30-06:00');
  assert.equal(silentNow(w, sg('2026-12-02T06:00:00'), TZ), undefined);
  assert.equal(silentNow(undefined, sg('2026-12-02T04:00:00'), TZ), undefined);
});

test('window crossing midnight keeps one key for the whole night', () => {
  const w = parseSilentHours('23:00-06:00');
  assert.equal(silentNow(w, sg('2026-12-01T23:30:00'), TZ), '2026-12-01 23:00-06:00');
  assert.equal(silentNow(w, sg('2026-12-02T02:00:00'), TZ), '2026-12-01 23:00-06:00');
  assert.equal(silentNow(w, sg('2026-12-02T12:00:00'), TZ), undefined);
});

test('shouldSilence: only posting methods, only in the window, never overrides an explicit choice', () => {
  const windows = (id: number) => (id === -100 ? '03:30-06:00' : undefined);
  const at4 = sg('2026-12-02T04:00:00');
  const at7 = sg('2026-12-02T07:00:00');
  assert.equal(shouldSilence('sendMessage', { chat_id: -100, text: 'x' }, windows, at4, TZ), true);
  assert.equal(shouldSilence('sendSticker', { chat_id: '-100', sticker: 's' }, windows, at4, TZ), true);
  assert.equal(shouldSilence('sendMessage', { chat_id: -100, text: 'x' }, windows, at7, TZ), false);
  assert.equal(shouldSilence('sendMessage', { chat_id: -200, text: 'x' }, windows, at4, TZ), false);
  assert.equal(shouldSilence('sendMessage', { chat_id: -100, text: 'x', disable_notification: false }, windows, at4, TZ), false);
  assert.equal(shouldSilence('editMessageText', { chat_id: -100, text: 'x' }, windows, at4, TZ), false);
  assert.equal(shouldSilence('getUpdates', undefined, windows, at4, TZ), false);
});
