/**
 * Deploying the bot from the chat.
 *
 * The owner sends /deploy: the bot looks up what would go live (commits and
 * changed files, from GitHub) and asks for confirmation. /deploy confirm <sha>
 * writes DATA_DIR/deploy/request.json. A systemd unit on the host
 * (deploy/binjaibot-deploy.path) notices the file and runs deploy/deploy.sh,
 * which first waits until nothing is running (answers, scheduled tasks, background
 * jobs, and programs in the group machines when those get rebuilt; the bot reports
 * what it is doing in activity.json), then checks out exactly that commit, rebuilds and restarts the containers,
 * rolls back if the bot does not come up, and writes result.json. The bot posts
 * the result in the chat that asked, after its restart if there was one.
 *
 * The bot itself never builds or runs anything on the host: it can only ask
 * for one specific commit, and only after the owner confirmed it in the chat.
 */

import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

export interface DeployRequest {
  sha: string;
  ref: string;
  requestedBy: string;
  chatId: number;
  threadId?: number;
  at: string;
  /** Deploy right away instead of waiting for running work to finish. */
  now?: boolean;
}

/** What the bot is busy with, for the host's deploy script to wait on. */
export interface Activity {
  answers: number;
  jobs: number;
  privateChats: number;
}

/** Written by the deploy script while it waits for running work to finish. */
export interface DeployWaiting {
  sha: string;
  waitingFor: string;
  maxWaitMinutes?: number;
  chatId: number;
  threadId?: number;
}

export interface DeployResult {
  ok: boolean;
  sha: string;
  previous?: string;
  message: string;
  chatId: number;
  threadId?: number;
  finishedAt: string;
}

export interface DeployPlan {
  sha: string;
  ref: string;
  current?: string;
  commits: Array<{ sha: string; title: string; author: string }>;
  files: string[];
  sensitive: string[];
  behind: boolean;
}

/** Files whose change alters the containers, the sandbox or the deploy itself, not just the bot's code. */
const SENSITIVE = /^(Dockerfile|docker-compose\.yml|package(-lock)?\.json|sandbox\/|deploy\/|\.env\.example|src\/secretary\/(payments|lnbot|sats4ai|bolt11|deploy-review|qwen|qwen-vm|personal|aircon|aircon-chat)\.ts)/;
const PLAN_TTL_MS = 15 * 60_000;

const pendingPlans = new Map<number, DeployPlan & { expires: number }>();

function deployDir(): string {
  return path.join(config.DATA_DIR, 'deploy');
}

export function deployEnabled(): boolean {
  return config.DEPLOY_FROM_CHAT && /github\.com\/[^/]+\/[^/]+/.test(config.BOT_REPO_URL);
}

/** The commit running now, as recorded by the host's deploy script. */
export function currentVersion(): { sha: string; deployedAt?: string } | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(deployDir(), 'current.json'), 'utf8')) as { sha?: string; deployedAt?: string };
    return raw.sha ? { sha: raw.sha, deployedAt: raw.deployedAt } : undefined;
  } catch {
    return undefined;
  }
}

function repoPath(): string {
  const match = config.BOT_REPO_URL.match(/github\.com\/([^/]+)\/([^/.]+)/);
  if (!match) throw new Error('BOT_REPO_URL is not a GitHub repository.');
  return `${match[1]}/${match[2]}`;
}

