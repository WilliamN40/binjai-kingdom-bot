import * as fs from 'fs';
import { run } from '@grammyjs/runner';
import { createBot } from './bot/bot.js';
import { config } from './config.js';
import { preventSleep, allowSleep } from './utils/caffeinate.js';
import { stopCleanup } from './telegram/deduplication.js';
import { getOwnerIds, getPendingClaimCode, listGroups } from './secretary/state.js';
import { flushMembers } from './secretary/transcript.js';
import { answersInFlight, callRecordHandler, createScheduleDeliverer, resumeJobs, resumePendingAnswers, startDeployWatcher } from './secretary/group.js';
import { startTalkBridges, talksInProgress } from './secretary/talk.js';
import { startScheduler, stopScheduler } from './secretary/schedule.js';
import { sandboxEnabled } from './secretary/sandbox.js';
import { startDigests, stopDigests } from './secretary/digest.js';
import { startBackups, stopBackups } from './secretary/backup.js';
import { startAirconTimers, stopAirconTimers } from './secretary/aircon-chat.js';
import { markStarted } from './secretary/deploy.js';
import { seedAccountPlans } from './secretary/accounts.js';
import { startAccountWarmup, startUsageRefresh } from './secretary/usage-refresh.js';

// Telegram remembers the update types of whoever configured the bot last, so
// ask for ours explicitly. edited_message is needed to record edits, and
// my_chat_member tells us when the bot is added to or removed from a group.
const ALLOWED_UPDATES = ['message', 'edited_message', 'callback_query', 'my_chat_member', 'message_reaction', 'poll_answer', 'poll'] as const;

// How long a shutdown waits for answers in progress. Keep it under stop_grace_period in docker-compose.yml.
const SHUTDOWN_WAIT_MS = 150_000;

