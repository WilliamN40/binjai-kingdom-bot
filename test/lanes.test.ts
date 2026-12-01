import { test } from 'node:test';
import assert from 'node:assert/strict';

// @ts-expect-error: plain JavaScript module of the sandbox runner
const { createLanes, createMeasureCache } = await import('../sandbox/lanes.mjs');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = () => sleep(5);

/** Tasks that finish when released, with a shared log of when each one started. */
function harness() {
  const log: string[] = [];
  const gates = new Map<string, () => void>();
  const task = (name: string) => () => {
    log.push(name);
    return new Promise<string>((resolve) => gates.set(name, () => resolve(name)));
  };
  const release = (name: string) => {
    gates.get(name)!();
    return tick();
  };
  return { log, task, release };
}

test('a lane runs up to its seats at once and starts the rest as seats free up', async () => {
  const lanes = createLanes();
  const h = harness();
  const started: string[] = [];
  const runs = ['a', 'b', 'c', 'd'].map((n) => lanes.enqueue('g:main', { slots: 2 }, h.task(n), () => started.push(n)));
  await tick();
  assert.deepEqual(h.log, ['a', 'b'], 'two seats: c and d wait');
  assert.deepEqual(started, ['a', 'b'], 'onStart fires only when a task really starts');
  assert.equal(lanes.stats('g:main').waiting, 2);
  await h.release('b');
  assert.deepEqual(h.log, ['a', 'b', 'c'], 'a freed seat goes to the next in line');
  await h.release('a');
  await h.release('c');
  await h.release('d');
  assert.deepEqual(await Promise.all(runs), ['a', 'b', 'c', 'd']);
  assert.equal(lanes.stats('g:main').running, 0);
});

test('background work never takes the last seat, so a person never waits behind it', async () => {
  const lanes = createLanes();
  const h = harness();
  for (const n of ['bg1', 'bg2', 'bg3']) void lanes.enqueue('g:main', { slots: 3, cls: 'background', flow: n }, h.task(n));
  await tick();
  assert.deepEqual(h.log, ['bg1', 'bg2'], 'background holds at most 2 of 3 seats');
  void lanes.enqueue('g:main', { slots: 3, cls: 'interactive', flow: 'answer' }, h.task('ask'));
  await tick();
  assert.deepEqual(h.log, ['bg1', 'bg2', 'ask'], 'the question starts at once');
  await h.release('bg1');
  assert.deepEqual(h.log, ['bg1', 'bg2', 'ask', 'bg3'], 'background gets its seat back');
});

test('waiting interactive work starts before waiting background work', async () => {
  const lanes = createLanes();
  const h = harness();
  void lanes.enqueue('g:main', { slots: 3, cls: 'background', flow: 'job1' }, h.task('bg1'));
  void lanes.enqueue('g:main', { slots: 3, cls: 'interactive', flow: 'a1' }, h.task('i1'));
  void lanes.enqueue('g:main', { slots: 3, cls: 'interactive', flow: 'a2' }, h.task('i2'));
  await tick();
  assert.deepEqual(h.log, ['bg1', 'i1', 'i2'], 'all three seats busy');
  void lanes.enqueue('g:main', { slots: 3, cls: 'background', flow: 'job2' }, h.task('bg2'));
  void lanes.enqueue('g:main', { slots: 3, cls: 'interactive', flow: 'a3' }, h.task('i3'));
  await h.release('i1');
  assert.equal(h.log.at(-1), 'i3', 'the question queued later still goes first');
  await h.release('i2');
  assert.equal(h.log.at(-1), 'bg2');
});