async function github<T>(endpoint: string): Promise<T> {
  const response = await fetch(`https://api.github.com/repos/${repoPath()}/${endpoint}`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'binjaibot-deploy' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${endpoint.split('?')[0]}`);
  return (await response.json()) as T;
}

/** What deploying `ref` (a branch, tag or commit; default main) would change. */
export async function planDeploy(chatId: number, ref: string): Promise<DeployPlan> {
  if (!/^[\w./-]{1,100}$/.test(ref)) throw new Error('That is not a branch name or commit.');
  const commit = await github<{ sha: string }>(`commits/${encodeURIComponent(ref)}`);
  const current = currentVersion()?.sha;
  let commits: DeployPlan['commits'] = [];
  let files: string[] = [];
  let behind = false;
  if (current && current !== commit.sha) {
    const compare = await github<{
      status: string;
      commits: Array<{ sha: string; commit: { message: string; author?: { name?: string } } }>;
      files?: Array<{ filename: string }>;
    }>(`compare/${current}...${commit.sha}`);
    behind = compare.status === 'behind' || compare.status === 'diverged';
    commits = compare.commits.map((c) => ({
      sha: c.sha.slice(0, 7),
      title: c.commit.message.split('\n')[0].slice(0, 100),
      author: c.commit.author?.name ?? '?',
    }));
    files = (compare.files ?? []).map((f) => f.filename);
  }
  const plan: DeployPlan = {
    sha: commit.sha,
    ref,
    current,
    commits,
    files,
    sensitive: files.filter((f) => SENSITIVE.test(f)),
    behind,
  };
  pendingPlans.set(chatId, { ...plan, expires: Date.now() + PLAN_TTL_MS });
  return plan;
}

export function describePlan(plan: DeployPlan): string {
  const short = plan.sha.slice(0, 7);
  if (plan.current === plan.sha) return `${plan.ref} (${short}) is already running. Nothing to deploy.`;
  const lines = [`Deploy ${plan.ref} at ${short}${plan.current ? `, replacing ${plan.current.slice(0, 7)}` : ''}?`];
  if (plan.commits.length) {
    lines.push('', `${plan.commits.length} commit(s):`);
    for (const c of plan.commits.slice(-15)) lines.push(`• ${c.sha} ${c.title} (${c.author})`);
    if (plan.commits.length > 15) lines.push(`• … and ${plan.commits.length - 15} earlier`);
  } else if (!plan.current) {
    lines.push('', "I don't know which version is running now, so I can't list the changes.");
  }
  if (plan.behind) lines.push('', '⚠️ This goes back to an older version than the one running.');
  if (plan.files.length) lines.push('', `${plan.files.length} file(s) changed.`);
  if (plan.sensitive.length) {
    lines.push(
      '',
      `⚠️ Changes to the containers, sandbox or deploy setup (these run with more power on the server, so read them first): ${plan.sensitive.slice(0, 15).join(', ')}`,
    );
  }
  lines.push('', `To go ahead, the owner sends: /deploy confirm ${short}`, 'It first waits until no answers, scheduled tasks or background jobs are running (add "now" at the end to skip waiting), then the bot restarts for a minute or two.');
  return lines.join('\n');
}

/** Turn a confirmed plan into a request for the host. Returns an error message instead if it does not match. */
export function confirmDeploy(chatId: number, shortSha: string, requestedBy: string, threadId?: number, now = false): string | undefined {
  const plan = pendingPlans.get(chatId);
  if (!plan || plan.expires < Date.now()) return 'There is no deploy waiting for confirmation here. Send /deploy first.';
  if (!shortSha || !plan.sha.startsWith(shortSha.toLowerCase()) || shortSha.length < 7) {
    return `That does not match the deploy I showed (${plan.sha.slice(0, 7)}). Send /deploy again if things changed.`;
  }
  const request: DeployRequest = { sha: plan.sha, ref: plan.ref, requestedBy, chatId, threadId, at: new Date().toISOString(), ...(now ? { now: true } : {}) };
  fs.mkdirSync(deployDir(), { recursive: true });
  atomicWriteFileSync(path.join(deployDir(), 'request.json'), JSON.stringify(request, null, 2));
  pendingPlans.delete(chatId);
  return undefined;
}

/** Reads a file the deploy script left for the bot and removes it, so it is announced once. */
function take<T>(name: string): T | undefined {
  const file = path.join(deployDir(), name);
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as T;
    fs.rmSync(file, { force: true });
    return value;
  } catch {
    return undefined;
  }
}

/**
 * True from the moment a deploy is asked for until the host has finished with it (it may be
 * waiting for the bot to go quiet). New background jobs are held back meanwhile.
 */
export function deployPending(): boolean {
  return ['request.json', 'processing.json'].some((name) => fs.existsSync(path.join(deployDir(), name)));
}

/** A finished deploy the host reported. */
export function takeDeployResult(): DeployResult | undefined {
  return take<DeployResult>('result.json');
}

/** A deploy that is waiting for running work to finish before it starts. */
export function takeDeployWaiting(): DeployWaiting | undefined {
  return take<DeployWaiting>('waiting.json');
}

/** Tells the host's deploy script what is running, so it never restarts the bot in the middle of it. */
export function writeActivity(activity: Activity): void {
  try {
    fs.mkdirSync(deployDir(), { recursive: true });
    atomicWriteFileSync(path.join(deployDir(), 'activity.json'), JSON.stringify({ ...activity, updatedAt: new Date().toISOString() }));
  } catch (error) {
    console.warn('[Deploy] Could not write activity.json:', (error as Error).message);
  }
}

// ── Self-deploy (auto-deploy) ────────────────────────────────────────────
//
// With the owner's standing permission (/autodeploy on), the secretary may ask for a deploy of a
// pull request it merged, without the owner typing /deploy. It goes through the very same host
// deploy script, which checks everything again on its own side (see deploy/deploy.sh: "auto"
// requests), runs the full test suite and a dry boot of the new code before switching, and rolls
// back by itself when the new version does not come up healthy. The secretary can only ask for a
// commit that is already on main; it never runs anything on the host.
//
// The marker below tells the host deploy script that this version writes health.json once it
// has started, so the host can wait for it after a switch. Keep it. BOT_HEALTH_V1

export interface AutoDeploySettings {
  enabled: boolean;
  /** Where every self-deploy is reported (the chat and topic /autodeploy on was sent in). */
  chatId?: number;
  threadId?: number;
  changedBy?: string;
  changedAt?: string;
  /** Set when a failed self-deploy switched it off by itself. */
  pausedReason?: string;
}

export interface AutoDeployHistoryEntry {
  sha: string;
  pr: number;
  at: string;
  ok?: boolean;
}

/** The most self-deploys asked for in any 24 hours. */
export function autoDeployMaxPerDay(): number {
  const raw = Number(process.env.AUTO_DEPLOY_MAX_PER_DAY ?? '');
  return Number.isInteger(raw) && raw > 0 && raw <= 20 ? raw : 3;
}

function readJson<T>(name: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(path.join(deployDir(), name), 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeJson(name: string, value: unknown): void {
  fs.mkdirSync(deployDir(), { recursive: true });
  atomicWriteFileSync(path.join(deployDir(), name), JSON.stringify(value, null, 2));
}

/** Off unless the owner turned it on. The host deploy script reads the same file. */
export function autoDeploySettings(): AutoDeploySettings {
  const raw = readJson<Partial<AutoDeploySettings>>('autodeploy.json', {});
  return { ...raw, enabled: raw.enabled === true };
}

export function setAutoDeploy(enabled: boolean, changedBy: string, chatId: number, threadId?: number): AutoDeploySettings {
  const settings: AutoDeploySettings = { enabled, chatId, threadId, changedBy, changedAt: new Date().toISOString() };
  writeJson('autodeploy.json', settings);
  return settings;
}

/** A failed self-deploy switches auto-deploy off until the owner turns it on again. */
export function pauseAutoDeploy(reason: string): void {
  const settings = autoDeploySettings();
  writeJson('autodeploy.json', { ...settings, enabled: false, pausedReason: reason.slice(0, 300), changedBy: 'failed self-deploy', changedAt: new Date().toISOString() });
}

export function autoDeployHistory(): AutoDeployHistoryEntry[] {
  const list = readJson<AutoDeployHistoryEntry[]>('auto-history.json', []);
  return Array.isArray(list) ? list : [];
}

/** Commits that failed a self-deploy are never tried again by themselves. */
export function badShas(): string[] {
  const list = readJson<string[]>('bad-shas.json', []);
  return Array.isArray(list) ? list.filter((s) => typeof s === 'string') : [];
}

function markBad(sha: string): void {
  const list = badShas();
  if (!list.includes(sha)) writeJson('bad-shas.json', [...list, sha].slice(-200));
}

function deploysInLastDay(now: Date): number {
  return autoDeployHistory().filter((e) => now.getTime() - new Date(e.at).getTime() < 24 * 3600_000).length;
}

type GitHubFetch = <T>(endpoint: string) => Promise<T>;

interface PullInfo {
  number: number;
  title: string;
  merged?: boolean;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  base?: { ref?: string };
}

export interface AutoDeployCheck {
  ok: boolean;
  /** Why it was refused (ok false), in a sentence for the chat. */
  reason?: string;
  sha?: string;
  pr?: number;
  title?: string;
  previous?: string;
  commits?: number;
  checks?: string;
}

const refuse = (reason: string): AutoDeployCheck => ({ ok: false, reason });

/**
 * Everything that must be true before a self-deploy is even asked for. The host checks the
 * main-branch, newer-than-running, sensitive-files, kill switch and rate limit parts again itself,
 * and adds the full test suite and a dry boot.
 */
export async function checkAutoDeploy(pr: number, opts: { now?: Date; gh?: GitHubFetch } = {}): Promise<AutoDeployCheck> {
  const now = opts.now ?? new Date();
  const gh: GitHubFetch = opts.gh ?? github;
  if (!deployEnabled()) return refuse('Deploying from the chat is not set up on this server.');
  const settings = autoDeploySettings();
  if (!settings.enabled) {
    return refuse(
      `Auto-deploy is off${settings.pausedReason ? ` (paused: ${settings.pausedReason})` : ''}. The owner turns it on with /autodeploy on, or deploys by hand with /deploy main.`,
    );
  }
  if (settings.chatId === undefined) return refuse('Auto-deploy has no chat to report to. The owner sends /autodeploy on again in the topic for reports.');
  // A deploy already waiting or running is not a refusal: requestAutoDeploy queues behind it (no one ever waits).
  const max = autoDeployMaxPerDay();
  if (deploysInLastDay(now) >= max) return refuse(`The limit of ${max} self-deploys in 24 hours is reached. The owner can still /deploy by hand.`);
  if (!Number.isInteger(pr) || pr <= 0) return refuse('That is not a pull request number.');

  const pull = await gh<PullInfo>(`pulls/${pr}`);
  if (!pull.merged || !pull.merged_at || !pull.merge_commit_sha) return refuse(`PR #${pr} is not merged. Only merged pull requests can be self-deployed.`);
  if (pull.base?.ref !== 'main') return refuse(`PR #${pr} was merged into ${pull.base?.ref ?? '?'}, not main.`);
  const sha = pull.merge_commit_sha.toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha)) return refuse(`PR #${pr} has no usable merge commit.`);
  if (badShas().includes(sha)) return refuse(`${sha.slice(0, 7)} already failed a self-deploy. Only the owner can deploy it now (/deploy).`);

  // On main: main is the same commit or ahead of it.
  const onMain = await gh<{ status: string }>(`compare/${sha}...main`);
  if (onMain.status !== 'identical' && onMain.status !== 'ahead') return refuse(`${sha.slice(0, 7)} is not on main (${onMain.status}).`);

  const current = currentVersion()?.sha;
  if (!current) return refuse("I don't know which version is running, so I can't check what would change. The owner deploys by hand once (/deploy main).");
  if (current === sha) return refuse(`PR #${pr} (${sha.slice(0, 7)}) is already running.`);
  const compare = await gh<{ status: string; commits?: unknown[]; files?: Array<{ filename: string; status?: string; patch?: string }> }>(`compare/${current}...${sha}`);
  if (compare.status !== 'ahead') {
    return refuse(`${sha.slice(0, 7)} is not newer than the running ${current.slice(0, 7)} (${compare.status}). Self-deploys only go forward; going back is /deploy by the owner.`);
  }
  const files = (compare.files ?? []).map((f) => f.filename);
  const sensitive = files.filter((f) => SENSITIVE.test(f) || f === '.dockerignore');
  if (sensitive.length) {
    return refuse(
      `This would change the containers, sandbox, dependencies or the deploy setup (${sensitive.slice(0, 6).join(', ')}). Those always need the owner to read and /deploy by hand.`,
    );
  }

  // Checks on GitHub (CI): all finished, none failed. Without any, the host's own test run decides.
  const runs = await gh<{ check_runs?: Array<{ name: string; status: string; conclusion: string | null }> }>(`commits/${sha}/check-runs?per_page=100`);
  const list = runs.check_runs ?? [];
  const unfinished = list.filter((r) => r.status !== 'completed');
  if (unfinished.length) return refuse(`CI is still running on ${sha.slice(0, 7)} (${unfinished.map((r) => r.name).join(', ')}). Try again when it is done.`);
  const failedRuns = list.filter((r) => !['success', 'neutral', 'skipped'].includes(r.conclusion ?? ''));
  if (failedRuns.length) return refuse(`CI failed on ${sha.slice(0, 7)}: ${failedRuns.map((r) => `${r.name} (${r.conclusion})`).join(', ')}.`);


  return {
    ok: true,
    sha,
    pr,
    title: pull.title.slice(0, 120),
    previous: current,
    commits: compare.commits?.length ?? 0,
    checks: `${list.length ? `${list.length} CI check(s) passed` : 'no CI checks on GitHub; the host runs the full test suite'}; the server has Claude review each new commit`,
  };
}

