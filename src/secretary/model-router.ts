/**
 * Model router: which Claude model a run starts on, to spend less plan quota.
 *
 * Ordinary answers start on a small, fast model (Haiku by default). That run gets an `escalate`
 * tool which restarts the same question on the group's default model (Opus) when it needs code,
 * multi-step research, careful judgement or keeps failing. Some requests skip the small model
 * altogether: background jobs, anything about code/PRs/deploys, bookings and payments, messages and
 * phone calls to people outside the group, group settings, requests to automate something (repeat,
 * react on its own, add a feature), complaints about the bot's own output or eval labels, and a short
 * go-ahead ("yes do that", "juga") right after a run that ended on the default model. Fable is only used when someone names it.
 *
 * Nothing here applies when a model was chosen on purpose: a job or task that carries its own
 * model, a group whose owner or manager set /model to a specific model, or a scheduled task
 * (which keeps the group's model). SECRETARY_MODEL_ROUTER=false switches it off everywhere.
 */

import { config } from '../config.js';
import { MODEL_CHOICES, resolveModel, type GroupState } from './state.js';

/**
 * fixed: a model chosen on purpose (or the router is off); fast: the small model, which may
 * escalate; strong: the default model straight away; escalated: the default model after the small
 * one handed the question over.
 */
export type RouteKind = 'fixed' | 'fast' | 'strong' | 'escalated';

export interface ModelRoute {
  /** Model id, or '' to leave it to the Claude Code default. */
  model: string;
  kind: RouteKind;
  /** A short fixed label for the usage log (never message text). */
  reason: string;
}

export interface RouteInput {
  group: Pick<GroupState, 'model'>;
  /** A model this run carries itself (a background job or scheduled task with its own). */
  model?: string;
  background?: boolean;
  scheduled?: boolean;
  question: string;
  repliedTo?: string;
  /**
   * What this message follows: the model the run it follows ended on (the run that posted the bot
   * message it replies to, or the asker's own last run in this topic in the last 15 minutes), its
   * raw text without added context, and whether it replies to and mentions the bot.
   */
  followUp?: { model?: string; text: string; repliesToBot: boolean; mentionsBot: boolean };
}

/** The group's default model: what answers ran on before the router, and what escalation goes to. */
export function defaultModel(): string {
  return config.SECRETARY_MODEL || config.CLAUDE_MODEL;
}

/** The small model ordinary answers start on. */
export function fastModel(): string {
  return resolveModel(config.SECRETARY_ROUTER_FAST_MODEL) ?? MODEL_CHOICES.haiku;
}

/** True when the router decides the model for groups that have not set one. */
export function routerEnabled(): boolean {
  return config.SECRETARY_MODEL_ROUTER;
}

/** How /settings and <settings> describe the model of a group. */
export function describeModelSetting(group: Pick<GroupState, 'model'>): string {
  if (group.model) return group.model;
  if (!routerEnabled()) return `default (${defaultModel()})`;
  return `auto (answers start on ${fastModel()} and move to ${defaultModel()} when needed; background jobs, code, bookings and outside contact go straight to ${defaultModel()}; scheduled tasks use ${defaultModel()})`;
}

const FABLE_ASK = /\b(?:use|using|with|on|via|pakai|pake|pakek|gunakan|ganti(?:\s+ke)?|switch(?:\s+to)?|run(?:\s+it)?\s+(?:on|with))\s+fable\b|\bfable\s+(?:model|mode|aja|dong|please|pls)\b|\/model\s+fable\b/i;

/** True when the text explicitly asks for the Fable model. */
export function asksForFable(text: string): boolean {
  return FABLE_ASK.test(text);
}

