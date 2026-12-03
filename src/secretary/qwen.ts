/**
 * /qwen: a local open model (Qwen3.5-9B, Q4_K_M, on llama.cpp) that the owner or a manager asks
 * directly, for things Claude will not or cannot do. It is used only through this command: Claude
 * is not given it as a tool and is not told to use it.
 *
 * The owner gave it the widest reach short of the server itself. It runs as an agent in the
 * group's jobs machine through jobq (/work/llm/qwen.py there; one run per group, paused during
 * calls, never on the workbench, where ~6.5 GB and the cores for minutes would starve calls, hooks
 * and commands):
 * - a shell in the group's workspace (files, skills, hook scripts; the record read-only), with
 *   nothing beyond the sandbox: no host, no private network, no group secrets (jobq drops them);
 * - changes to the group's Claude assistant, which it only proposes and the bot applies here,
 *   from a fixed list: memory notes, house rules, effort, model, silent hours, quiet reactions and
 *   hook switches, and edits to the group's record (transcript/, digests/, notes.md), with a copy
 *   of each file kept for undo. Never payments, secrets, deploys, Claude accounts or managers.
 * Every change is reported with the answer, and "/qwen undo" puts the last run's changes back.
 * The prompt reaches the machine as data (an environment variable written to a file), never as
 * part of the shell command; the answer is posted as plain text, labelled as the local model's.
 */

import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config.js';
import { runInSandbox } from './sandbox.js';
import { listHooks, setHookEnabled } from './hooks.js';
import { parseSilentHours } from './silent-hours.js';
import { EFFORT_LEVELS, getGroup, resolveModel, setGroupEffort, setGroupModel, updateGroupSettings, type EffortLevel } from './state.js';
import { appendNote, editNote, groupDir, listNotes, removeNotes, restoreNoteLines } from './transcript.js';

export const QWEN_MAX_PROMPT = 6000;
/** Longest a run may work (owner: long, hard tasks): 3 hours. jobq stops it then. */
export const QWEN_RUN_SECONDS = 3 * 3600;
/** jobq may first hold the run up to 10 minutes behind other jobs; then the run; then a margin. */
export const QWEN_TIMEOUT_SECONDS = 600 + QWEN_RUN_SECONDS + 300;
/** How often the bot looks at a run in progress. */
export const QWEN_POLL_MS = 10_000;
export const HOUSE_RULES_MAX = 3000;
const NOTE_MAX = 800;

export interface QwenRequest {
  prompt: string;
  /** "/qwen think ...": let the model reason first (slower). */
  think: boolean;
}

/** The task from "/qwen [think] <text>", with the replied-to message's text when there is one. */
export function parseQwen(args: string, replied?: string): QwenRequest | undefined {
  let text = args.trim();
  let think = false;
  const flag = /^think\b[:\s]*/i.exec(text);
  if (flag) {
    think = true;
    text = text.slice(flag[0].length).trim();
  }
  const quoted = (replied ?? '').trim();
  if (!text && !quoted) return undefined;
  const prompt = quoted && text ? `${text}\n\nThe message this is about:\n${quoted}` : text || quoted;
  return { prompt: prompt.slice(0, QWEN_MAX_PROMPT), think };
}

/** jobq user names: lowercase letters, digits and "_". */
export function qwenUser(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || 'owner';
}

/*
 * The sandbox runner ends any one command after 5 minutes, and a run takes longer, so the run is
 * started in the background (its own session, so it outlives the starting command) and the bot
 * then looks at it every QWEN_POLL_MS with short commands. Files per run, in /work/llm/runs/:
 * <id>.prompt (removed when read), .out (the agent's stdout), .err (jobq's lines: its job id),
 * .rc (exit code, written last) and .progress (the agent's current stage, as JSON).
 */
const RUN_FILES = 'r=/work/llm/runs/"$QWEN_RUN"';