/** Checks a merged PR and, if everything holds, asks the host to deploy it. Returns what to tell the person. */
export async function requestAutoDeploy(pr: number, requestedBy: string, opts: { now?: Date; gh?: GitHubFetch } = {}): Promise<AutoDeployCheck & { queued?: 'behind' | 'upgraded' }> {
  const check = await checkAutoDeploy(pr, opts);
  if (!check.ok || !check.sha) return check;
  // Never a deadlock: a run that asks for a deploy must not wait for one, because a deploy waits
  // for running work (including that run). So instead of "try again later":
  // - a request the host has not taken yet is replaced when this commit is newer (one deploy covers both);
  // - behind a deploy in progress, this request is queued: the host's path unit starts it as soon
  //   as the current one ends (deploy.sh takes request.json again).
  let queued: 'behind' | 'upgraded' | undefined;
  const waiting = readJson<{ sha?: string } | undefined>('request.json', undefined);
  if (waiting?.sha) {
    if (waiting.sha === check.sha) return refuse(`PR #${pr} (${check.sha.slice(0, 7)}) is already queued to deploy. Do not wait for it: it starts once running work is done, and its result is posted by itself.`);
    const gh: GitHubFetch = opts.gh ?? github;
    const order = await gh<{ status: string }>(`compare/${waiting.sha}...${check.sha}`).catch(() => ({ status: 'unknown' }));
    if (order.status !== 'ahead') {
      return refuse(`A newer deploy (${waiting.sha.slice(0, 7)}) is already queued and includes or replaces this one. Do not wait for it; its result is posted by itself.`);
    }
    queued = 'upgraded';
  } else if (deployPending()) {
    queued = 'behind';
  }
  const settings = autoDeploySettings();
  const at = (opts.now ?? new Date()).toISOString();
  const request: DeployRequest & { auto: true; pr: number; prTitle: string; previous?: string } = {
    sha: check.sha,
    ref: 'main',
    requestedBy: `${requestedBy} (auto-deploy)`,
    chatId: settings.chatId!,
    threadId: settings.threadId,
    at,
    auto: true,
    pr,
    prTitle: check.title ?? '',
    previous: check.previous,
  };
  writeJson('request.json', request);
  writeJson('auto-history.json', [...autoDeployHistory(), { sha: check.sha, pr, at }].slice(-100));
  return { ...check, ...(queued ? { queued } : {}) };
}

