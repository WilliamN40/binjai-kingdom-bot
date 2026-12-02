import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-router-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.SECRETARY_TIMEZONE = 'Asia/Singapore';
process.env.CLAUDE_MODEL = 'claude-opus-5-5';
delete process.env.SECRETARY_MODEL;
delete process.env.SECRETARY_MODEL_ROUTER;
delete process.env.SECRETARY_ROUTER_FAST_MODEL;

const { config } = await import('../src/config.js');
const router = await import('../src/secretary/model-router.js');
const { askSecretary, buildSecretaryOptions, describeSettings, sdkRuntime } = await import('../src/secretary/agent.js');
const { RunTrace } = await import('../src/secretary/run-trace.js');

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const HAIKU = 'claude-haiku-5-5';
const OPUS = 'claude-opus-5-5';
const FABLE = 'claude-fable-5-2';

beforeEach(() => {
  (config as { SECRETARY_MODEL_ROUTER: boolean }).SECRETARY_MODEL_ROUTER = true;
  (config as { SECRETARY_ROUTER_FAST_MODEL: string }).SECRETARY_ROUTER_FAST_MODEL = 'haiku';
});

const route = (question: string, extra: Partial<Parameters<typeof router.routeModel>[0]> = {}) =>
  router.routeModel({ group: {}, question, ...extra });

test('ordinary questions start on the small model', () => {
  for (const q of ['what did Bob say yesterday?', 'cuaca hari ini gimana', 'remind me sat 10am to rewatch silent witch', 'next bus at hall 1?']) {
    assert.deepEqual(route(q), { model: HAIKU, kind: 'fast', reason: 'default' }, q);
  }
});

test('code, bookings, outside contact, settings and research go straight to the default model', () => {
  const cases: [string, string][] = [
    ['can you open a PR for this', 'code'],
    ['fix the hook so it stops deleting', 'code'],
    ['/deploy main when?', 'code'],
    ['book SALAI for 4 pax', 'booking'],
    ['tolong batalin reservasi', 'booking'],
    ['send an email to the landlord', 'outbound'],
    ['kirim wa ke dia', 'outbound'],
    ['change the house rules to english only', 'settings'],
    ['research the best laptop under 2k and compare them', 'research'],
  ];
  for (const [q, reason] of cases) assert.deepEqual(route(q), { model: OPUS, kind: 'strong', reason }, q);
  assert.equal(route('x'.repeat(2000)).reason, 'long');
  assert.equal(route('do this please', { repliedTo: 'Bob: the booking at SALAI needs a deposit' }).reason, 'booking', 'the replied-to message counts');
});

test('rules learned from run traces: automation, feature requests, phone calls, complaints about the bot', () => {
  // Each of these was handed over by Haiku (or answered badly on it) on 2 Dec.
  const cases: [string, string][] = [
    ['can you ping @Dmark003 and @WilliamN40 to do mrtle.lol every 1 hr from 9am', 'automation'],
    ['whenever its a mahiru sticker i want you to reply with your own', 'automation'],
    ['telfon dmark setiap 5 menit kalau dia belum mengerjakan mrtle', 'automation'],
    ['ping dmark until he says setuju', 'automation'],
    ['can you add call feature', 'automation'],
    ['try to call me', 'outbound'],
    ['udah bisa telfon orang blom', 'outbound'],
    ['ini jelek bgt si ga structured gitu pesannya', 'feedback'],
    ['woi ini knp masi dikirim disini', 'feedback'],
    ['masukin ke eval dataset pls', 'feedback'],
  ];
  for (const [q, reason] of cases) assert.deepEqual(route(q), { model: OPUS, kind: 'strong', reason }, q);
  // Everyday questions that share words with them stay on the small model.
  for (const q of ['what time is it every where', 'what is this called', 'remind me at 8pm to buy serapair', 'jam berapa sekarang', 'call it a day lol', 'automata theory meaning?']) {
    assert.equal(route(q).kind, 'fast', q);
  }
});

test('complaints about the bot, not banter or a status question about evals', () => {
  for (const q of ['ini apasi knp lu masi ngetik di general trs', 'knp lu jdi ngubah ngubah sesuatu', '/eval bad wrong topic']) {
    assert.equal(route(q).reason, 'feedback', q);
  }
  // Held-out false escalations (2 Dec eval of PR #25).
  for (const q of ['@binjai_kingdom_bot status on my eval?', 'Pake dengkul gua knp lu cari masalah bgt']) {
    assert.equal(route(q).kind, 'fast', q);
  }
});

