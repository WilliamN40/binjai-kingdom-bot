import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CpuMeter, jobGate, readFreeMb, SoftSemaphore, type JobLimits } from '../src/secretary/capacity.js';
import { createJobQueue } from '../src/secretary/job-queue.js';

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

const limits: JobLimits = { min: 2, max: 6, minFreeMb: 1536, maxCpuPct: 70, claudeGateFrom: 3, claudeMaxUsed: 0.5 };
const roomy = { freeMb: 3000, cpuPct: 20 };

test('jobGate: the minimum always runs, the maximum never is passed', () => {
  assert.equal(jobGate(0, limits, { freeMb: 0, cpuPct: 100 }, undefined).ok, true, 'below the minimum nothing is checked');
  assert.equal(jobGate(1, limits, { freeMb: undefined }, 0.99).ok, true);
  assert.equal(jobGate(6, limits, roomy, 0).ok, false);
  assert.match(jobGate(6, limits, roomy, 0).why!, /most is 6/);
});

test('jobGate: a job beyond the minimum needs free memory and spare CPU', () => {
  assert.equal(jobGate(2, limits, roomy, 0.9).ok, true, 'the 3rd job skips the Claude gate (it starts from 3 running)');
  assert.match(jobGate(2, limits, { freeMb: 1200, cpuPct: 10 }, 0).why!, /1200 MB free/);
  assert.match(jobGate(2, limits, { freeMb: 3000, cpuPct: 85 }, 0).why!, /CPU at 85%/);
  assert.equal(jobGate(2, limits, { freeMb: 3000, cpuPct: undefined }, 0).ok, true, 'no CPU history yet does not block');
  assert.equal(jobGate(2, limits, { freeMb: undefined }, 0).ok, false, 'unknown memory never lets more start');
});

test('jobGate: from the 4th job on, the Claude account in use must be under half its 5-hour window', () => {
  assert.equal(jobGate(3, limits, roomy, 0.3).ok, true);
  assert.match(jobGate(3, limits, roomy, 0.5).why!, /50% into its 5-hour limit/);
  assert.match(jobGate(4, limits, roomy, undefined).why!, /no Claude account/);
});

test('job queue: minimum at once, more only while mayStartMore agrees, re-checked on pump', async () => {
  let room = false;
  const asked: Array<[number, number]> = [];
  const finish = new Map<string, () => void>();
  const started: string[] = [];
  const queue = createJobQueue<{ id: string; chatId: number }>({
    minRunning: 2,
    maxRunning: 4,
    maxWaiting: 10,
    mayStartMore: (_chat, running, total) => {
      asked.push([running, total]);
      return room;
    },
    run: (job) => {
      started.push(job.id);
      return new Promise<void>((resolve) => finish.set(job.id, resolve));
    },
  });
  for (const id of ['a', 'b', 'c', 'd', 'e']) queue.submit({ id, chatId: 1 });
  assert.deepEqual(started, ['a', 'b'], 'two start without asking');
  assert.deepEqual(asked[0], [2, 2], 'the third asks, with the running counts');

  room = true;
  queue.pump();
  assert.deepEqual(started, ['a', 'b', 'c', 'd'], 'with room, up to the maximum');
  assert.deepEqual(queue.counts(1), { running: 4, waiting: 1 });

  room = false;
  finish.get('a')!();
  await tick();
  assert.deepEqual(started, ['a', 'b', 'c', 'd'], 'at 3 running and no room, e keeps waiting');
  finish.get('b')!();
  finish.get('c')!();
  await tick();
  assert.deepEqual(started, ['a', 'b', 'c', 'd', 'e'], 'below the minimum again, e starts');
});

test('job queue: a throwing mayStartMore counts as no room', () => {
  const started: string[] = [];
  const queue = createJobQueue<{ id: string; chatId: number }>({
    minRunning: 1,
    maxRunning: 3,
    maxWaiting: 5,
    mayStartMore: () => {
      throw new Error('boom');
    },
    run: (job) => {
      started.push(job.id);
      return new Promise<void>(() => {});
    },
  });
  queue.submit({ id: 'a', chatId: 1 });
  assert.deepEqual(queue.submit({ id: 'b', chatId: 1 }), { state: 'queued', ahead: 0 });
  assert.deepEqual(started, ['a']);
});