/** What the asking run is told: it must never wait for the deploy (that is what deadlocked). */
export function deployQueuedNote(queued: 'behind' | 'upgraded' | undefined): string {
  if (queued === 'upgraded') return ' It replaced the deploy that was waiting (this newer commit includes it).';
  if (queued === 'behind') return ' Another deploy is in progress: this one is queued and starts right after it.';
  return '';
}

/** One reviewed commit (or span of commits) in the host's report (deploy.sh). */
export interface ReviewItem {
  sha: string;
  subject?: string;
  verdict: 'approve' | 'reject' | 'unsure' | 'owner' | 'span';
  summary?: string;
  concerns?: string[];
  /** For a span review: the commits it covered. */
  commits?: string[];
}

export interface ReviewReport {
  outcome: 'approve' | 'reject' | 'unsure';
  items: ReviewItem[];
}

/** Commits the owner chose to deploy although Claude's review did not approve them (deploy.sh trusts these as /deploy). */
export function unapprovedCommits(report: ReviewReport): string[] {
  const out = new Set<string>();
  for (const item of report.items) {
    if (item.verdict === 'reject' || item.verdict === 'unsure') {
      for (const sha of item.commits ?? [item.sha]) if (/^[0-9a-f]{40}$/.test(sha)) out.add(sha);
    }
  }
  return [...out];
}

