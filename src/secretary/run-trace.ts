/**
 * What one Claude run did, for the usage log: the skills it opened, the tools it called (with
 * failed and blocked calls apart), the account, model and effort it ran on, and how it ended.
 * Only names and counts: never a tool's input or output, a secret or the text of a message.
 */

export type RunOutcome = 'answered' | 'empty' | 'usage_limit' | 'error' | 'timeout' | 'stopped';

/** The fields a run adds to its usage.jsonl line. All optional: older lines have none of them. */
export interface RunTraceFields {
  /** How the run ended. */
  outcome?: RunOutcome;
  /** Group skills it opened with the Skill tool, in the order first opened, without the plugin prefix. */
  skills?: string[];
  /** Allowed tool calls per tool name (the secretary's own tools without their mcp__secretary__ prefix). */
  tools?: Record<string, number>;
  /** Calls per tool name that ran but failed (is_error / a thrown tool). */
  failed?: Record<string, number>;
  /** Calls per tool name that the guard or the permission mode refused. */
  blocked?: Record<string, number>;
  model?: string;
  effort?: string;
  /** Index of the Claude account the run ended on (1, 2, ...), never a token. */
  account?: number;
  /** Largest context one model call had (input + cache read + cache write tokens). */
  peakContext?: number;
  /** Automatic or manual compactions of the conversation, and the token count before each (at most 20). */
  compactions?: number;
  compactedAt?: number[];
  /** How the model router chose `model`: fixed, fast, strong or escalated (see model-router.ts). */
  route?: string;
  /** The router's label for that choice (e.g. "default", "code", "background", "group model"). */
  routeReason?: string;
  /** The small model the run started on before it handed the question to `model`. */
  escalatedFrom?: string;
  /** Times the run moved to another Claude account after its account ran out partway. */
  accountSwitches?: number;
  /** Self-check verdicts of its answers (pass, fixed, flagged, error, timeout), one per answer. */
  selfCheck?: string[];
  /** Issue codes the self-check found (language, format, note_number, markdown, outside_contact, other). */
  selfCheckIssues?: string[];
  /** Longest self-check in milliseconds. */
  selfCheckMs?: number;
}

const SKILL_PREFIX = /^group-skills:/;
const MAX_TOOL_NAME = 80;

function bump(map: Map<string, number>, name: string): void {
  const key = name.slice(0, MAX_TOOL_NAME);
  map.set(key, (map.get(key) ?? 0) + 1);
}

