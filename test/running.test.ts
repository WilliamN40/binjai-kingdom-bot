import { test } from 'node:test';
import assert from 'node:assert/strict';

const running = await import('../src/secretary/running.js');

test('each run sees the other runs in its group, with what they have done, and not itself', () => {
  const chat = -1001234500000;
  const t0 = 1_800_000_000_000;
  const sean = running.startWork(chat, { kind: 'answer', asker: 'Dana (@dana_k)', request: 'continue the topics' }, t0);
  const owner = running.startWork(chat, { kind: 'answer', asker: 'Alice (@alice)', request: 'gas' }, t0 + 5_000);
  running.startWork(-1009999999999, { kind: 'answer', asker: 'Someone', request: 'other group' }, t0);

  running.noteWorkAction(chat, sean, 'telegram createForumTopic "📌 Important"', t0 + 20_000);
  const seenByOwner = running.describeOtherWork(chat, owner, t0 + 30_000);
  assert.match(seenByOwner, /answer for Dana \(@dana_k\), started 30 s ago: "continue the topics"/);
  assert.match(seenByOwner, /telegram createForumTopic "📌 Important" \(10 s ago\)/);
  assert.doesNotMatch(seenByOwner, /gas/, 'a run is not shown itself');
  assert.doesNotMatch(seenByOwner, /other group/, 'other groups are not shown');

  running.endWork(chat, sean);
  assert.equal(running.describeOtherWork(chat, owner, t0 + 40_000), '', 'finished work disappears');
  running.endWork(chat, owner);
  assert.deepEqual(running.otherWork(chat), []);
});

test('only tool calls that change something count as actions', () => {
  assert.equal(running.describeToolAction('run_command', { command: 'ls' }), undefined);
  assert.equal(running.describeToolAction('group_activity', {}), undefined);
  assert.equal(running.describeToolAction('telegram', { method: 'getChatAdministrators', params: {} }), undefined);
  assert.equal(
    running.describeToolAction('telegram', { method: 'createForumTopic', params: { name: '📌 Important' } }),
    'telegram createForumTopic "📌 Important"',
  );
  assert.equal(running.describeToolAction('schedule_create', { kind: 'message', text: 'Lunch at SALAI', at: '2026-12-02T10:00' }), 'schedule_create "Lunch at SALAI"');
  assert.equal(running.describeToolAction('hook_save', { name: 'important_guard', script: '...' }), 'hook_save "important_guard"');
  // The group's own MCP servers: buying counts, looking up prices does not.
  assert.equal(running.describeToolAction('mcp__covesms__buy_number', { service: 'instagram' }), 'covesms buy_number "instagram"');
  assert.equal(running.describeToolAction('mcp__covesms__search_prices', { service: 'instagram' }), undefined);
});

test('long requests are shortened and only the latest actions are kept', () => {
  const chat = -1001234500001;
  const id = running.startWork(chat, { kind: 'background job', asker: 'Alice', request: 'x'.repeat(500) });
  for (let i = 0; i < 20; i++) running.noteWorkAction(chat, id, `step ${i}`);
  const [work] = running.otherWork(chat);
  assert.ok(work.request.length <= 160);
  assert.equal(work.actions.length, 12);
  assert.equal(work.actions[0].text, 'step 8');
  running.endWork(chat, id);
});
