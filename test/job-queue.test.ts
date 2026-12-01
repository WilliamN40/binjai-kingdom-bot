import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJobQueue } from '../src/secretary/job-queue.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

interface Job {
  id: string;
  chatId: number;
  owner?: number;
}

function harness(maxRunning = 2, maxWaiting = 3) {
  const started: string[] = [];
  const finish = new Map<string, () => void>();
  let hold = false;
  const queue = createJobQueue<Job>({
    maxRunning,
    maxWaiting,
    hold: () => hold,
    onStart: (job) => started.push(`dequeued:${job.id}`),
    run: (job) => {
      started.push(job.id);
      return new Promise<void>((resolve) => finish.set(job.id, resolve));
    },
  });
  const done = async (id: string) => {
    finish.get(id)!();
    await tick();
  };
  return { queue, started, done, setHold: (value: boolean) => (hold = value) };
}

test('jobs beyond the running limit wait in order and start as others finish', async () => {
  const h = harness();
  assert.deepEqual(h.queue.submit({ id: 'a', chatId: 1 }), { state: 'started', ahead: 0 });
  assert.deepEqual(h.queue.submit({ id: 'b', chatId: 1 }), { state: 'started', ahead: 0 });
  assert.deepEqual(h.queue.submit({ id: 'c', chatId: 1 }), { state: 'queued', ahead: 0 });
  assert.deepEqual(h.queue.submit({ id: 'd', chatId: 1 }), { state: 'queued', ahead: 1 });
  assert.deepEqual(h.queue.counts(1), { running: 2, waiting: 2 });

  await h.done('b');
  assert.deepEqual(h.started, ['a', 'b', 'dequeued:c', 'c'], 'the first in line takes the freed slot');
  await h.done('a');
  await h.done('c');
  await h.done('d');
  assert.deepEqual(h.queue.counts(), { running: 0, waiting: 0 });
});

test('a full line refuses further jobs, and groups do not share a line', () => {
  const h = harness(1, 2);
  for (const id of ['a', 'b', 'c']) h.queue.submit({ id, chatId: 1 });
  assert.throws(() => h.queue.submit({ id: 'd', chatId: 1 }), /1 background jobs running and 2 waiting/);
  assert.deepEqual(h.queue.submit({ id: 'x', chatId: 2 }), { state: 'started', ahead: 0 }, 'another group has its own slots');
});

test('waiting jobs can be cancelled, by whoever they belong to', async () => {
  const h = harness(1, 5);
  h.queue.submit({ id: 'a', chatId: 1, owner: 7 });
  h.queue.submit({ id: 'b', chatId: 1, owner: 7 });
  h.queue.submit({ id: 'c', chatId: 1, owner: 9 });
  assert.deepEqual(h.queue.cancelWaiting(1, (job) => job.owner === 7).map((j) => j.id), ['b'], 'the running one is not in the line');
  await h.done('a');
  assert.deepEqual(h.started, ['a', 'dequeued:c', 'c']);
});

test('while held, nothing new starts; pump starts the line once the hold is over', async () => {
  const h = harness(2, 5);
  h.setHold(true);
  assert.deepEqual(h.queue.submit({ id: 'a', chatId: 1 }), { state: 'queued', ahead: 0 }, 'even with free slots');
  h.queue.pump();
  assert.deepEqual(h.started, []);
  h.setHold(false);
  h.queue.pump();
  assert.deepEqual(h.started, ['dequeued:a', 'a']);
});

test('a job that throws frees its slot like one that finishes', async () => {
  const started: string[] = [];
  const queue = createJobQueue<Job>({
    maxRunning: 1,
    maxWaiting: 2,
    run: async (job) => {
      started.push(job.id);
      if (job.id === 'bad') throw new Error('boom');
    },
  });
  queue.submit({ id: 'bad', chatId: 1 });
  queue.submit({ id: 'next', chatId: 1 });
  await tick();
  assert.deepEqual(started, ['bad', 'next']);
});

test('a waiting job can be moved to another place in line, and the new order is kept', async () => {
  const h = harness(1, 5);
  for (const id of ['a', 'b', 'c', 'd']) h.queue.submit({ id, chatId: 1 });
  assert.deepEqual(h.queue.runningJobs(1).map((job) => job.id), ['a']);
  assert.deepEqual(h.queue.move(1, 'd', 1)?.map((job) => job.id), ['d', 'b', 'c'], 'to the front');
  assert.deepEqual(h.queue.move(1, 'b', 99)?.map((job) => job.id), ['d', 'c', 'b'], 'past the end = last');
  assert.deepEqual(h.queue.move(1, 'c', 0)?.map((job) => job.id), ['c', 'd', 'b'], 'below 1 = first');
  assert.equal(h.queue.move(1, 'a', 1), undefined, 'a running job cannot be moved');
  assert.equal(h.queue.move(1, 'zz', 1), undefined, 'nor an unknown one');
  assert.equal(h.queue.move(2, 'c', 1), undefined, "nor one from another group's line");
  await h.done('a');
  assert.deepEqual(h.started, ['a', 'dequeued:c', 'c'], 'the moved job takes the freed slot');
  assert.deepEqual(h.queue.runningJobs(1).map((job) => job.id), ['c']);
  await h.done('c');
  await h.done('d');
  await h.done('b');
  assert.deepEqual(h.started.filter((s) => !s.startsWith('dequeued')), ['a', 'c', 'd', 'b']);
  assert.deepEqual(h.queue.runningJobs(1), []);
});