/** Request kinds the small model should never start on, with the label logged for each. */
const STRONG_RULES: [label: string, pattern: RegExp][] = [
  [
    'code',
    /\b(?:pr|prs|pull request|merge|merged|deploy|deployed|redeploy|commit|branch|github|gh|repo|repository|code|coding|kode|codingan|bug|debug|refactor|implement|implementasi|typescript|javascript|python|script|scripts|skrip|hook|hooks|mcp|sandbox|npm|pip|apt|install|dockerfile|api|endpoint|scraper|scrape|cron|regex|sql)\b/i,
  ],
  [
    'booking',
    /\b(?:book|booking|booked|reserve|reserved|reservation|reservasi|cancel|cancell?ed|cancellation|batal|batalin|deposit|refund|payment|pay|bayar|transfer|checkout|order(?:in)?|pesan(?:in)?|beli(?:in)?)\b/i,
  ],
  [
    'outbound',
    /\b(?:whatsapp|wa|email|e-mail|gmail|mail|dm|instagram|ig|sms|covesms|agentmail|outbound|salai|chat (?:them|him|her)|message (?:them|him|her)|kirim(?:in)? (?:ke|pesan|email|wa|dm)|send (?:it|this|that|a message|an email|a dm) to)\b/i,
  ],
  [
    'settings',
    /\b(?:house rules?|settings?|\/model|\/effort|manager|managers|owner|secret|secrets|token|api key|password|permission|ban|mute|kick)\b/i,
  ],
  ['research', /\b(?:research|riset|analy[sz]e|analysis|analisis|analisa|compare|comparison|bandingin|bandingkan|investigate|step by step|in depth|deep dive|thorough)\b/i],
  // From run traces (2 Dec): every request to set up something that repeats or reacts on its own
  // ("ping them every hour until…", "whenever it's a Mahiru sticker…") or to add a bot feature was
  // handed over by Haiku after a wasted first attempt; these need a hook, schedule or code.
  [
    'automation',
    /\b(?:every|each|tiap|setiap)\s+(?:\d+\s*)?(?:min|mins|minute|minutes|menit|mnt|hour|hours|hr|hrs|jam|day|days|hari|morning|pagi|evening|sore|night|malam|week|weeks|minggu)\b|\b(?:whenever|tiap kali|setiap kali|automatic|automatically|auto|otomatis|otomatisin)\b|\buntil (?:he|she|they|each|both|everyone|someone)\b|\bsampai (?:dia|mereka|semua)\b|\b(?:add|tambahin|tambah|bikin|bikinin|buat|build|make)\s+(?:\w+\s+){0,3}(?:feature|features|fitur)\b/i,
  ],
  // Phone calls cost money or use the bot's outside accounts, like any other outbound contact.
  ['outbound', /\b(?:telf?on|telpon|telepon|nelpon|nelfon|ditelfon|ditelpon|ditelepon|call (?:me|him|her|them|us|@\w+|\+?\d)|phone call|voice call|calls?\s+(?:dmark|steven|william|sean|parvez|eben))\b/i],
  // Complaints about the bot's own output and eval labels need careful judgement (what went wrong,
  // which rule, which failure mode). On Haiku these produced the "jawaban di Sekre" pointers in
  // #General and a wrongly edited message (msgs 33917, 33920, 34006, 34093).
  [
    'feedback',
    /(?:^|\s)\/eval\b|\b(?:jelek|jlek|ngaco|ngawur|kecewa|disappointed|minim literasi|eval (?:dataset|set|label|labels)|(?:knp|kenapa|kok) (?:lu|km|kamu|bot)\s+(?:\w+\s+){0,2}?(?:jadi|jdi|masi|masih|kirim|ngirim|ubah|ngubah|post|posting|ngetik|bales|balas|hapus|ngapus|delete|edit|ngedit|salah)|why did you|why do you keep|you keep|stop (?:doing|sending|posting|replying)|jangan (?:kirim|ngirim|post|posting|ngetik|bales|balas)|masi(?:h)? (?:dikirim|ngetik|ngirim|kirim))\b/i,
  ],
];

/** Questions this long are rarely quick ones. */
const LONG_QUESTION = 1500;

/** Why a request should go straight to the default model, as a log label; undefined if it need not. */
export function strongReason(question: string, repliedTo?: string): string | undefined {
  if (question.length > LONG_QUESTION) return 'long';
  // What they reply to says what "this" is ("fix this", "cancel that"), so it counts as well.
  const text = repliedTo ? `${question}\n${repliedTo.slice(0, 1500)}` : question;
  for (const [label, pattern] of STRONG_RULES) if (pattern.test(text)) return label;
  return undefined;
}

// A short go-ahead or "same again" right after a run that did real work belongs to that work:
// "yes do that", "juga", "lanjut", "ok install" (run traces, 2 Dec: 9 of 17 held-out misses).
const MENTION_OR_LINK = /@\w+|https?:\/\/\S+|\(quoting "[^"]*"\)/g;
const CONTINUATION =
  /^(?:(?:ok(?:e|ay)?|oke+|sip|yes|ya+|iya+|yup|yep|y|sure|gas+|go(?: ahead)?|proceed|continue|lanjut(?:kan|in)?|terus(?:in|kan)?|do (?:it|that|this)|(?:yes|ok|ya)[, ]+(?:do|lanjut|gas|go)\w*(?: (?:it|that|this|all))?|please do|pls do|approved?|setuju|boleh|juga|(?:ini|itu|yg ini|yang ini) juga|same(?: for \w+)?|sama(?:in)?|again|lagi|ulang(?:i|in)?|retry|coba lagi|one more|satu lagi|both|semua(?:nya)?|all of (?:them|it)|all)\b[\s\S]{0,25})?$/i;

/**
 * True for a short go-ahead or "this one too": at most 40 characters once mentions and links are
 * gone, starting with a yes/continue/too word. A message of only mentions counts only when it
 * mentions the bot and replies to one of its messages (a bare mention under someone else's
 * message is usually a new question about that message).
 */
