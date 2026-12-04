import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'steering-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.SECRETARY_TIMEZONE = 'Asia/Singapore';

const { RunInbox, SteerRegistry, steerText, passOnText, userMessage, ENDED_GRACE_MS } = await import('../src/secretary/steering.js');
const { collectAnswers } = await import('../src/secretary/agent.js');
type SteerTarget = import('../src/secretary/steering.js').SteerTarget;

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const textOf = (m: { message: { content: unknown } }) =>
  typeof m.message.content === 'string' ? m.message.content : (m.message.content as Array<{ type: string; text?: string }>).find((b) => b.type === 'text')?.text;

/** Reads what the SDK would read from an inbox, until it ends. */
async function drain(inbox: InstanceType<typeof RunInbox>): Promise<string[]> {
  const seen: string[] = [];
  for await (const m of inbox) seen.push(textOf(m)!);
  return seen;
}

test('messages pushed while a run waits for a slot follow its question, in order', async () => {
  const inbox = new RunInbox();
  assert.equal(inbox.push('added 1'), true);
  assert.equal(inbox.push('added 2'), true);
  const reading = drain(inbox);
  inbox.start(userMessage('the question'));
  await new Promise((r) => setTimeout(r, 5));
  inbox.push('added 3');
  await new Promise((r) => setTimeout(r, 5));
  inbox.close();
  assert.deepEqual(await reading, ['the question', 'added 1', 'added 2', 'added 3']);
});

test('a closed inbox takes nothing more, but what was handed over before is still read', async () => {
  const inbox = new RunInbox();
  inbox.start(userMessage('q'));
  inbox.push('just before closing');
  inbox.close();
  assert.equal(inbox.push('too late'), false);
  assert.equal(inbox.isOpen, false);
  assert.ok(inbox.closedAt);
  assert.deepEqual(await drain(inbox), ['q', 'just before closing']);
});

test('an inbox that never started ends when closed, and can only be read once', async () => {
  const inbox = new RunInbox();
  const reading = drain(inbox);
  inbox.close();
  assert.deepEqual(await reading, []);
  await assert.rejects(drain(inbox), /only be read once/);
  const started = new RunInbox();
  started.start(userMessage('q'));
  assert.throws(() => started.start(userMessage('again')), /already started/);
});

test('pictures go before the text and every message asks to be delivered at the next step', () => {
  const m = userMessage('look', [{ data: 'AAAA', mediaType: 'image/png' }]) as unknown as { priority: string; message: { content: Array<{ type: string }> } };
  assert.equal(m.priority, 'next');
  assert.deepEqual(m.message.content.map((b) => b.type), ['image', 'text']);
  assert.equal((userMessage('plain') as unknown as { message: { content: unknown } }).message.content, 'plain');
});

// ── collectAnswers ───────────────────────────────────────────────────

const result = (text: string, extra: Record<string, unknown> = {}) => ({ type: 'result', subtype: 'success', result: text, num_turns: 2, total_cost_usd: 0.01, ...extra });
const assistant = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });

async function* stream(items: Array<Record<string, unknown> | (() => void)>) {
  for (const item of items) {
    if (typeof item === 'function') item();
    else yield item as never;
  }
}

test('one answer: handed on once, and the input closes at the result', async () => {
  const inbox = new RunInbox();
  inbox.start(userMessage('q'));
  const got: string[] = [];
  const run = await collectAnswers(stream([assistant('thinking'), result('the answer')]), inbox, async (t) => {
    got.push(t);
  });
  assert.deepEqual(got, ['the answer']);
  assert.equal(inbox.isOpen, false);
  assert.equal(run.answers, 1);
  assert.equal(run.turns, 2);
});

test('a message accepted as the first turn ends is still read after closing, and its answer follows the first', async () => {
  const inbox = new RunInbox();
  inbox.start(userMessage('q'));
  const reading = drain(inbox); // the SDK reading the input
  const got: string[] = [];
  const run = await collectAnswers(
    stream([
      () => assert.equal(inbox.push('also this'), true), // accepted just before the result
      result('first'),
      () => assert.equal(inbox.push('after the result'), false, 'refused: it starts a new answer'),
      result('second'), // the further turn the SDK runs for "also this"
    ]),
    inbox,
    async (t) => {
      got.push(t);
    },
  );
  assert.deepEqual(got, ['first', 'second']);
  assert.deepEqual(await reading, ['q', 'also this'], 'nothing accepted is dropped, nothing refused gets in');
  assert.equal(run.turns, 4);
});

test('a message sent while the answer is being posted is refused, so it can start a new answer', async () => {
  const inbox = new RunInbox();
  inbox.start(userMessage('q'));
  let pushedDuringPost: boolean | undefined;
  await collectAnswers(stream([result('done')]), inbox, async () => {
    await new Promise((r) => setTimeout(r, 5));
    pushedDuringPost = inbox.push('late');
  });
  assert.equal(pushedDuringPost, false);
});