test('background always gets one seat: interactive leaves it the last free seat', async () => {
  const lanes = createLanes();
  const h = harness();
  void lanes.enqueue('g:main', { slots: 3, flow: 'a1' }, h.task('i1'));
  void lanes.enqueue('g:main', { slots: 3, flow: 'a2' }, h.task('i2'));
  await tick();
  void lanes.enqueue('g:main', { slots: 3, cls: 'background', flow: 'job' }, h.task('bg'));
  await tick();
  assert.deepEqual(h.log, ['i1', 'i2', 'bg'], 'background starts in the last seat');

  const h2 = harness();
  const lanes2 = createLanes();
  void lanes2.enqueue('g:main', { slots: 3, flow: 'a1' }, h2.task('i1'));
  void lanes2.enqueue('g:main', { slots: 3, flow: 'a2' }, h2.task('i2'));
  void lanes2.enqueue('g:main', { slots: 3, flow: 'a3' }, h2.task('i3'));
  await tick();
  void lanes2.enqueue('g:main', { slots: 3, cls: 'background', flow: 'job' }, h2.task('bg'));
  void lanes2.enqueue('g:main', { slots: 3, flow: 'a4' }, h2.task('i4'));
  await h2.release('i1');
  assert.equal(h2.log.at(-1), 'bg', 'with no background running, the freed last seat goes to background');
  await h2.release('i2');
  assert.equal(h2.log.at(-1), 'i4');
});

test('within a class, runs take turns: one busy run cannot crowd out another', async () => {
  const lanes = createLanes();
  const h = harness();
  void lanes.enqueue('g:main', { slots: 3, flow: 'blocker1' }, h.task('x1'));
  void lanes.enqueue('g:main', { slots: 3, flow: 'blocker2' }, h.task('x2'));
  void lanes.enqueue('g:main', { slots: 3, flow: 'blocker3' }, h.task('x3'));
  await tick();
  for (const n of ['A1', 'A2', 'A3']) void lanes.enqueue('g:main', { slots: 3, flow: 'runA' }, h.task(n));
  void lanes.enqueue('g:main', { slots: 3, flow: 'runB' }, h.task('B1'));
  await h.release('x1');
  await h.release('A1');
  assert.deepEqual(h.log.slice(3), ['A1', 'B1'], 'run B goes before run A\'s second command');
  await h.release('B1');
  assert.deepEqual(h.log.slice(3), ['A1', 'B1', 'A2'], "and run A's commands stay in order");
});

test('a one-seat lane runs in arrival order whatever the class', async () => {
  const lanes = createLanes();
  const h = harness();
  void lanes.enqueue('g:hook', { slots: 1, cls: 'background' }, h.task('first'));
  void lanes.enqueue('g:hook', { slots: 1, cls: 'background' }, h.task('second'));
  void lanes.enqueue('g:hook', { slots: 1 }, h.task('third'));
  await tick();
  await h.release('first');
  await h.release('second');
  assert.deepEqual(h.log, ['first', 'second', 'third']);
});

test('lanes are separate: a busy lane never holds up another one', async () => {
  const lanes = createLanes();
  const h = harness();
  void lanes.enqueue('g1:main', { slots: 1 }, h.task('slow'));
  assert.equal(await lanes.enqueue('g1:hook', { slots: 1 }, async () => 'hook ran'), 'hook ran');
  assert.equal(await lanes.enqueue('g2:main', { slots: 1 }, async () => 'other group ran'), 'other group ran');
  await h.release('slow');
});

test('a failing task frees its seat, and its error reaches only its own caller', async () => {
  const lanes = createLanes();
  const failing = lanes.enqueue('k', { slots: 1 }, async () => {
    throw new Error('boom');
  });
  const next = lanes.enqueue('k', { slots: 1 }, async () => 'next ran');
  await assert.rejects(failing, /boom/);
  assert.equal(await next, 'next ran');
});

test('one workspace measurement is shared by concurrent callers and reused while fresh', async () => {
  let calls = 0;
  const measure = createMeasureCache(async (work: string) => {
    calls += 1;
    await sleep(20);
    return { bytes: calls * 100, work };
  }, 50);

  const [x, y, z] = await Promise.all([measure('/work/a'), measure('/work/a'), measure('/work/a')]);
  assert.equal(calls, 1, 'three callers at once, one du');
  assert.deepEqual([x.bytes, y.bytes, z.bytes], [100, 100, 100]);

  assert.equal((await measure('/work/a')).bytes, 100, 'still fresh: reused');
  assert.equal((await measure('/work/b')).bytes, 200, 'another workspace is measured on its own');
  await sleep(60);
  assert.equal((await measure('/work/a')).bytes, 300, 'stale: measured again');
  assert.equal((await measure('/work/a', undefined, 0)).bytes, 400, 'a caller can insist on a fresh one');
});
