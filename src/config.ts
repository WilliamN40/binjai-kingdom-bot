import { config as loadEnv } from 'dotenv';
import { z } from 'zod';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultEnvPath = path.resolve(__dirname, '..', '.env');
const envPath = process.env.CLAUDEGRAM_ENV_PATH || defaultEnvPath;
loadEnv({ path: envPath });

const toBool = (val: string) => val.toLowerCase() === 'true';

const toIdList = (val: string) =>
  val
    .split(',')
    .map((id) => parseInt(id.trim(), 10))
    .filter((id) => Number.isFinite(id));

const toInt = (val: string) => parseInt(val, 10);

const envSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(1, 'Telegram bot token is required'),
  // Optional: owners can also be registered at runtime with /claim <code> in a private chat.
  ALLOWED_USER_IDS: z.string().default('').transform(toIdList),
  // Optional: groups can also be enabled at runtime by an owner sending /enable in the group.
  ALLOWED_GROUP_IDS: z.string().default('').transform(toIdList),
  ANTHROPIC_API_KEY: z.string().optional(), // Optional - uses Claude subscription login if not set
  // Long-lived subscription token from `claude setup-token` (read by the Claude Code subprocess)
  CLAUDE_CODE_OAUTH_TOKEN: z.string().optional(),
  // Default Claude model for private chats and for the group secretary
  CLAUDE_MODEL: z.string().default('claude-opus-5-5'),

  // If the token is connected to another service's webhook, disconnect it and poll here instead
  TELEGRAM_TAKE_OVER_WEBHOOK: z.string().default('false').transform(toBool),

  // ── Group secretary ────────────────────────────────────────────
  // Where transcripts, notes and bot state live
  DATA_DIR: z.string().default(path.resolve(__dirname, '..', 'data')),
  // One-time code for `/claim <code>`; generated and logged on first start if unset
  OWNER_CLAIM_CODE: z.string().optional(),
  // Model for group answers (empty = CLAUDE_MODEL)
  SECRETARY_MODEL: z.string().default(''),
  SECRETARY_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('high'),
  // Model router (model-router.ts): ordinary answers start on a small model that can hand the question
  // to the default model; jobs, code, bookings and outside contact go straight to the default.
  // Only for groups without their own /model. false switches it off everywhere.
  SECRETARY_MODEL_ROUTER: z.string().default('true').transform(toBool),
  // The small model the router starts answers on (a short name or a claude-... id)
  SECRETARY_ROUTER_FAST_MODEL: z.string().default('haiku'),
  // Prompt diet: notes ranked by relevance, short hook/schedule lists, unrelated MCP servers deferred
  SECRETARY_PROMPT_DIET: z.string().default('true').transform(toBool),
  // Also shorten notes that look unrelated to the question (off: every note stays whole, so no rule
  // can be cut by a wrong guess; hooks, schedules and MCP servers are still trimmed)
  SECRETARY_PROMPT_DIET_NOTES: z.string().default('false').transform(toBool),
  // Extra house rules for the secretary's replies (tone, words to avoid, language), in plain words
  SECRETARY_INSTRUCTIONS: z.string().default(''),
  // Self-check before posting (self-check.ts): the small model checks each draft final answer
  // against the house rules. off; log = check beside the post and only log the verdict (default,
  // so the judge can be validated first); fix = wait for it (at most the timeout) and post its fix.
  SECRETARY_SELF_CHECK: z.enum(['off', 'log', 'fix']).default('log'),
  SECRETARY_SELF_CHECK_TIMEOUT_MS: z.string().default('5000').transform(toInt),
  // Timezone used for transcript timestamps and daily file boundaries
  SECRETARY_TIMEZONE: z.string().default('Asia/Singapore'),
  // Let the secretary search the web for questions that are not about the group
  SECRETARY_WEB_SEARCH: z.string().default('true').transform(toBool),
  SECRETARY_MAX_TURNS: z.string().default('150').transform(toInt),
  SECRETARY_TIMEOUT_MS: z.string().default('1800000').transform(toInt),
  // How long a background job may run (answers hand long work to these): 4 hours (owner's OK,
  // 5 Dec 2026). The deploy script waits
  // for running jobs, so its own patience (DEPLOY_MAX_WAIT_SECONDS) should be longer than this.
  SECRETARY_JOB_TIMEOUT_MS: z.string().default('14400000').transform(toInt),
  // Context window (tokens) background jobs compact at. Claude Code gives Opus/Haiku a 1M window and
  // only auto-compacts near 967k tokens, so a 2-hour build re-sends an ever larger context every turn.
  // 320000 compacts at about 290-300k (the CLI keeps an ~18-33k reserve; a mock test fired at 182k for 200000).
  // Eval 2 Dec: a ~300k trigger saved 2.5-14% of job cost in every cost scenario, 167k ranged from -17% to +21%.
  // Minimum 100000; 0 = Claude Code's default (1M for Opus 5.5).
  SECRETARY_JOB_COMPACT_WINDOW: z.string().default('320000').transform(toInt),
  // How much recent transcript is placed directly in each prompt (older history is searched on demand)
  SECRETARY_CONTEXT_CHARS: z.string().default('40000').transform(toInt),
  // Direct answers (mentions, replies, /ask) running at once for sure; more, up to the HARD
  // ceiling, while the bot's container has ANSWER_MIN_FREE_MB free for another Claude process
  // (each is roughly 200-300 MB). Scheduled tasks and background jobs have their own pools below,
  // so they never hold a question up.
  SECRETARY_MAX_CONCURRENT: z.string().default('6').transform(toInt),
  SECRETARY_MAX_CONCURRENT_HARD: z.string().default('10').transform(toInt),
  SECRETARY_ANSWER_MIN_FREE_MB: z.string().default('600').transform(toInt),
  // Scheduled tasks (kind "task") running at once; further ones wait their turn
  SECRETARY_MAX_TASKS: z.string().default('2').transform(toInt),
  // Background jobs per group: MIN always may run at once; more, up to MAX, only while the
  // container has JOBS_MIN_FREE_MB free, its 5-minute CPU average is under JOBS_MAX_CPU percent,
  // and, from JOBS_CLAUDE_GATE_FROM running jobs on, the Claude account in use is under
  // JOBS_CLAUDE_MAX_USED (0..1) of its 5-hour window.
  SECRETARY_JOBS_MIN: z.string().default('2').transform(toInt),
  SECRETARY_JOBS_MAX: z.string().default('6').transform(toInt),
  SECRETARY_JOBS_MIN_FREE_MB: z.string().default('1536').transform(toInt),
  SECRETARY_JOBS_MAX_CPU: z.string().default('70').transform(toInt),
  SECRETARY_JOBS_CLAUDE_GATE_FROM: z.string().default('3').transform(toInt),
  SECRETARY_JOBS_CLAUDE_MAX_USED: z.string().default('0.5').transform((v) => parseFloat(v)),
  // Which Claude account a run starts on (accounts.ts pickAccount): started weeks first, the one
  // projected to leave the most unused at its reset first. WEEKLY_BAND: 0 = off (default); above 0
  // switches the old balance band back on among started weeks (an account more than that many
  // percentage points behind its projected use goes first, one that far ahead waits).
  // USAGE_REFRESH_MIN: how often each account's usage is read from Claude's usage endpoint when no
  // run has reported it lately (0 = never). WARMUP: send one tiny Haiku request to every account
  // whose weekly or 5-hour window has reset, so every account is always in a window (Parvez, 4 Dec
  // 2026, msg 36528: an idle account saves nothing up).
  SECRETARY_ACCOUNT_WEEKLY_BAND: z.string().default('0').transform((v) => parseFloat(v)),
  SECRETARY_ACCOUNT_USAGE_REFRESH_MIN: z.string().default('30').transform(toInt),
  SECRETARY_ACCOUNT_WARMUP: z.string().default('true').transform(toBool),
  // Attach the photo when someone asks about an image (caption mention or reply to a photo)
  SECRETARY_VISION: z.string().default('true').transform(toBool),
  // Unix socket of the sandbox runner. When set, the secretary can run commands and
  // save files inside the sandbox container. Empty = those tools are not offered.
  SANDBOX_SOCKET: z.string().default(''),
  // Reminders and recurring tasks the secretary can set for a group
  SECRETARY_SCHEDULES: z.string().default('true').transform(toBool),
  // A recurring schedule may not fire more often than this (minutes)
  SECRETARY_MIN_REPEAT_MINUTES: z.string().default('15').transform(toInt),
  SECRETARY_MAX_SCHEDULES_PER_GROUP: z.string().default('100').transform(toInt),
  // Scheduled scripts use no Claude, so they may repeat more often (minutes)
  SECRETARY_MIN_SCRIPT_REPEAT_MINUTES: z.string().default('5').transform(toInt),
  // Hooks: scripts in the sandbox that react to every message
  SECRETARY_HOOKS: z.string().default('true').transform(toBool),
  // How many times per hour hooks may hand a message to the secretary (the only hook action that uses Claude)
  SECRETARY_HOOK_ASKS_PER_HOUR: z.string().default('30').transform(toInt),
  // Daily digests of each group's chat, written by a small model, for long-term recall
  SECRETARY_DIGESTS: z.string().default('true').transform(toBool),
  SECRETARY_DIGEST_MODEL: z.string().default('claude-haiku-5-5'),
  // Weekly backup of all records, sent to the owners' private chats
  SECRETARY_BACKUPS: z.string().default('true').transform(toBool),
  // MCP servers every group gets, as "name=command; other=command". The commands are tools
  // installed in the sandbox image, e.g. "ntubus=ntubus mcp" for NTU campus buses.
  SECRETARY_BUILTIN_MCP: z.string().default(''),
  // NTU hall aircon: each person links their own account in a private chat and controls only
  // their own unit (/aircon, or asking in words). See src/secretary/aircon.ts.
  SECRETARY_AIRCON: z.string().default('false').transform(toBool),
  // Paying Sats4AI phone calls (see src/secretary/payments.ts). Only in the host .env: no chat
  // command or tool changes these. "off" hides the payment tools, "mock" (default) runs the whole
  // flow but pays nothing, "live" pays from the ln.bot wallet after an allowed payer taps Pay
  // or within a bounded series approved once with an OK tap. A single invoice can also be paid externally.
  PAYMENTS_MODE: z.enum(['off', 'mock', 'live']).default('mock'),
  // ln.bot wallet key (best a wallet key wk_..., which reaches only that wallet) and wallet id
  LNBOT_API_KEY: z.string().optional(),
  LNBOT_WALLET_ID: z.string().default('current'),
  PAY_MAX_SATS_PER_PAYMENT: z.string().default('400').transform(toInt),
  PAY_DAILY_LIMIT_SATS: z.string().default('1500').transform(toInt),
  PAY_MONTHLY_LIMIT_SATS: z.string().default('10000').transform(toInt),
  // Most network routing fee one payment may pay
  PAY_MAX_FEE_SATS: z.string().default('20').transform(toInt),
  // Longest a call may last, in seconds: the bot hangs up then. The deposit is always the
  // service's minimum (2 minutes for the voice bridge); the unused time is refunded.
  CALL_MAX_SECONDS: z.string().default('59').transform(toInt),
  // Which Sats4AI call services may be paid for: voice_bridge (cheapest: the bot talks),
  // place_call (one-way message), ai_call (Sats4AI's agent talks)
  CALL_ALLOWED_SERVICES: z.string().default('voice_bridge'),
  // Our limits across all groups. Sats4AI separately applies hourly/daily destination limits
  // without promising exact values; held payments are reviewed, violations are not refunded.
  CALL_PER_NUMBER_HOUR: z.string().default('2').transform(toInt),
  CALL_PER_NUMBER_DAY: z.string().default('4').transform(toInt),
  // Longest a payment series (one OK for repeated or scheduled calls) may run before it needs a new OK
  PAY_SERIES_MAX_DAYS: z.string().default('7').transform(toInt),
  // Model that reviews every self-deploy's diff (the bot and the host both ask it; no approval, no deploy)
  DEPLOY_REVIEW_MODEL: z.string().default('claude-opus-5-5'),
  // Live talk: group members call the group's Telegram account and talk with the bot (src/secretary/talk.ts)
  TALK_ENABLED: z.string().default('false').transform(toBool),
  // A fast model keeps replies quick on the phone
  TALK_MODEL: z.string().default('claude-haiku-5-5'),
  // Lightning address unused call time is refunded to (e.g. the ln.bot wallet's own address)
  PAY_REFUND_ADDRESS: z.string().optional(),
  // Phone numbers that may be called, as E.164 prefixes ("+65,+62"); "*" allows any
  CALL_ALLOWED_PREFIXES: z.string().default('+65,+62'),
  SATS4AI_URL: z.string().default('https://sats4ai.com'),
  // The bot's own repository, so the secretary can propose changes to itself as pull requests
  BOT_REPO_URL: z.string().default(''),
  // Let the owner deploy a commit from the chat with /deploy (needs deploy/install-deployer.sh on the host)
  DEPLOY_FROM_CHAT: z.string().default('false').transform(toBool),
  // How the sandbox runs group commands: "local" (shared container, unprivileged users) or
  // "workbench" (each group gets its own gVisor machine with root). Set on both containers.
  SANDBOX_BACKEND: z.enum(['local', 'workbench']).default('local'),
  // GitHub token made available inside the sandbox (also set on the sandbox container)
  SANDBOX_GITHUB_TOKEN: z.string().optional(),
  WORKSPACE_DIR: z.string().default(process.env.HOME || '.'),
  CLAUDE_EXECUTABLE_PATH: z.string().default('claude'),
  CLAUDE_USE_BUNDLED_EXECUTABLE: z
    .string()
    .default('true')
    .transform((val) => val.toLowerCase() === 'true'),
  CLAUDE_SDK_LOG_LEVEL: z.enum(['off', 'basic', 'verbose', 'trace']).default('basic'),
  CLAUDE_SDK_INCLUDE_PARTIAL: z
    .string()
    .default('false')
    .transform((val) => val.toLowerCase() === 'true'),
  CLAUDE_REASONING_SUMMARY: z
    .string()
    .default('true')
    .transform((val) => val.toLowerCase() === 'true'),
  BOT_NAME: z.string().default('Claudegram'),
  BOT_MODE: z.enum(['dev', 'prod']).default('dev'),
  STREAMING_MODE: z.enum(['streaming', 'wait']).default('streaming'),
  STREAMING_DEBOUNCE_MS: z
    .string()
    .default('500')
    .transform((val) => parseInt(val, 10)),
  MAX_MESSAGE_LENGTH: z
    .string()
    .default('4000')
    .transform((val) => parseInt(val, 10)),
  IMAGE_MAX_FILE_SIZE_MB: z
    .string()
    .default('20')
    .transform((val) => parseInt(val, 10)),
  // New config options
  DANGEROUS_MODE: z
    .string()
    .default('false')
    .transform((val) => val.toLowerCase() === 'true'),
  MAX_LOOP_ITERATIONS: z
    .string()
    .default('5')
    .transform((val) => parseInt(val, 10)),
  REDDITFETCH_JSON_THRESHOLD_CHARS: z
    .string()
    .default('8000')
    .transform((val) => parseInt(val, 10)),
  // Reddit API credentials (native TypeScript module)
  REDDIT_CLIENT_ID: z.string().optional(),
  REDDIT_CLIENT_SECRET: z.string().optional(),
  REDDIT_USERNAME: z.string().optional(),
  REDDIT_PASSWORD: z.string().optional(),
  // Reddit fetch configuration
  REDDIT_ENABLED: z.string().default('true').transform(toBool),
  // DEPRECATED: REDDITFETCH_PATH — replaced by native TypeScript module; kept for reference only
  REDDITFETCH_PATH: z.string().default(''),
  REDDITFETCH_TIMEOUT_MS: z
    .string()
    .default('30000')
    .transform((val) => parseInt(val, 10)),
  REDDITFETCH_DEFAULT_LIMIT: z
    .string()
    .default('10')
    .transform((val) => parseInt(val, 10)),
  REDDITFETCH_DEFAULT_DEPTH: z
    .string()
    .default('5')
    .transform((val) => parseInt(val, 10)),
  // Reddit video download
  VREDDIT_ENABLED: z.string().default('true').transform(toBool),
  REDDIT_VIDEO_MAX_SIZE_MB: z
    .string()
    .default('50')
    .transform((val) => parseInt(val, 10)),
  // Telegraph (Instant View for long messages)
  TELEGRAPH_ENABLED: z.string().default('true').transform(toBool),
  // Medium / Freedium configuration
  MEDIUM_ENABLED: z.string().default('true').transform(toBool),
  MEDIUM_TIMEOUT_MS: z
    .string()
    .default('15000')
    .transform((val) => parseInt(val, 10)),
  MEDIUM_FILE_THRESHOLD_CHARS: z
    .string()
    .default('8000')
    .transform((val) => parseInt(val, 10)),
  FREEDIUM_HOST: z.string().default('freedium-mirror.cfd'),
  FREEDIUM_RATE_LIMIT_MS: z
    .string()
    .default('2000')
    .transform((val) => parseInt(val, 10)),
  // Context visibility
  CONTEXT_SHOW_USAGE: z
    .string()
    .default('false')
    .transform((val) => val.toLowerCase() === 'true'),
  CONTEXT_NOTIFY_COMPACTION: z
    .string()
    .default('true')
    .transform((val) => val.toLowerCase() === 'true'),
  // Terminal UI mode
  TERMINAL_UI_DEFAULT: z
    .string()
    .default('true')
    .transform((val) => val.toLowerCase() === 'true'),
  ALLOW_PRIVATE_NETWORK_URLS: z
    .string()
    .default('false')
    .transform((val) => val.toLowerCase() === 'true'),
  // Logging: show SDK hook JSON dumps (PreToolUse, PostToolUse, stderr, etc.)
  // When false (default), verbose mode shows clean operational logs without hook noise.
  // When true, verbose mode includes full hook JSON payloads and stderr output.
  LOG_AGENT_HOOKS: z
    .string()
    .default('false')
    .transform((val) => val.toLowerCase() === 'true'),
  // Cancel behaviour: auto-cancel running query when user sends a new message
  CANCEL_ON_NEW_MESSAGE: z
    .string()
    .default('false')
    .transform((val) => val.toLowerCase() === 'true'),
  // Agent watchdog: detect stuck/unresponsive agent queries
  AGENT_WATCHDOG_ENABLED: z.string().default('true').transform(toBool),
  AGENT_WATCHDOG_WARN_SECONDS: z
    .string()
    .default('30')
    .transform((val) => parseInt(val, 10)),
  AGENT_WATCHDOG_LOG_SECONDS: z
    .string()
    .default('10')
    .transform((val) => parseInt(val, 10)),
  AGENT_QUERY_TIMEOUT_MS: z
    .string()
    .default('0')
    .transform((val) => parseInt(val, 10)), // 0 = disabled
  // HTTP proxy for Telegram API requests (e.g. socks5://127.0.0.1:1080 or http://proxy:8080)
  TELEGRAM_PROXY_URL: z.string().optional(),
  // Completion notification (send a new message after long streaming tasks)
  NOTIFICATION_ENABLED: z.string().default('true').transform(toBool),
  NOTIFICATION_THRESHOLD_SECONDS: z
    .string()
    .default('60')
    .transform((val) => parseInt(val, 10)),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('❌ Invalid environment configuration:');
  console.error(parsed.error.message);
  process.exit(1);
}

export const config = parsed.data;

export type Config = typeof config;