/** A self-deploy the review held back, waiting for the owner's tap (by its new sha). */
export interface HeldDeploy {
  sha: string;
  previous?: string;
  pr?: number;
  prTitle?: string;
  chatId: number;
  threadId?: number;
  review: ReviewReport;
  heldAt: string;
}

export function holdDeploy(held: HeldDeploy): void {
  const all = readJson<HeldDeploy[]>('held.json', []).filter((h) => h.sha !== held.sha);
  writeJson('held.json', [...all, held].slice(-20));
}

export function findHeldDeploy(shaPrefix: string): HeldDeploy | undefined {
  if (!/^[0-9a-f]{7,40}$/.test(shaPrefix)) return undefined;
  return readJson<HeldDeploy[]>('held.json', []).find((h) => h.sha.startsWith(shaPrefix));
}

export function dropHeldDeploy(sha: string): void {
  writeJson('held.json', readJson<HeldDeploy[]>('held.json', []).filter((h) => h.sha !== sha));
}

/**
 * The owner's "Deploy anyway" on a held self-deploy: the same self-deploy request (pre-flight
 * tests, dry boot, health check and rollback all still run on the host), with the commits the
 * review did not approve marked as approved by the owner. Refused while another deploy waits.
 */
export function requestOwnerApprovedDeploy(held: HeldDeploy, owner: string, now = new Date()): string | undefined {
  if (deployPending()) return 'Another deploy is already waiting or running. Try again after it has finished.';
  const commits = unapprovedCommits(held.review);
  writeJson('request.json', {
    sha: held.sha,
    ref: 'main',
    requestedBy: `${owner} (deploy anyway after review)`,
    chatId: held.chatId,
    threadId: held.threadId,
    at: now.toISOString(),
    auto: true,
    ownerApproved: commits,
    ...(held.pr !== undefined ? { pr: held.pr } : {}),
    ...(held.prTitle ? { prTitle: held.prTitle } : {}),
    ...(held.previous ? { previous: held.previous } : {}),
  });
  dropHeldDeploy(held.sha);
  return undefined;
}