test('a short go-ahead right after a default-model run stays on the default model', () => {
  const opusRun = (text: string, extra: Partial<{ repliesToBot: boolean; mentionsBot: boolean; model: string }> = {}) =>
    route(text, { followUp: { model: OPUS, text, repliesToBot: true, mentionsBot: /@binjai_kingdom_bot/.test(text), ...extra } });
  for (const q of ['yes do that', '@binjai_kingdom_bot juga', 'ini juga @binjai_kingdom_bot', 'lanjut', 'ok sure put end of queue', 'gas', 'yes 1 and 2 is max', 'continue the topics', '@binjai_kingdom_bot']) {
    assert.deepEqual(opusRun(q), { model: OPUS, kind: 'strong', reason: 'follow-up' }, q);
  }
  // Not a go-ahead, or nothing to follow: decided as usual.
  for (const q of ['what are current running jobs', 'ya ampun capek gw hari ini wkwk lol banget', 'cuaca hari ini gimana']) {
    assert.equal(opusRun(q).kind, 'fast', q);
  }
  assert.equal(opusRun('yes do that', { model: HAIKU }).kind, 'fast', 'after a small-model run');
  assert.equal(route('yes do that').kind, 'fast', 'no run to follow');
  // Only mentions: a go-ahead only when it mentions the bot under one of its own messages.
  assert.equal(opusRun('@WilliamN40 @seanwinst').kind, 'fast', 'tagging the managers');
  assert.equal(opusRun('@binjai_kingdom_bot', { repliesToBot: false }).kind, 'fast', 'bare mention under someone else');
  // The question with its added context ("(Their previous message ...)") is not what is checked.
  assert.equal(
    route('yes do that\n\n(Their previous message in this group was at 2026-12-02 16:47.)', {
      followUp: { model: OPUS, text: 'yes do that', repliesToBot: true, mentionsBot: false },
    }).reason,
    'follow-up',
  );
});

test('run-models remembers the model per posted message and per asker for 15 minutes', async () => {
  const runs = await import('../src/secretary/run-models.js');
  runs.clearRunModels();
  const t0 = 1_000_000;
  runs.noteRunModel(-1, { userId: 7, thread: 3, model: OPUS, messageIds: [100, 101] }, t0);
  assert.equal(runs.modelOfBotMessage(-1, 101), OPUS);
  assert.equal(runs.modelOfBotMessage(-1, 102), undefined);
  assert.equal(runs.lastRunModel(-1, 7, 3, 15 * 60_000, t0 + 14 * 60_000), OPUS);
  assert.equal(runs.lastRunModel(-1, 7, 3, 15 * 60_000, t0 + 16 * 60_000), undefined);
  assert.equal(runs.lastRunModel(-1, 7, 4, 15 * 60_000, t0), undefined, 'other topic');
  assert.equal(runs.lastRunModel(-2, 7, 3, 15 * 60_000, t0), undefined, 'other group');
  runs.noteRunModel(-1, { userId: 7, thread: 3, model: undefined }, t0);
  assert.equal(runs.modelOfBotMessage(-1, 100), OPUS, 'a run without a model changes nothing');
});

test('words that only contain a trigger do not count', () => {
  assert.equal(route('kalian lagi apa').kind, 'fast');
  assert.equal(route('what a wonderful pray day').kind, 'fast');
});

test('background jobs start on the default model; scheduled tasks keep the group model', () => {
  assert.deepEqual(route('anything', { background: true }), { model: OPUS, kind: 'strong', reason: 'background' });
  assert.deepEqual(route('anything', { scheduled: true }), { model: OPUS, kind: 'fixed', reason: 'scheduled' });
  assert.deepEqual(route('anything', { scheduled: true, group: { model: 'claude-sonnet-5-5' } }), { model: 'claude-sonnet-5-5', kind: 'fixed', reason: 'group model' });
});

test('a model chosen on purpose wins over the router', () => {
  assert.deepEqual(route('hi', { group: { model: OPUS } }), { model: OPUS, kind: 'fixed', reason: 'group model' });
  assert.deepEqual(route('hi', { model: 'claude-sonnet-5-5' }), { model: 'claude-sonnet-5-5', kind: 'fixed', reason: 'run model' });
  assert.deepEqual(route('hi', { model: FABLE, background: true }), { model: FABLE, kind: 'fixed', reason: 'run model' });
});