function record(map: Map<string, number>): Record<string, number> | undefined {
  if (!map.size) return undefined;
  return Object.fromEntries([...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

export class RunTrace {
  private readonly skillNames: string[] = [];
  private readonly toolCounts = new Map<string, number>();
  private readonly failedCounts = new Map<string, number>();
  private readonly blockedCounts = new Map<string, number>();
  /** tool_use ids already counted as failed or blocked, so two hook events never count one call twice. */
  private readonly settled = new Set<string>();
  model?: string;
  effort?: string;
  account?: number;
  route?: string;
  routeReason?: string;
  escalatedFrom?: string;
  accountSwitches?: number;
  readonly selfChecks: string[] = [];
  readonly selfCheckIssues = new Set<string>();
  selfCheckMs?: number;
  /** Answers that actually went out with text in them (an empty final answer posts nothing). */
  postedAnswers = 0;
  /** Set by the run once it is known (collectAnswers), kept even when the run then fails. */
  turns?: number;
  costUsd?: number;

  /** One answer's self-check result (verdict, issue codes, time), for the usage log. */
  noteSelfCheck(result: { verdict: string; issues: string[]; ms: number }): void {
    if (result.verdict === 'skipped') return;
    this.selfChecks.push(result.verdict);
    for (const issue of result.issues) this.selfCheckIssues.add(issue);
    this.selfCheckMs = Math.max(this.selfCheckMs ?? 0, result.ms);
  }

  /** A tool call the guard let through. */
  allowed(toolName: string, input?: Record<string, unknown>): void {
    bump(this.toolCounts, toolName);
    if (toolName === 'Skill' && input && typeof input.skill === 'string') {
      const name = input.skill.replace(SKILL_PREFIX, '').slice(0, MAX_TOOL_NAME);
      if (name && !this.skillNames.includes(name)) this.skillNames.push(name);
    }
  }

  /** A tool call that was refused before it ran. */
  blocked(toolName: string, toolUseId?: string): void {
    if (toolUseId) {
      if (this.settled.has(toolUseId)) return;
      this.settled.add(toolUseId);
    }
    bump(this.blockedCounts, toolName);
  }

  /** A tool call that ran and came back as an error. */
  failed(toolName: string, toolUseId?: string): void {
    if (toolUseId) {
      if (this.settled.has(toolUseId)) return;
      this.settled.add(toolUseId);
    }
    bump(this.failedCounts, toolName);
  }

  peakContext?: number;
  readonly compactedAt: number[] = [];

  /** Notes one model call's usage, for the run's peak context size. */
  noteContext(usage: { input_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null } | undefined): void {
    if (!usage) return;
    const tokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
    if (tokens > (this.peakContext ?? 0)) this.peakContext = tokens;
  }

  /** Notes a compaction of the conversation and how big it was before. */
  noteCompaction(preTokens: number | undefined): void {
    this.compactedAt.push(Math.round(preTokens ?? 0));
  }

  get skills(): string[] {
    return [...this.skillNames];
  }

  /** The usage-log fields for this run, leaving out whatever is empty. */
  fields(outcome: RunOutcome): RunTraceFields {
    const out: RunTraceFields = { outcome };
    if (this.skillNames.length) out.skills = [...this.skillNames];
    const tools = record(this.toolCounts);
    if (tools) out.tools = tools;
    const failed = record(this.failedCounts);
    if (failed) out.failed = failed;
    const blocked = record(this.blockedCounts);
    if (blocked) out.blocked = blocked;
    if (this.model) out.model = this.model;
    if (this.effort) out.effort = this.effort;
    if (this.account !== undefined) out.account = this.account;
    if (this.peakContext) out.peakContext = this.peakContext;
    if (this.compactedAt.length) {
      out.compactions = this.compactedAt.length;
      out.compactedAt = this.compactedAt.slice(0, 20);
    }
    if (this.route) out.route = this.route;
    if (this.routeReason) out.routeReason = this.routeReason;
    if (this.escalatedFrom) out.escalatedFrom = this.escalatedFrom;
    if (this.accountSwitches) out.accountSwitches = this.accountSwitches;
    if (this.selfChecks.length) out.selfCheck = [...this.selfChecks];
    if (this.selfCheckIssues.size) out.selfCheckIssues = [...this.selfCheckIssues].sort();
    if (this.selfCheckMs !== undefined) out.selfCheckMs = this.selfCheckMs;
    return out;
  }
}

/** True when a tool's response says it failed (an MCP CallToolResult with isError). */
export function isErrorResponse(response: unknown): boolean {
  return !!response && typeof response === 'object' && (response as { isError?: unknown }).isError === true;
}

/**
 * How a run that threw ended, from its error and its abort signal. A /stop and the time limit
 * both abort; the time limit's reason (or message) says "too long".
 */
export function failureOutcome(error: unknown, aborted: boolean): RunOutcome {
  const name = (error as Error | undefined)?.name;
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (name === 'PlanLimitError') return 'usage_limit';
  if (/too long/i.test(message)) return 'timeout';
  if (aborted) return 'stopped';
  return 'error';
}

/** How a run that finished ended: with something posted, or with nothing to say. */
export function successOutcome(trace: RunTrace | undefined, text?: string): RunOutcome {
  if (trace && trace.postedAnswers > 0) return 'answered';
  return text && text.trim() ? 'answered' : 'empty';
}