async function main() {
  // For the host deploy script: Claude reviews a self-deploy's diff (on stdin), run inside the
  // RUNNING bot so the code under review never reviews itself. Prints one REVIEW-APPROVE or
  // REVIEW-REJECT line; anything else counts as not approved. Starts nothing else.
  if (process.argv.includes('--review-deploy')) {
    const { reviewDeploy, verdictLine } = await import('./secretary/deploy-review.js');
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    const label = process.argv[process.argv.indexOf('--review-deploy') + 1] ?? 'a self-deploy';
    const repoAt = process.argv.indexOf('--repo');
    const repoDir = repoAt > 0 ? process.argv[repoAt + 1] : undefined;
    const verdict = await reviewDeploy({ diff: Buffer.concat(chunks).toString('utf8'), repoDir, context: `Host check before deploying ${label}.` });
    console.log(verdictLine(verdict));
    process.exit(verdict.verdict === 'approve' ? 0 : verdict.verdict === 'reject' ? 1 : 2);
  }

  console.log('🤖 Starting Claudegram...');
  console.log(`📝 Mode: ${config.STREAMING_MODE}`);
  console.log(`🧠 Model: ${config.CLAUDE_MODEL} (secretary: ${config.SECRETARY_MODEL || config.CLAUDE_MODEL}, effort ${config.SECRETARY_EFFORT})`);
  console.log(`🗂️ Data directory: ${config.DATA_DIR}`);

  if (!config.ANTHROPIC_API_KEY && !config.CLAUDE_CODE_OAUTH_TOKEN) {
    console.warn('⚠️ No ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN set: relying on a Claude Code login on this machine.');
  }

  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  fs.mkdirSync(config.WORKSPACE_DIR, { recursive: true });

  // Dry boot for the host deploy script, before a new version replaces the running one: every
  // module loads, the configuration is valid and the bot can be put together. Nothing connects
  // to Telegram or Claude (the check runs without network) and nothing is started.
  if (process.argv.includes('--self-check')) {
    await createBot();
    console.log('SELF-CHECK OK');
    process.exit(0);
  }

  // Plan labels the owner gave in chat (once; labels set with /secret are kept).
  try {
    const seeded = seedAccountPlans();
    if (seeded.length) console.log(`🏷️ Plan labels set for account(s) ${seeded.join(', ')}`);
  } catch (error) {
    console.warn('⚠️ Could not seed plan labels:', (error as Error).message);
  }

  // Prevent system sleep on macOS
  preventSleep();

  const bot = await createBot();

  // Initialize bot (fetches bot info from Telegram)
  await bot.init();
  console.log(`✅ Bot started as @${bot.botInfo.username}`);

  // Fresh plan-limit readings for accounts no run has used lately (for the account picker).
  startUsageRefresh();
  startAccountWarmup();

  // Long polling cannot run while a webhook is registered. A webhook means some
  // other service is currently driving this bot, so taking over is opt-in.
  const webhook = await bot.api.getWebhookInfo();
  if (webhook.url) {
    const host = new URL(webhook.url).host;
    if (!config.TELEGRAM_TAKE_OVER_WEBHOOK) {
      console.error(`❌ This bot token is connected to a webhook at ${host}.`);
      console.error('   Another service is receiving its messages. Set TELEGRAM_TAKE_OVER_WEBHOOK=true to disconnect it and run here.');
      process.exit(1);
    }
    console.warn(`⚠️ Removing webhook at ${host} (TELEGRAM_TAKE_OVER_WEBHOOK=true)`);
    await bot.api.deleteWebhook();
  }

  const owners = getOwnerIds();
  const claimCode = getPendingClaimCode();
  if (claimCode) {
    console.log('🔑 No owner yet. In a private chat with the bot, send:');
    console.log(`   /claim ${claimCode}`);
  } else {
    console.log(`👤 Owners: ${owners.join(', ')}`);
  }

  const groups = listGroups().filter((g) => g.enabled);
  console.log(`📒 Recording ${groups.length} group(s)${groups.length ? `: ${groups.map((g) => g.title).join(', ')}` : ''}`);
  if (!bot.botInfo.can_read_all_group_messages) {
    console.warn('⚠️ Privacy mode is ON: in groups where the bot is not an admin it only sees commands, mentions and replies.');
    console.warn('   Make the bot a group admin, or disable privacy mode in @BotFather (/setprivacy) and re-add it.');
  }

  console.log(`🧰 Sandbox workspace: ${sandboxEnabled() ? `on (${config.SANDBOX_SOCKET})` : 'off'}`);

  // Reminders and recurring tasks. Anything that came due while the bot was down fires now.
  startScheduler(createScheduleDeliverer(bot.api, bot.botInfo));

  // Daily digests for long-term recall, and a weekly backup of the records to the owners.
  startDigests();
  startBackups(bot.api);
  // Hall aircon timers people set for their own unit ("/aircon off in 2h").
  startAirconTimers(bot.api);

  // Questions that a restart or crash cut off are answered now.
  const resumed = resumePendingAnswers(bot.api, bot.botInfo);
  startDeployWatcher(bot.api, bot.botInfo);
  startTalkBridges(bot.api, callRecordHandler(bot.api, bot.botInfo));
  resumeJobs(bot.api, bot.botInfo);
  if (resumed) console.log(`↩️ Resuming ${resumed} question(s) that were interrupted`);

  // Start concurrent runner — updates are processed in parallel,
  // with per-chat ordering enforced by the sequentialize middleware in bot.ts.
  // This lets /cancel bypass the per-chat queue and interrupt running queries.
  const runner = run(bot, { runner: { fetch: { allowed_updates: ALLOWED_UPDATES } } });
  // Tells the host deploy script that this version came up (it waits for this after a switch).
  markStarted({ username: bot.botInfo.username });

  // Graceful shutdown (guarded against duplicate signals)
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n👋 Shutting down...');
    allowSleep();
    stopCleanup();
    stopScheduler();
    stopDigests();
    stopBackups();
    stopAirconTimers();
    // Stop taking new messages (Telegram keeps them for the next start), then let the
    // answers already in progress finish. Whatever is still running at the deadline
    // stays saved on disk and is resumed on the next start.
    await runner.stop();
    if (answersInFlight() + talksInProgress() > 0) console.log(`⏳ Waiting for ${answersInFlight() + talksInProgress()} answer(s) or call(s) to finish...`);
    const deadline = Date.now() + SHUTDOWN_WAIT_MS;
    while (answersInFlight() + talksInProgress() > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    flushMembers();
    process.exit(0);
  };

  process.on('SIGINT', () => { shutdown(); });
  process.on('SIGTERM', () => { shutdown(); });

  // Keep alive until the runner stops (crash or explicit stop)
  await runner.task();
}

main().catch((error) => {
  console.error('Fatal error:', error);
  allowSleep();
  process.exit(1);
});