/** How long a self-deploy may wait for running work before the chat hears about it. */
export const AUTO_WAIT_NOTICE_MS = 15 * 60_000;

/** Self-deploys post one message only: the result. The waiting notice is skipped for them. */
export function announceWaiting(waiting: DeployWaiting & { auto?: boolean }): boolean {
  return waiting.auto !== true;
}

export type AutoDeployResult = DeployResult & {
  auto?: boolean;
  pr?: number;
  prTitle?: string;
  /** Where it failed: "preflight tests", "dry boot", "health check", ... */
  stage?: string;
  /** False when it failed before the running version was touched. */
  rolledBack?: boolean;
  /** The server's own rules said no (kill switch, rate limit, not on main...). Nothing was tried. */
  refused?: boolean;
  /** The rollback itself did not come up cleanly: the owner has to look at the server. */
  rollbackFailed?: boolean;
  /** Claude's review of the new commits (when the review is why it was refused). */
  review?: ReviewReport;
};

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Cuts at a sentence (or word) end before `max`, never mid-word. */
function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const sentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '));
  if (sentence > max * 0.5) return cut.slice(0, sentence + 1);
  const word = cut.lastIndexOf(' ');
  return `${cut.slice(0, word > 0 ? word : max)}…`;
}

/** Escaped text with the review's `code` spans as <code>. */
function inlineHtml(text: string): string {
  return escapeHtml(text).replace(/`([^`\n]{1,120})`/g, '<code>$1</code>');
}

/** "src/x.ts:1-2 and y.ts:3 - why" -> "<code>x.ts:1-2, y.ts:3</code> why". */
function concernHtml(concern: string, max: number): string {
  const m = concern.match(/^(.{3,160}?:\d[\d\s,+\-–and]*?)\s+[-–—]\s+([\s\S]+)$/);
  if (!m) return inlineHtml(clip(concern, max));
  const where = m[1]
    .replace(/`/g, '')
    .replace(/\bsrc\/secretary\//g, '')
    .replace(/\s+(and|\+)\s+/g, ', ');
  return `<code>${escapeHtml(where)}</code>\n   ${inlineHtml(clip(m[2], max))}`;
}