test('Fable only when someone names it', () => {
  assert.deepEqual(route('use fable for this one'), { model: FABLE, kind: 'fixed', reason: 'fable asked' });
  assert.deepEqual(route('pake fable dong'), { model: FABLE, kind: 'fixed', reason: 'fable asked' });
  assert.equal(route('what is a fable?').kind, 'fast');
  assert.deepEqual(router.escalationModel(undefined, 'q'), { model: OPUS });
  assert.deepEqual(router.escalationModel('opus', 'q'), { model: OPUS });
  assert.ok('refused' in router.escalationModel('fable', 'just a question'));
  assert.deepEqual(router.escalationModel('fable', 'please use fable'), { model: FABLE });
  assert.ok('refused' in router.escalationModel('sonnet', 'q'));
});

test('the switch: SECRETARY_MODEL_ROUTER=false, or a fast model that is the default, means no routing', () => {
  (config as { SECRETARY_MODEL_ROUTER: boolean }).SECRETARY_MODEL_ROUTER = false;
  assert.deepEqual(route('hi'), { model: OPUS, kind: 'fixed', reason: 'router off' });
  assert.deepEqual(route('hi', { background: true }), { model: OPUS, kind: 'fixed', reason: 'router off' });
  assert.match(router.describeModelSetting({}), /^default \(claude-opus-5-5\)$/);
  (config as { SECRETARY_MODEL_ROUTER: boolean }).SECRETARY_MODEL_ROUTER = true;
  (config as { SECRETARY_ROUTER_FAST_MODEL: string }).SECRETARY_ROUTER_FAST_MODEL = 'opus';
  assert.equal(route('hi').kind, 'fixed');
});