export function isContinuation(followUp: { text: string; repliesToBot: boolean; mentionsBot: boolean }): boolean {
  const text = followUp.text.replace(MENTION_OR_LINK, ' ').trim().replace(/^[\s.,!?:;-]+|[\s.,!?:;-]+$/g, '');
  if (!text) return followUp.repliesToBot && followUp.mentionsBot;
  return text.length <= 40 && CONTINUATION.test(text);
}

/** The model a run starts on. */
export function routeModel(input: RouteInput): ModelRoute {
  if (input.model) return { model: input.model, kind: 'fixed', reason: 'run model' };
  if (input.group.model) return { model: input.group.model, kind: 'fixed', reason: 'group model' };
  const model = defaultModel();
  if (input.scheduled) return { model, kind: 'fixed', reason: 'scheduled' };
  if (!routerEnabled()) return { model, kind: 'fixed', reason: 'router off' };
  if (asksForFable(input.question)) return { model: MODEL_CHOICES.fable, kind: 'fixed', reason: 'fable asked' };
  if (input.background) return { model, kind: 'strong', reason: 'background' };
  const reason = strongReason(input.question, input.repliedTo);
  if (reason) return { model, kind: 'strong', reason };
  const fast = fastModel();
  // A go-ahead for work the default model was doing stays on it.
  if (input.followUp?.model && input.followUp.model !== fast && isContinuation(input.followUp)) {
    return { model, kind: 'strong', reason: 'follow-up' };
  }
  // Nothing to save when the small model is the default anyway.
  if (fast === model) return { model, kind: 'fixed', reason: 'fast is default' };
  return { model: fast, kind: 'fast', reason: 'default' };
}

/** The model an escalation goes to: Fable only when the question named it, otherwise the default. */
export function escalationModel(wanted: string | undefined, question: string): { model: string } | { refused: string } {
  const name = (wanted ?? '').trim().toLowerCase();
  if (!name || name === 'opus' || name === 'default') return { model: defaultModel() };
  if (name === 'fable') {
    if (asksForFable(question)) return { model: MODEL_CHOICES.fable };
    return { refused: 'Fable is only used when someone explicitly asks for it. Escalate without a model to get the default model.' };
  }
  return { refused: `"${wanted}" is not a model you can escalate to. Leave the model out (default model) or use "fable" only when the question asks for it.` };
}

/** Added to the system prompt of runs on the small model. */
export const FAST_MODEL_NOTE = `## Your model

To save the group's Claude quota you are running on a small, fast model. The escalate tool restarts this same question on the group's larger model, which then does all of it from the start. Call escalate FIRST, before any other tool and before writing anything, when the request needs any of these:
- writing or changing code, hooks, scripts, schedules that run scripts, pull requests or deploys;
- research across several sources or many steps, or a careful analysis or comparison;
- a booking, payment or cancellation, or any message, email or DM to someone outside the group;
- changing the group's settings, house rules or someone else's notes, or anything only the owner or a manager may do;
- careful judgement, where a wrong answer would cost someone money, time or trust;
- a house rule or member preference you are not sure how to apply here.
Also call it partway through if a tool has failed twice, if you are going in circles, or if you are not confident your answer is right. Give a few words of reason. After calling it, stop: no more tools and no answer; the larger model answers instead. Never mention the escalation or your model to the group.
Handle the simple things yourself: a fact from the record or the notes, a quick lookup (weather, bus or train times, a place), a reminder, a short chat reply, a question about general knowledge.`;

/** Tools that only read, so a failed or handed-over run that used only these did nothing twice-able. */
const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'Skill', 'WebSearch', 'group_activity', 'escalate', 'view_image']);

/** The tools in `used` that may have changed something (names, in order, without repeats). */
export function changingTools(used: string[]): string[] {
  return [...new Set(used.filter((name) => !READ_ONLY_TOOLS.has(name) && !name.startsWith('mcp__lightpanda__') && !name.startsWith('mcp__gmaps__') && !name.startsWith('mcp__sggov__') && !name.startsWith('mcp__ntubus__')))];
}

/** What the larger model is told when it takes a question over from the small one. */
export function handoverNote(reason: string, used: string[]): string {
  const changed = changingTools(used);
  return (
    `A smaller model started on this question and handed it to you (its reason: ${reason.replace(/\s+/g, ' ').trim().slice(0, 300) || 'none given'}). ` +
    'Nothing it wrote was posted as an answer. ' +
    (changed.length
      ? `It had already called these tools, which may have changed something: ${changed.join(', ')}. Check with group_activity and the recent messages before doing any of that again, so nothing is done twice.`
      : 'It had only looked things up, so start from the beginning.')
  );
}