/**
 * The reviews worth showing, most decisive first. A span review that covers just one commit
 * repeats that commit's own review, so it is left out; the commit's own review has its title.
 */
function heldItems(report: ReviewReport): ReviewItem[] {
  const bad = report.items.filter((i) => i.verdict === 'reject' || i.verdict === 'unsure');
  const single = new Set(bad.filter((i) => !i.commits?.length).map((i) => i.sha));
  const shown = bad.filter((i) => !(i.commits?.length === 1 && single.has(i.commits[0])));
  // The span review (the final verdict over everything new) first, then single commits.
  return [...shown.filter((i) => i.commits?.length), ...shown.filter((i) => !i.commits?.length)];
}

/** The review part of a held self-deploy's card (Telegram HTML). */
export function describeReview(report: ReviewReport, budget = 3000): string {
  const icon = { approve: '✅', reject: '⛔', unsure: '❓', owner: '👤', span: '✅' } as const;
  const items = heldItems(report).slice(0, 4);
  const render = (concernMax: number, summaryMax: number, maxConcerns: number) =>
    items
      .map((i) => {
        const what = i.commits?.length
          ? `${i.commits.length} new commits up to ${i.sha.slice(0, 7)}`
          : `${i.sha.slice(0, 7)}${i.subject ? ` · ${clip(i.subject, 90)}` : ''}`;
        const concerns = (i.concerns ?? []).slice(0, maxConcerns);
        const why = concerns.map((c, n) => `${n + 1}. ${concernHtml(c, concernMax)}`).join('\n');
        return (
          `${icon[i.verdict]} <b>${escapeHtml(what)}</b>\n` +
          (i.summary ? `<b>What it changes:</b> ${inlineHtml(clip(i.summary, summaryMax))}\n` : '') +
          (why ? `<b>Why it was held:</b>\n${why}` : '')
        ).trimEnd();
      })
      .join('\n\n');
  // Shrink until it fits one Telegram message.
  for (const [c, s, n] of [[600, 700, 5], [400, 500, 4], [250, 350, 3], [150, 250, 2]] as const) {
    const text = render(c, s, n);
    if (text.length <= budget) return text;
  }
  return render(100, 200, 1).slice(0, budget);
}