export const QWEN_START =
  `mkdir -p /work/llm/runs && find /work/llm/runs -type f -mmin +1440 -delete 2>/dev/null; ${RUN_FILES} && ` +
  'printf "%s" "$QWEN_PROMPT" > "$r.prompt" && ' +
  // The whole wrapper gets its own session ($0 is the run's file prefix), so nothing that ends the
  // starting command's process group can stop the run or the .rc it writes at the end.
  `setsid bash -c 'env -u QWEN_PROMPT QWEN_DEADLINE_S=${QWEN_RUN_SECONDS - 180} jobq run --remote -u "$QWEN_USER" -n qwen -m 7500 --hard 9500 --max-wait 600 --timeout ${QWEN_RUN_SECONDS} ` +
  `-- python3 -I /work/llm/qwen.py "$0.prompt" > "$0.out" 2> "$0.err" < /dev/null; echo $? > "$0.rc.tmp"; mv "$0.rc.tmp" "$0.rc"; rm -f "$0.prompt"' ` +
  '"$r" > /dev/null 2>&1 < /dev/null & echo started';

export const QWEN_POLL =
  `${RUN_FILES}; if [ -f "$r.rc" ]; then echo "@@RC $(cat "$r.rc")"; cat "$r.out"; echo "@@ERR"; tail -c 3000 "$r.err"; ` +
  'else echo "@@RUNNING"; cat "$r.progress" 2>/dev/null; echo; echo "@@READ $(tail -c 2000 /work/llm/last.log 2>/dev/null | grep -o "progress = [0-9.]*" | tail -1)"; ' +
  'echo "@@ERR"; tail -c 600 "$r.err"; fi';

export const QWEN_STOP =
  `${RUN_FILES}; id=$(grep -o -m1 "jobq [0-9a-f]*" "$r.err" 2>/dev/null | cut -d" " -f2); ` +
  'if [ -n "$id" ]; then jobq cancel "$id"; else echo "not started yet"; fi';

export type QwenRunner = typeof runInSandbox;

/** What the agent sees of the assistant it may change. */
export function qwenContext(chatId: number, asker: string): string {
  const group = getGroup(chatId);
  return JSON.stringify({
    asker,
    settings: {
      effort: group?.effort ?? 'default',
      model: group?.model ?? 'auto',
      silent_hours: group?.silentHours ?? 'off',
      quiet_reactions: group?.quietReactions === false ? 'off' : 'on',
    },
    hooks: listHooks(chatId).map((h) => ({ name: h.name, on: h.enabled, does: h.description.slice(0, 120) })),
    houseRules: group?.houseRules ?? '',
  });
}

export interface QwenResult {
  answer: string;
  actions: unknown[];
}

/** Reads the agent's "QWEN_RESULT {...}" line; anything else it printed is the answer. */
export function parseQwenOutput(stdout: string): QwenResult {
  const line = stdout.split('\n').reverse().find((l) => l.startsWith('QWEN_RESULT '));
  if (line) {
    try {
      const parsed = JSON.parse(line.slice('QWEN_RESULT '.length)) as { answer?: unknown; actions?: unknown };
      return { answer: typeof parsed.answer === 'string' ? parsed.answer : '', actions: Array.isArray(parsed.actions) ? parsed.actions : [] };
    } catch {
      // fall through: shown as text
    }
  }
  return { answer: stdout.trim(), actions: [] };
}

