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

test('runs that take messages are listed with an id, waiting jobs too, and can be found by it', () => {
  const chat = -1001234500001;
  const t0 = 1_800_000_000_000;
  const target = { kind: 'answer', steered: [], deliver: () => true, isOpen: () => true, closedAt: () => undefined } as never;
  const booking = running.startWork(chat, { kind: 'answer', asker: 'Steven', request: 'book SALAI for 5', steer: target }, t0);
  const task = running.startWork(chat, { kind: 'scheduled task', asker: 'William', request: 'lunch link' }, t0);
  running.noteWaitingJob(chat, '1a2b', { asker: 'sean', request: 'ian pics: download the rest', steer: target }, t0);
  const me = running.startWork(chat, { kind: 'answer', asker: 'sean', request: 'make it 4' }, t0 + 1000);

  const seen = running.describeOtherWork(chat, me, t0 + 10_000);
  assert.ok(seen.includes(`- [${booking}] answer for Steven`), seen);
  assert.match(seen, /- scheduled task for William/, 'no id: a scheduled task takes no messages');
  assert.ok(!seen.includes(`[${task}]`));
  assert.match(seen, /- \[job-1a2b\] background job for sean, waiting in line since 10 s ago: "ian pics: download the rest"/);

  assert.equal(running.findWork(chat, booking)?.steer, target);
  assert.equal(running.findWork(chat, `[${booking}]`)?.id, booking, 'brackets as shown are fine');
  assert.equal(running.findWork(chat, 'job-1a2b')?.waiting, true);
  assert.equal(running.findWork(-1, booking), undefined, 'not across groups');

  running.endWorkById('job-1a2b');
  assert.equal(running.findWork(chat, 'job-1a2b'), undefined);
  for (const id of [booking, task, me]) running.endWork(chat, id);
});