/** The whole card for a self-deploy Claude's review held back: Telegram HTML plus the same as plain text. */
export function heldDeployCard(result: AutoDeployResult): { html: string; plain: string } {
  const from = result.previous ? result.previous.slice(0, 7) : '?';
  const to = result.sha.slice(0, 7);
  const reject = result.review?.outcome === 'reject';
  const html = [
    `🤖 <b>Self-deploy held back</b>${result.pr !== undefined ? ` · PR #${result.pr}` : ''}`,
    result.prTitle ? `<i>${escapeHtml(clip(result.prTitle, 200))}</i>` : null,
    `<code>${from} → ${to}</code> · nothing changed, still running ${from}`,
    '',
    reject ? "⛔ <b>Claude's review found a problem</b>" : "❓ <b>Claude's review could not confirm it is safe</b>",
    '',
    result.review ? describeReview(result.review) : null,
    '',
    '👤 <b>Owner decides</b>',
    '✅ <b>Deploy anyway</b>: the tests, dry boot and rollback still run',
    '🔧 <b>Fix it</b>: a job fixes the points above, then deploys again',
    '❌ <b>Keep it out</b>: nothing is deployed',
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
  const plain = html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  return { html, plain };
}

/**
 * The one message a self-deploy posts. A failure also switches auto-deploy off and marks the
 * commit, so nothing is retried until the owner looks at it.
 */
export function finishAutoDeploy(result: AutoDeployResult): string {
  const from = result.previous ? result.previous.slice(0, 7) : '?';
  const to = result.sha.slice(0, 7);
  const head = `🤖 Auto-deploy PR #${result.pr ?? '?'}${result.prTitle ? ` "${result.prTitle}"` : ''}: ${from} → ${to}`;
  const history = autoDeployHistory();
  const entry = [...history].reverse().find((e) => e.sha === result.sha && e.ok === undefined);
  if (entry) {
    entry.ok = result.ok;
    writeJson('auto-history.json', history);
  }
  if (result.ok) return `${head} ✅ live.`;
  const lastLine = (result.message || '').trim().split('\n').filter(Boolean).slice(-1)[0]?.slice(0, 200) ?? '';
  if (result.refused && result.review && result.review.outcome !== 'approve') return heldDeployCard(result).plain;
  if (result.refused) return `${head} ⛔ refused by the server, nothing changed: ${lastLine || 'no reason given'}`;
  markBad(result.sha);
  pauseAutoDeploy(`PR #${result.pr ?? '?'} (${to}) failed ${result.stage ?? 'to deploy'}`);
  const where = result.rollbackFailed
    ? `and the rollback to ${from} did not come up cleanly either, so the owner has to check the server`
    : result.rolledBack === false
      ? `nothing switched, still on ${from}`
      : `rolled back, on ${from} again`;
  return `${head} ❌ failed ${result.stage ?? ''}`.trimEnd() + `, ${where}. Auto-deploy is now off (/autodeploy on to resume).${lastLine ? `\n${lastLine}` : ''}`;
}

export function describeAutoDeploy(now = new Date()): string {
  const s = autoDeploySettings();
  const max = autoDeployMaxPerDay();
  const recent = autoDeployHistory().slice(-3).reverse();
  const lines = [
    `Auto-deploy is ${s.enabled ? 'ON' : 'OFF'}${s.pausedReason && !s.enabled ? ` (paused: ${s.pausedReason})` : ''}${s.changedBy ? `, last changed by ${s.changedBy}` : ''}.`,
    `${deploysInLastDay(now)} of ${max} self-deploys used in the last 24 hours.`,
  ];
  if (recent.length) {
    lines.push('Recent:');
    for (const e of recent) lines.push(`• PR #${e.pr} ${e.sha.slice(0, 7)} ${e.at.slice(0, 16).replace('T', ' ')} UTC: ${e.ok === undefined ? 'pending' : e.ok ? 'ok' : 'failed'}`);
  }
  lines.push(
    '',
    'When on, I may deploy a pull request I merged into main, but only if: it is newer than what runs, it does not touch Dockerfile, docker-compose, package files, sandbox/, deploy/ or the payment and review code, CI on GitHub (if any) passed, the Claude safety review (reading the whole new code) approves every new commit, and the server itself passes the full test suite and a dry start of the new code. If the review is not sure or finds a problem, the owner gets a card: deploy anyway, ask me to fix it, or keep it out. If the new version does not come up healthy, the server rolls back and auto-deploy turns itself off.',
    'Owner: /autodeploy on (reports go to the topic you send it in) · /autodeploy off',
  );
  return lines.join('\n');
}

/** Written once the bot has fully started, so the host deploy script knows a new version came up. */
export function markStarted(info: { username?: string } = {}): void {
  try {
    writeJson('health.json', { startedAt: new Date().toISOString(), pid: process.pid, username: info.username });
  } catch (error) {
    console.warn('[Deploy] Could not write health.json:', (error as Error).message);
  }
}