test('settings show the router', () => {
  assert.match(router.describeModelSetting({}), /^auto \(answers start on claude-haiku-5-5/);
  assert.equal(router.describeModelSetting({ model: OPUS }), OPUS);
});

test('the handover note lists only tools that may have changed something', () => {
  const note = router.handoverNote('needs a PR', ['Grep', 'Read', 'telegram', 'run_command', 'telegram', 'mcp__lightpanda__goto']);
  assert.match(note, /needs a PR/);
  assert.match(note, /telegram, run_command\./);
  assert.doesNotMatch(note, /Grep|lightpanda/);
  assert.match(router.handoverNote('x', ['Grep']), /only looked things up/);
});

// ── The run itself, with a stand-in for Claude ──────────────────────────

type FakeOptions = {
  model?: string;
  systemPrompt?: string;
  abortController?: AbortController;
  mcpServers?: Record<string, { instance?: { _registeredTools?: Record<string, { handler: (args: unknown, extra: unknown) => Promise<unknown> }> } }>;
};
type Step = (call: { options: FakeOptions; prompt: string; tools: string[] }) => AsyncGenerator<unknown>;

let chatSeq = -1009100;
function group(extra: Record<string, unknown> = {}) {
  return { chatId: chatSeq--, title: 'T', enabled: true, enabledAt: '2026-12-01T00:00:00Z', enabledBy: 1, ...extra };
}

/** Runs askSecretary with `steps` standing in for Claude, one per query() call. */
async function run(question: string, steps: Step[], extra: Record<string, unknown> = {}) {
  const calls: { model?: string; prompt: string; tools: string[]; systemPrompt?: string }[] = [];
  const original = sdkRuntime.query;
  sdkRuntime.query = ((args: { prompt: AsyncIterable<{ message: { content: unknown } }>; options: FakeOptions }) => {
    const index = calls.length;
    return (async function* () {
      let prompt = '';
      for await (const first of args.prompt) {
        const content = first.message.content;
        prompt = typeof content === 'string' ? content : JSON.stringify(content);
        break;
      }
      const tools = Object.keys(args.options.mcpServers?.secretary?.instance?._registeredTools ?? {});
      calls.push({ model: args.options.model, prompt, tools, systemPrompt: args.options.systemPrompt });
      const step = steps[index];
      if (!step) throw new Error(`unexpected query #${index + 1}`);
      yield* step({ options: args.options, prompt, tools });
    })();
  }) as never;
  const trace = new RunTrace();
  try {
    const result = await askSecretary({ group: group(), question, asker: 'Alice', askerId: 1, botName: 'Sekre', trace, ...extra } as never);
    return { result, calls, trace };
  } finally {
    sdkRuntime.query = original;
  }
}

const answer = (text: string): Step =>
  async function* () {
    yield { type: 'result', subtype: 'success', is_error: false, result: text, num_turns: 1, total_cost_usd: 0.01 };
  };

/** The small model calls escalate, then (like a real run) keeps going until it is aborted. */
const escalates = (reason: string, then?: string): Step =>
  async function* ({ options }) {
    const escalate = options.mcpServers!.secretary.instance!._registeredTools!.escalate;
    const res = (await escalate.handler({ reason }, {})) as { isError?: boolean };
    assert.ok(!res.isError);
    if (then) {
      // An answer written right after escalating must not be posted.
      yield { type: 'result', subtype: 'success', is_error: false, result: then, num_turns: 1 };
    }
    await new Promise<void>((resolve) => {
      const signal = options.abortController!.signal;
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    });
    throw new Error('Claude Code process aborted by user');
  };

test('a simple question is answered on the small model, which has the escalate tool and the note', async () => {
  const { result, calls, trace } = await run('what time is it in Tokyo?', [answer('3 pm')]);
  assert.equal(result.text, '3 pm');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, HAIKU);
  assert.ok(calls[0].tools.includes('escalate'));
  assert.match(calls[0].systemPrompt ?? '', /## Your model/);
  assert.deepEqual([trace.model, trace.route, trace.routeReason, trace.escalatedFrom], [HAIKU, 'fast', 'default', undefined]);
});

test('escalate restarts the question on the default model and says so in its prompt', async () => {
  const { result, calls, trace } = await run('what does this error mean?', [escalates('needs careful judgement', 'half an answer'), answer('the full answer')]);
  assert.equal(result.text, 'the full answer', 'only the big model answer is posted');
  assert.deepEqual(
    calls.map((c) => c.model),
    [HAIKU, OPUS],
  );
  assert.doesNotMatch(calls[0].prompt, /handed it to you/);
  assert.match(calls[1].prompt, /A smaller model started on this question and handed it to you \(its reason: needs careful judgement\)/);
  assert.ok(!calls[1].tools.includes('escalate'), 'the big model cannot escalate again');
  assert.doesNotMatch(calls[1].systemPrompt ?? '', /## Your model/);
  assert.deepEqual([trace.model, trace.route, trace.escalatedFrom], [OPUS, 'escalated', HAIKU]);
  const fields = trace.fields('answered');
  assert.equal(fields.route, 'escalated');
  assert.equal(fields.escalatedFrom, HAIKU);
});

test('if the small model fails before doing anything, the default model answers instead', async () => {
  const fails: Step = async function* () {
    throw new Error('model not available');
  };
  const { result, calls, trace } = await run('how are you', [fails, answer('fine')]);
  assert.equal(result.text, 'fine');
  assert.deepEqual(
    calls.map((c) => c.model),
    [HAIKU, OPUS],
  );
  assert.equal(trace.routeReason, 'fast failed');
});

test('background jobs, code questions and a set /model never touch the small model', async () => {
  let r = await run('anything at all', [answer('ok')], { background: true });
  assert.deepEqual([r.calls[0].model, r.calls[0].tools.includes('escalate')], [OPUS, false]);
  r = await run('open a PR for the router', [answer('ok')]);
  assert.deepEqual([r.calls[0].model, r.trace.routeReason], [OPUS, 'code']);
  r = await run('hi', [answer('ok')], { group: group({ model: 'claude-sonnet-5-5' }) });
  assert.deepEqual([r.calls[0].model, r.trace.route], ['claude-sonnet-5-5', 'fixed']);
  r = await run('hi', [answer('ok')], { scheduled: true });
  assert.deepEqual([r.calls[0].model, r.trace.route], [OPUS, 'fixed']);
});

test('<settings> shows the router, and buildSecretaryOptions without a route still picks one', () => {
  assert.match(describeSettings(group() as never), /Model: auto \(answers start on claude-haiku-5-5/);
  assert.match(describeSettings(group({ model: OPUS }) as never), /Model: claude-opus-5-5\n/);
  const trace = new RunTrace();
  const options = buildSecretaryOptions({ group: group(), question: 'hi', asker: 'A', botName: 'S', trace } as never, new AbortController(), []);
  assert.equal(options.model, HAIKU);
  assert.doesNotMatch(String(options.systemPrompt), /## Your model/, 'no escalate tool, so no note about it');
});

test('an empty final answer posts nothing, with or without the telegram tool', async () => {
  const posted: string[] = [];
  const { result, trace } = await run('look at this photo', [answer('  ')], { onAnswer: async (text: string) => void posted.push(text) });
  assert.deepEqual(posted, [], 'no stand-in text such as "I have nothing to say to that."');
  assert.equal(result.text, '');
  assert.equal(trace.postedAnswers, 0);
  const quiet = await run('look at this photo', [answer('')]);
  assert.equal(quiet.result.text, '');
});