test('a failed first turn fails the run; a failure after an answer does not', async () => {
  const fresh = () => {
    const inbox = new RunInbox();
    inbox.start(userMessage('q'));
    return inbox;
  };
  await assert.rejects(
    collectAnswers(stream([{ type: 'result', subtype: 'error_during_execution', errors: ['boom'] }]), fresh(), async () => {}),
    /boom/,
  );
  const got: string[] = [];
  const run = await collectAnswers(
    stream([result('main answer'), { type: 'result', subtype: 'error_during_execution', errors: ['later turn broke'] }]),
    fresh(),
    async (t) => {
      got.push(t);
    },
  );
  assert.deepEqual(got, ['main answer']);
  assert.equal(run.answers, 1);

  async function* exitsAfterAnswer() {
    yield result('kept') as never;
    throw new Error('process exited with code 1');
  }
  const kept: string[] = [];
  await collectAnswers(exitsAfterAnswer(), fresh(), async (t) => {
    kept.push(t);
  });
  assert.deepEqual(kept, ['kept'], 'an exit reported after the answer is not a failure');
});

test('an answer that cannot be posted fails the run, even after an earlier answer went out', async () => {
  const fresh = () => {
    const inbox = new RunInbox();
    inbox.start(userMessage('q'));
    return inbox;
  };
  await assert.rejects(
    collectAnswers(stream([result('the answer')]), fresh(), async () => {
      throw new Error('Too Many Requests: retry after 5');
    }),
    /Too Many Requests/,
    'the person must be told, not left with nothing',
  );
  let calls = 0;
  await assert.rejects(
    collectAnswers(stream([result('first'), result('second')]), fresh(), async () => {
      if (++calls === 2) throw new Error('network down');
    }),
    /network down/,
  );
});

test('running out of turns hands on what was said last; no result at all is an error', async () => {
  const inbox = new RunInbox();
  inbox.start(userMessage('q'));
  const got: string[] = [];
  await collectAnswers(stream([assistant('partial work'), { type: 'result', subtype: 'error_max_turns', num_turns: 50 }]), inbox, async (t) => {
    got.push(t);
  });
  assert.deepEqual(got, ['partial work']);

  const empty = new RunInbox();
  empty.start(userMessage('q'));
  await assert.rejects(collectAnswers(stream([assistant('no result follows')]), empty, async () => {}), /without an answer/);
});

test('the text of one turn does not leak into the next', async () => {
  const inbox = new RunInbox();
  inbox.start(userMessage('q'));
  const got: string[] = [];
  await collectAnswers(
    stream([assistant('turn one text'), () => inbox.push('more'), result(''), result('', { subtype: 'success' })]),
    inbox,
    async (t) => {
      got.push(t);
    },
  );
  assert.deepEqual(got, ['turn one text', ''], 'the second turn said nothing of its own');
});

// ── Who can steer what ───────────────────────────────────────────────

function fakeTarget(askerId: number | undefined, questionId: number | undefined, kind: 'answer' | 'job' = 'answer') {
  let closedAt: number | undefined;
  const got: string[] = [];
  const target: SteerTarget = {
    kind,
    askerId,
    questionId,
    steered: [],
    deliver: (compose) => {
      if (closedAt !== undefined) return false;
      got.push(compose(false));
      return true;
    },
    isOpen: () => closedAt === undefined,
    closedAt: () => closedAt,
  };
  return { target, got, close: (at = Date.now()) => (closedAt = at) };
}

test("anyone in the group steers through the question and the run's posts", () => {
  const reg = new SteerRegistry();
  const run = fakeTarget(111, 500);
  reg.link(-1, 500, run.target); // the question
  reg.link(-1, 501, run.target); // a progress post
  assert.equal(reg.lookup(-1, 500).kind, 'open');
  assert.equal(reg.lookup(-1, 501).kind, 'open');
  assert.equal(reg.lookup(-1, 999).kind, 'none', 'an unrelated message');
  assert.equal(reg.lookup(-2, 500).kind, 'none', 'same number in another group');

  const hookRun = fakeTarget(undefined, 600);
  reg.link(-1, 601, hookRun.target);
  assert.equal(reg.lookup(-1, 601).kind, 'open', 'a hook-started run too');
});

test('a message written as its run finished is a new question; one written later is not special', () => {
  const reg = new SteerRegistry();
  const run = fakeTarget(111, 500);
  reg.link(-1, 500, run.target);
  const now = Date.now();
  run.close(now);
  assert.equal(reg.lookup(-1, 500, now + 1000).kind, 'ended');
  assert.equal(reg.lookup(-1, 500, now + ENDED_GRACE_MS + 1).kind, 'none');
  reg.sweep(now + 11 * 60_000);
  assert.equal(reg.size(), 0, 'forgotten after a while');
});

