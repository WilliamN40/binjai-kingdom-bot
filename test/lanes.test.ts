import { test } from 'node:test';
import assert from 'node:assert/strict';

// @ts-expect-error: plain JavaScript module of the sandbox runner
const { createLanes, createMeasureCache } = await import('../sandbox/lanes.mjs');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A task that resolves when released, recording when it started. */
function gate(log: string[], name: string) {
  let release!: () => void;
  const done = new Promise<void>((resolve) => (release = resolve));
  return { task: () => (log.push(`start ${name}`), done.then(() => name)), release };
}

test('a lane runs up to its slot count at once and starts the rest in arrival order', async () => {
  const lanes = createLanes();
  const log: string[] = [];
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((n) => gate(log, n));
  const started: string[] = [];
  const runs = [a, b, c, d].map((g, i) => lanes.enqueue('g1:main', 2, g.task, () => started.push(String(i))));
  await sleep(5);
  assert.deepEqual(log, ['start a', 'start b'], 'two slots: c and d wait');
  assert.deepEqual(lanes.stats('g1:main'), { running: 2, waiting: 2 });
  assert.deepEqual(started, ['0', '1'], 'onStart fires only when a task really starts');

  b.release();
  await sleep(5);
  assert.deepEqual(log, ['start a', 'start b', 'start c'], 'a freed slot goes to the next in line');
  c.release();
  a.release();
  d.release();
  assert.deepEqual(await Promise.all(runs), ['a', 'b', 'c', 'd']);
  assert.deepEqual(lanes.stats('g1:main'), { running: 0, waiting: 0 });
});

test('lanes are separate: a busy lane never holds up another one', async () => {
  const lanes = createLanes();
  const log: string[] = [];
  const slow = gate(log, 'slow');
  void lanes.enqueue('g1:main', 1, slow.task);
  assert.equal(await lanes.enqueue('g1:hook', 1, async () => 'hook ran'), 'hook ran');
  assert.equal(await lanes.enqueue('g2:main', 1, async () => 'other group ran'), 'other group ran');
  slow.release();
});

test('a failing task frees its slot, and its error reaches only its own caller', async () => {
  const lanes = createLanes();
  const failing = lanes.enqueue('k', 1, async () => {
    throw new Error('boom');
  });
  const next = lanes.enqueue('k', 1, async () => 'next ran');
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