/** A run's id: also its file names, so hex only. */
export function newQwenRun(): string {
  return Array.from({ length: 12 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
}

/** What a run in progress is doing, in words, from what the poll command printed. */
export function describeProgress(polled: string): string {
  const progress = /@@RUNNING\n(.*)\n/.exec(polled)?.[1] ?? '';
  let stage: { stage?: string; step?: number; max?: number; tool?: string; detail?: string } = {};
  try {
    stage = JSON.parse(progress) as typeof stage;
  } catch {
    // not written yet
  }
  const read = /@@READ progress = ([0-9.]+)/.exec(polled)?.[1];
  const err = polled.split('@@ERR\n')[1] ?? '';
  if (/waiting/i.test(err) && !/running in/.test(err)) return 'waiting for other jobs on the jobs machine to finish';
  switch (stage.stage) {
    case 'loading':
      return 'loading the model (about 30 s)';
    case 'thinking': {
      const pct = read ? Math.round(Number(read) * 100) : undefined;
      const what = stage.step && stage.step > 1 ? `working on step ${stage.step}` : 'reading your message';
      return `${what}${pct !== undefined && pct < 100 ? ` (${pct}% read)` : pct === 100 ? ', now writing' : ''}`;
    }
    case 'tool':
      return `step ${stage.step ?? '?'}: ${stage.tool ?? 'a tool'}${stage.detail ? ` (${stage.detail.slice(0, 80)})` : ''}`;
    default:
      return 'starting';
  }
}

/** Why a run ended without an answer, from jobq's lines. */
export function failureReason(rc: number | null, err: string, timedOut: boolean): string {
  if (timedOut) return `it ran longer than ${Math.round(QWEN_TIMEOUT_SECONDS / 60)} minutes`;
  if (/gave up after waiting/.test(err)) return 'the jobs machine stayed busy with other jobs for 10 minutes';
  const killed = /killed: (.*)/.exec(err)?.[1];
  if (killed) return `jobq stopped it: ${killed.slice(0, 200)}`;
  if (/cancel/i.test(err) || rc === 143 || rc === 137) return 'it was stopped';
  const last = err
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^\[jobq [0-9a-f]+\] (running|started|queued|waiting)/.test(l))
    .pop();
  return last?.slice(0, 300) || `exit ${rc ?? '?'}`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs one /qwen request in the jobs machine: starts it in the background, then looks every
 * QWEN_POLL_MS, telling onProgress what it is doing, until it ends or QWEN_TIMEOUT_SECONDS pass.
 */
export async function askQwen(
  chatId: number,
  uid: number,
  request: QwenRequest,
  asker: string,
  opts: { run?: QwenRunner; runId?: string; onProgress?: (text: string) => void; pollMs?: number; now?: () => number } = {},
): Promise<QwenResult> {
  const run = opts.run ?? runInSandbox;
  const now = opts.now ?? Date.now;
  const runId = opts.runId ?? newQwenRun();
  const schedule = { priority: 'background' as const, flow: 'qwen' };
  const env: Record<string, string> = { QWEN_RUN: runId, QWEN_PROMPT: request.prompt, QWEN_USER: qwenUser(asker), QWEN_CONTEXT: qwenContext(chatId, asker) };
  if (request.think) env.QWEN_THINK = '1';
  const started = await run(chatId, uid, QWEN_START, 30, env, schedule);
  if (started.code !== 0 || !started.stdout.includes('started')) {
    return { answer: `Local Qwen could not start: ${failureReason(started.code, started.stderr, started.timedOut)}.`, actions: [] };
  }
  const deadline = now() + QWEN_TIMEOUT_SECONDS * 1000;
  let lastProgress = '';
  let misses = 0;
  while (now() < deadline) {
    await sleep(opts.pollMs ?? QWEN_POLL_MS);
    let polled: string;
    try {
      const r = await run(chatId, uid, QWEN_POLL, 30, { QWEN_RUN: runId }, schedule);
      polled = r.stdout;
      misses = 0;
    } catch {
      // the runner was busy or restarting: try again, but not forever
      if (++misses >= 30) break;
      continue;
    }
    const done = /^@@RC (\d+)\n/.exec(polled);
    if (done) {
      const rc = Number(done[1]);
      const [out, err = ''] = polled.slice(done[0].length).split('@@ERR\n');
      const parsed = parseQwenOutput(out);
      if (rc === 0 && parsed.answer) return parsed;
      const why = failureReason(rc, err, false);
      return {
        answer: parsed.answer ? `${parsed.answer}\n\n(Local Qwen stopped early: ${why}.)` : `Local Qwen gave no answer: ${why}.`,
        actions: parsed.actions,
      };
    }
    const progress = describeProgress(polled);
    if (progress !== lastProgress) {
      lastProgress = progress;
      opts.onProgress?.(progress);
    }
  }
  await run(chatId, uid, QWEN_STOP, 30, { QWEN_RUN: runId }, schedule).catch(() => undefined);
  return { answer: `Local Qwen gave no answer: ${failureReason(null, '', true)}.`, actions: [] };
}

/** Stops a run in progress (jobq cancels it, waiting or running). */
export async function stopQwen(chatId: number, uid: number, runId: string, run: QwenRunner = runInSandbox): Promise<string> {
  const r = await run(chatId, uid, QWEN_STOP, 30, { QWEN_RUN: runId }, { priority: 'interactive', flow: 'qwen-stop' });
  return (r.stdout + r.stderr).trim();
}

/** How to put back what one /qwen run changed. */
export interface QwenUndo {
  notes?: string[];
  houseRules?: string | null;
  effort?: EffortLevel | null;
  model?: string | null;
  silentHours?: string | null;
  quietReactions?: boolean | null;
  hooks?: Array<{ name: string; enabled: boolean }>;
  /** Record files changed: where each was copied before the change (undefined: it did not exist). */
  files?: Array<{ rel: string; backup?: string }>;
}

/** Record files /qwen may edit: the transcript, digests and notes (never hooks, MCP, schedules or other state). */
const RECORD_FILE = /^(transcript\/[\w.-]+\.txt|digests\/[\w.\/-]+|notes\.md)$/;
const RECORD_FILE_MAX = 5_000_000;

function recordPath(chatId: number, rel: unknown): { rel: string; abs: string } {
  const clean = String(rel ?? '').trim().replace(/^\/?record\//, '').replace(/^\/+/, '');
  if (!RECORD_FILE.test(clean) || clean.split('/').includes('..')) throw new Error(`"${clean}" is not a transcript, digest or notes.md file`);
  const base = groupDir(chatId);
  const abs = path.resolve(base, clean);
  if (!abs.startsWith(path.resolve(base) + path.sep)) throw new Error('outside the record');
  return { rel: clean, abs };
}

/** Copies a record file aside once per run, so undo can put it back. */
function keepFile(undo: QwenUndo, rel: string, abs: string, runId: string): void {
  if (undo.files?.some((f) => f.rel === rel)) return;
  let backup: string | undefined;
  if (fs.existsSync(abs)) {
    backup = path.join(config.DATA_DIR, 'qwen-undo', runId, rel);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.copyFileSync(abs, backup);
  }
  (undo.files ??= []).push({ rel, backup });
}

function writeRecord(abs: string, text: string): void {
  if (Buffer.byteLength(text) > RECORD_FILE_MAX) throw new Error('the file would pass 5 MB');
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(`${abs}.qwen-tmp`, text, 'utf8');
  fs.renameSync(`${abs}.qwen-tmp`, abs);
}

const oneLine = (value: unknown, max: number): string => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Applies the changes the agent proposed, from the fixed list only, each checked as the matching
 * command would check it. Returns a line per change (or why it was refused) and how to undo them.
 */
export function applyQwenActions(chatId: number, actions: unknown[], by: string): { lines: string[]; undo: QwenUndo } {
  const lines: string[] = [];
  const undo: QwenUndo = {};
  const runId = `${Date.now()}-${Math.abs(chatId)}`;
  const group = () => getGroup(chatId);
  const keepNotes = () => {
    if (!undo.notes) undo.notes = listNotes(chatId).map((n) => n.line);
  };
  for (const raw of actions.slice(0, 20)) {
    const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    try {
      switch (a.do) {
        case 'note_add': {
          const text = oneLine(a.text, NOTE_MAX);
          if (!text) throw new Error('empty note');
          keepNotes();
          appendNote(chatId, text, by);
          lines.push(`📝 Memory note #${listNotes(chatId).length} added: ${text}`);
          break;
        }
        case 'note_edit': {
          const text = oneLine(a.text, NOTE_MAX);
          const number = Number(a.number);
          if (!text || !Number.isInteger(number)) throw new Error('needs a note number and text');
          keepNotes();
          if (!editNote(chatId, number, text, by)) throw new Error(`there is no note #${number}`);
          lines.push(`📝 Memory note #${number} changed to: ${text}`);
          break;
        }
        case 'note_remove': {
          const numbers = (Array.isArray(a.numbers) ? a.numbers : [a.numbers]).map(Number).filter(Number.isInteger);
          if (!numbers.length) throw new Error('needs note numbers');
          keepNotes();
          const removed = removeNotes(chatId, numbers);
          lines.push(removed.length ? `🗑 Memory notes removed: ${removed.map((n) => `#${n.number} ${n.text.slice(0, 80)}`).join('; ')}` : `No notes ${numbers.map((n) => `#${n}`).join(', ')} to remove.`);
          break;
        }
        case 'house_rules_set': {
          const text = String(a.text ?? '').trim();
          if (text.length > HOUSE_RULES_MAX) throw new Error(`house rules can be at most ${HOUSE_RULES_MAX} characters`);
          if (!('houseRules' in undo)) undo.houseRules = group()?.houseRules ?? null;
          updateGroupSettings(chatId, { houseRules: text || null });
          lines.push(text ? `📜 House rules are now:\n${text}` : '📜 House rules cleared.');
          break;
        }
        case 'setting_set': {
          const name = String(a.name ?? '');
          const value = oneLine(a.value, 80);
          const lower = value.toLowerCase();
          if (name === 'effort') {
            if (lower !== 'default' && !(EFFORT_LEVELS as readonly string[]).includes(lower)) throw new Error(`"${value}" is not an effort level`);
            if (!('effort' in undo)) undo.effort = group()?.effort ?? null;
            setGroupEffort(chatId, lower === 'default' ? undefined : (lower as EffortLevel));
          } else if (name === 'model') {
            const model = ['auto', 'default'].includes(lower) ? undefined : resolveModel(value);
            if (!['auto', 'default'].includes(lower) && !model) throw new Error(`"${value}" is not a Claude model`);
            if (!('model' in undo)) undo.model = group()?.model ?? null;
            setGroupModel(chatId, model);
          } else if (name === 'silent_hours') {
            const off = ['off', 'none', ''].includes(lower);
            if (!off && !parseSilentHours(value)) throw new Error(`"${value}" is not a time window like 03:30-06:00`);
            if (!('silentHours' in undo)) undo.silentHours = group()?.silentHours ?? null;
            updateGroupSettings(chatId, { silentHours: off ? null : value });
          } else if (name === 'quiet_reactions') {
            if (!['on', 'off'].includes(lower)) throw new Error('quiet_reactions is on or off');
            if (!('quietReactions' in undo)) undo.quietReactions = group()?.quietReactions ?? null;
            updateGroupSettings(chatId, { quietReactions: lower === 'on' });
          } else {
            throw new Error(`"${name}" is not a setting /qwen may change`);
          }
          lines.push(`⚙️ Setting ${name} set to ${value}.`);
          break;
        }
        case 'hook_switch': {
          const name = oneLine(a.name, 40).toLowerCase();
          const on = a.on === true || a.on === 'true';
          const hook = listHooks(chatId).find((h) => h.name === name);
          if (!hook) throw new Error(`there is no hook "${name}"`);
          (undo.hooks ??= []).push({ name, enabled: hook.enabled });
          setHookEnabled(chatId, name, on);
          lines.push(`🪝 Hook ${name} switched ${on ? 'on' : 'off'}.`);
          break;
        }
        case 'record_edit': {
          const { rel, abs } = recordPath(chatId, a.path);
          const find = String(a.find ?? '');
          const replace = String(a.replace ?? '');
          if (!find) throw new Error('needs the exact text to find');
          const text = fs.readFileSync(abs, 'utf8');
          const count = text.split(find).length - 1;
          if (count !== 1) throw new Error(`the text to find occurs ${count} times in ${rel} (it must occur exactly once)`);
          if (rel === 'notes.md') keepNotes();
          keepFile(undo, rel, abs, runId);
          writeRecord(abs, text.replace(find, () => replace));
          lines.push(`✏️ ${rel}: replaced "${oneLine(find, 80)}" with "${oneLine(replace, 80)}"`);
          break;
        }
        case 'record_append': {
          const { rel, abs } = recordPath(chatId, a.path);
          const add = String(a.text ?? '');
          if (!add.trim()) throw new Error('nothing to add');
          if (rel === 'notes.md') keepNotes();
          keepFile(undo, rel, abs, runId);
          const old = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
          writeRecord(abs, old + (old && !old.endsWith('\n') ? '\n' : '') + add + (add.endsWith('\n') ? '' : '\n'));
          lines.push(`➕ ${rel}: added ${add.split('\n').filter(Boolean).length} line(s): "${oneLine(add, 100)}"`);
          break;
        }
        case 'record_write': {
          const { rel, abs } = recordPath(chatId, a.path);
          const text = String(a.content ?? '');
          if (rel === 'notes.md') keepNotes();
          keepFile(undo, rel, abs, runId);
          writeRecord(abs, text);
          lines.push(`📄 ${rel}: rewritten (${text.split('\n').filter(Boolean).length} line(s)).`);
          break;
        }
        default:
          throw new Error(`"${String(a.do)}" is not a change /qwen may make`);
      }
    } catch (error) {
      lines.push(`⛔ Not done (${String(a.do)}): ${(error as Error).message}`);
    }
  }
  if (actions.length > 20) lines.push(`⛔ ${actions.length - 20} more change(s) ignored (at most 20 per run).`);
  return { lines, undo };
}

/** Puts back what one run changed. The notes go back to how they were before that run. */
export function undoQwen(chatId: number, undo: QwenUndo): string[] {
  const done: string[] = [];
  for (const f of undo.files ?? []) {
    const abs = path.join(groupDir(chatId), f.rel);
    if (f.rel === 'notes.md') continue; // the notes go back below, from their own copy
    if (f.backup) fs.copyFileSync(f.backup, abs);
    else fs.rmSync(abs, { force: true });
    done.push(f.rel);
  }
  if (undo.notes) {
    restoreNoteLines(chatId, undo.notes);
    done.push('memory notes');
  }
  const settings: Parameters<typeof updateGroupSettings>[1] = {};
  if ('houseRules' in undo) settings.houseRules = undo.houseRules ?? null;
  if ('silentHours' in undo) settings.silentHours = undo.silentHours ?? null;
  if ('quietReactions' in undo) settings.quietReactions = undo.quietReactions ?? null;
  if (Object.keys(settings).length) {
    updateGroupSettings(chatId, settings);
    done.push(...Object.keys(settings).map((k) => (k === 'houseRules' ? 'house rules' : k)));
  }
  if ('effort' in undo) {
    setGroupEffort(chatId, undo.effort ?? undefined);
    done.push('effort');
  }
  if ('model' in undo) {
    setGroupModel(chatId, undo.model ?? undefined);
    done.push('model');
  }
  for (const h of [...(undo.hooks ?? [])].reverse()) setHookEnabled(chatId, h.name, h.enabled);
  if (undo.hooks?.length) done.push('hooks');
  return done;
}