test('SoftSemaphore: soft slots for sure, extra ones only while the server has room', async () => {
  let extra = false;
  const slots = new SoftSemaphore(2, 4, () => extra, 10);
  const release: Array<() => void> = [];
  const order: string[] = [];
  const job = (name: string) =>
    slots.run(
      () =>
        new Promise<void>((resolve) => {
          order.push(name);
          release.push(resolve);
        }),
    );
  const runs = ['a', 'b', 'c', 'd', 'e'].map(job);
  await tick();
  assert.deepEqual(order, ['a', 'b'], 'soft limit without room');
  assert.equal(slots.queued, 3);

  extra = true;
  await tick(30);
  assert.deepEqual(order, ['a', 'b', 'c', 'd'], 'the recheck admits more, up to the hard ceiling');
  assert.equal(slots.running, 4);

  extra = false;
  release.shift()!();
  await tick();
  assert.deepEqual(order, ['a', 'b', 'c', 'd'], 'over the soft limit and no room: e waits');
  release.shift()!();
  release.shift()!();
  await tick();
  assert.deepEqual(order, ['a', 'b', 'c', 'd', 'e'], 'back under the soft limit, e goes');
  for (const r of release) r();
  await Promise.all(runs);
  assert.equal(slots.running, 0);
});

test('SoftSemaphore: a failing task frees its slot', async () => {
  const slots = new SoftSemaphore(1);
  await assert.rejects(slots.run(async () => Promise.reject(new Error('x'))));
  assert.equal(await slots.run(async () => 7), 7);
  assert.equal(slots.running, 0);
});

test('answers, tasks and jobs are separate pools: a full task pool never delays an answer', async () => {
  const answers = new SoftSemaphore(2, 2);
  const tasks = new SoftSemaphore(1);
  const never = new Promise<void>(() => {});
  void tasks.run(() => never);
  void tasks.run(() => never);
  let answered = false;
  await answers.run(async () => {
    answered = true;
  });
  assert.equal(answered, true);
  assert.equal(tasks.queued, 1);
});

test('readFreeMb: cgroup v2 limit minus use (page cache counts as free)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg2-'));
  fs.writeFileSync(path.join(dir, 'memory.max'), String(4096 * 1024 * 1024));
  fs.writeFileSync(path.join(dir, 'memory.current'), String(3000 * 1024 * 1024));
  fs.writeFileSync(path.join(dir, 'memory.stat'), `anon 1\ninactive_file ${500 * 1024 * 1024}\n`);
  const free = readFreeMb(dir)!;
  // 4096 - (3000 - 500) = 1596, unless the test machine itself has less available.
  assert.ok(free <= 1596 && free > 0, `got ${free}`);
});

test('readFreeMb: cgroup v1 and no cgroup fall back sensibly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg1-'));
  fs.mkdirSync(path.join(dir, 'memory'));
  fs.writeFileSync(path.join(dir, 'memory', 'memory.limit_in_bytes'), String(2048 * 1024 * 1024));
  fs.writeFileSync(path.join(dir, 'memory', 'memory.usage_in_bytes'), String(1024 * 1024 * 1024));
  const free = readFreeMb(dir)!;
  assert.ok(free <= 1024 && free > 0, `got ${free}`);
  const none = readFreeMb(path.join(dir, 'missing'));
  assert.ok(none !== undefined && none > 0, 'the machine\'s own figure');
});

test('CpuMeter: averages cgroup CPU time over the window, per allowed CPU', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-'));
  fs.writeFileSync(path.join(dir, 'cpu.max'), '200000 100000');
  const meter = new CpuMeter(dir);
  fs.writeFileSync(path.join(dir, 'cpu.stat'), 'usage_usec 0\n');
  assert.equal(meter.read(0), undefined, 'no history yet');
  // 60 s later, 60 s of CPU used out of 2 CPUs × 60 s = 50%.
  fs.writeFileSync(path.join(dir, 'cpu.stat'), `usage_usec ${60_000_000}\n`);
  assert.equal(Math.round(meter.read(60_000)!), 50);
  // 10 minutes on, the old samples have dropped out of the 5-minute window.
  fs.writeFileSync(path.join(dir, 'cpu.stat'), `usage_usec ${60_000_000}\n`);
  meter.read(400_000);
  assert.equal(Math.round(meter.read(700_000)!), 0);
});