test('a message linked to an answer and the job it started reaches whichever is still running', () => {
  const reg = new SteerRegistry();
  const answer = fakeTarget(111, 500);
  const job = fakeTarget(111, 500, 'job');
  reg.link(-1, 500, answer.target);
  reg.link(-1, 500, job.target);
  answer.close();
  const found = reg.lookup(-1, 500);
  assert.equal(found.kind, 'open');
  assert.deepEqual(found.kind === 'open' ? found.targets.map((t) => t.kind) : [], ['job']);
});

test('what reaches the run says who sent it and whether it replaces the question', () => {
  const add = steerText({ who: 'William N (@WilliamN40)', messageId: 7, text: 'also check Gojek', edited: false, isQuestion: false, job: false, fromAsker: true });
  assert.match(add, /^William N \(@WilliamN40\) added this while you were working \(msg 7\):\nalso check Gojek/);
  const edit = steerText({ who: 'W', messageId: 5, text: 'cancel the 5-person one', edited: true, isQuestion: true, job: false, fromAsker: true });
  assert.match(edit, /^W edited their question \(msg 5\) while you were working\. It now reads:\ncancel the 5-person one/);
  assert.match(edit, /newest version/);
  const waiting = steerText({ who: 'W', messageId: 9, text: 'only 2025 photos', edited: false, isQuestion: false, job: true, waiting: true, fromAsker: true });
  assert.match(waiting, /added this before this job started/);
  assert.doesNotMatch(waiting, /while you were working/);
  const jobEdit = steerText({ who: 'W', messageId: 3, text: 'x', edited: true, isQuestion: true, job: true, fromAsker: true });
  assert.match(jobEdit, /edited their request/);
  assert.doesNotMatch(add, /not the person who asked/, 'nothing extra for the asker');
  const friend = steerText({ who: 'sean (@seanwinst)', messageId: 8, text: 'make it 4, I am not coming', edited: false, isQuestion: false, job: false, fromAsker: false });
  assert.match(friend, /sean is not the person who asked/);
  assert.match(friend, /check with them first/);
});

test('a message handed back no longer leads to the run that handed it back', () => {
  const reg = new SteerRegistry();
  const run = fakeTarget(111, 500);
  reg.link(-1, 500, run.target);
  reg.link(-1, 777, run.target); // a reply passed to it
  reg.unlink(-1, 777, run.target);
  assert.equal(reg.lookup(-1, 777).kind, 'none');
  assert.equal(reg.lookup(-1, 500).kind, 'open', 'its question still does');
  reg.unlink(-1, 999, run.target); // nothing linked: no error
});

test('a run told about a passed-on message hears who asked, why it came, and how to hand it back', () => {
  const text = passOnText({ who: 'sean (@seanwinst)', messageId: 32540, text: 'make it 4 people', why: 'it is about the SALAI booking you are making', fromAsker: false });
  assert.match(text, /^sean \(@seanwinst\) asked this \(msg 32540\) while you were working\. Another of your runs picked it up and passed it to you/);
  assert.match(text, /its reason: it is about the SALAI booking you are making/);
  assert.ok(text.includes('\nmake it 4 people\n'), 'the person\'s words, as written');
  assert.match(text, /hand it back with answer_separately/);
  assert.match(text, /sean is not the person who asked/);
  const own = passOnText({ who: 'W', messageId: 1, text: 'x', why: 'y', fromAsker: true, waiting: true });
  assert.match(own, /before this job started/);
  assert.doesNotMatch(own, /not the person who asked/);
  const added = steerText({ who: 'W', messageId: 7, text: 'what is 17*3', edited: false, isQuestion: false, job: false, fromAsker: true });
  assert.match(added, /If msg 7 is not about your task at all, hand it back with answer_separately/);
});

test('cost adds up across attempts: a run that ran out on one account keeps what it spent there', async () => {
  const { RunTrace } = await import('../src/secretary/run-trace.js');
  const trace = new RunTrace();
  const fresh = () => {
    const inbox = new RunInbox();
    inbox.start(userMessage('q'));
    return inbox;
  };
  // First account: an hour of work, then the plan limit.
  await assert.rejects(
    collectAnswers(
      stream([
        { type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } },
        { type: 'result', subtype: 'success', is_error: true, result: 'limit reached', num_turns: 40, total_cost_usd: 12.5 },
      ]),
      fresh(),
      async () => {},
      2,
      trace,
    ),
    { name: 'PlanLimitError' },
  );
  assert.equal(trace.costUsd, 12.5);
  // Second account: a tiny attempt must add to it, not replace it.
  await collectAnswers(stream([result('done', { total_cost_usd: 0.005 })]), fresh(), async () => {}, 7, trace);
  assert.equal(Math.round((trace.costUsd ?? 0) * 1000) / 1000, 12.505);
});
