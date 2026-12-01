/**
 * Client for the sandbox runner (see sandbox/runner.mjs).
 *
 * The secretary's shell commands and file writes never run in the bot's own
 * container. They are sent over a unix socket to a second container that has
 * no network and no secrets, where each group runs as its own Linux user.
 */

import * as net from 'net';
import * as path from 'path';
import { config } from '../config.js';
import { secretEnv } from './secrets.js';
import { groupDir } from './transcript.js';

export interface SandboxResult {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  overQuota?: boolean;
  /** The workspace was already full, so the command could delete but not write. */
  writeBlocked?: boolean;
  quotaBytes?: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  usageBytes: number;
}

interface SandboxRequest {
  command: string;
  stdin?: string;
  stdinBase64?: boolean;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Return stdout as base64 (for reading files back out of the sandbox). */
  binary?: boolean;
  /** "hook" requests run beside the secretary's own commands instead of queueing behind them. */
  lane?: 'main' | 'hook';
  /** Machine management instead of a command (workbench backend). */
  action?: 'status' | 'reset';
  /** Someone waiting for this (the default) or background work: see sandbox/lanes.mjs. */
  priority?: 'interactive' | 'background';
  /** Which run the command belongs to, so the group's runs take turns fairly. */
  flow?: string;
}

/** How the runner should queue a request: for whom, and how urgently. */
export interface SandboxSchedule {
  priority: 'interactive' | 'background';
  flow?: string;
}

export const MAX_SEND_FILE_BYTES = 45_000_000;

/** How long a command may wait behind the group's other commands before the bot gives up on it. */
const MAX_QUEUE_WAIT_MS = 10 * 60_000;

export function sandboxEnabled(): boolean {
  return config.SANDBOX_SOCKET.length > 0;
}

function request(chatId: number, uid: number, body: SandboxRequest): Promise<SandboxResult> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(config.SANDBOX_SOCKET);
    const chunks: Buffer[] = [];
    // The runner enforces the command timeout itself; this is only a backstop for a dead runner.
    // The runner sends a single space when the command leaves the group's queue and starts, so
    // the backstop covers the command from then on; before that it allows for the wait behind
    // the group's other commands.
    const backstopMs = (body.timeoutMs ?? 60_000) + 30_000;
    const giveUp = () => socket.destroy(new Error('The sandbox did not respond.'));
    let started = false;
    let deadline = setTimeout(giveUp, MAX_QUEUE_WAIT_MS + backstopMs);

    socket.on('connect', () => {
      // The group's secrets ride along as environment variables; the request's own variables win.
      const env = { ...secretEnv(chatId), ...(body.env ?? {}) };
      socket.write(JSON.stringify({ group: path.basename(groupDir(chatId)), uid, ...body, env }) + '\n');
    });
    socket.on('data', (chunk) => {
      if (!started) {
        started = true;
        clearTimeout(deadline);
        deadline = setTimeout(giveUp, backstopMs);
      }
      chunks.push(chunk);
    });
    socket.on('error', (error) => {
      clearTimeout(deadline);
      const code = (error as NodeJS.ErrnoException).code;
      reject(new Error(code === 'ENOENT' || code === 'ECONNREFUSED' ? 'The sandbox is not running.' : error.message));
    });
    socket.on('end', () => {
      clearTimeout(deadline);
      try {
        const reply = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SandboxResult & { ok: boolean; error?: string };
        if (!reply.ok) reject(new Error(reply.error ?? 'The sandbox refused the request.'));
        else resolve(reply);
      } catch {
        reject(new Error('The sandbox sent an unreadable reply.'));
      }
    });
  });
}

/** Ask the runner about the group's own machine (workbench backend): "status", or "reset" to rebuild it fresh. */
export async function sandboxMachineAction(chatId: number, uid: number, action: 'status' | 'reset'): Promise<Record<string, unknown>> {
  const reply = (await request(chatId, uid, { action, command: '' })) as unknown as Record<string, unknown>;
  const { ok: _ok, ...rest } = reply;
  return rest;
}

/** Run a shell command in the group's workspace. */
export function runInSandbox(
  chatId: number,
  uid: number,
  command: string,
  timeoutSeconds = 60,
  env?: Record<string, string>,
  schedule?: SandboxSchedule,
): Promise<SandboxResult> {
  return request(chatId, uid, { command, timeoutMs: Math.round(timeoutSeconds * 1000), env, ...schedule });
}

/**
 * Write a file in the group's workspace. The path is handed to the shell as data,
 * and the write happens as the group's own user, so a path that points outside
 * the workspace simply fails with "permission denied".
 */
export function writeSandboxFile(
  chatId: number,
  uid: number,
  filePath: string,
  content: string,
  schedule?: SandboxSchedule,
): Promise<SandboxResult> {
  return request(chatId, uid, {
    command: 'mkdir -p -- "$(dirname -- "$SANDBOX_FILE")" && cat > "$SANDBOX_FILE"',
    env: { SANDBOX_FILE: filePath },
    stdin: content,
    timeoutMs: 20_000,
    ...schedule,
  });
}

/** Put a file someone sent in the chat into the group's workspace. */
export async function uploadToSandbox(chatId: number, uid: number, filePath: string, data: Buffer): Promise<void> {
  const result = await request(chatId, uid, {
    command: 'mkdir -p -- "$(dirname -- "$SANDBOX_FILE")" && cat > "$SANDBOX_FILE"',
    env: { SANDBOX_FILE: filePath },
    stdin: data.toString('base64'),
    stdinBase64: true,
    timeoutMs: 30_000,
  });
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'could not save the file');
}

/** Empty a group's workspace (used when the group's record is erased). */
export async function clearSandbox(chatId: number, uid: number): Promise<void> {
  await request(chatId, uid, { command: 'find . -mindepth 1 -delete', timeoutMs: 60_000 });
}

/** Read a file out of the group's workspace (to post it in the chat). */
export async function readSandboxFile(
  chatId: number,
  uid: number,
  filePath: string,
  lane: 'main' | 'hook' = 'main',
  schedule?: SandboxSchedule,
): Promise<Buffer> {
  const result = await request(chatId, uid, {
    lane,
    ...schedule,
    command:
      `test -f "$SANDBOX_FILE" || { echo "no such file" >&2; exit 2; }; ` +
      `test "$(stat -c %s -- "$SANDBOX_FILE")" -le ${MAX_SEND_FILE_BYTES} || { echo "file is larger than 45 MB" >&2; exit 3; }; ` +
      `cat -- "$SANDBOX_FILE"`,
    env: { SANDBOX_FILE: filePath },
    binary: true,
    timeoutMs: 30_000,
  });
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || `could not read ${filePath}`);
  }
  return Buffer.from(result.stdout, 'base64');
}

export interface HookScriptResult {
  code: number;
  stdout: string;
  stderr: string;
}

export const HOOK_TIMEOUT_SECONDS = 5;

// Runs every hook file named in $HOOK_FILES with the event JSON on stdin, all at the same time
// (each in its own background subshell with its own time limit), and prints one tab-separated line
// per hook in the order given: file, exit code, stdout, stderr (the last two base64 encoded so
// anything a script prints survives the trip). Running them side by side means a message that
// concerns 8 hooks waits for the slowest one (~0.1-0.3 s) instead of the sum of all of them.
// Hooks must therefore not share state files with each other (none do; each keeps its own).
export const HOOK_DISPATCHER = `
input=$(cat)
dir=$(mktemp -d "\${TMPDIR:-/tmp}/hooks.XXXXXX")
n=0
while IFS= read -r file; do
  [ -n "$file" ] || continue
  n=$((n + 1))
  (
    case "$file" in
      *.py) runner="python3" ;;
      *.js|*.mjs) runner="node" ;;
      *) runner="bash" ;;
    esac
    if [ -f "hooks/$file" ]; then
      out=$(printf '%s' "$input" | timeout ${HOOK_TIMEOUT_SECONDS} $runner "hooks/$file" 2>"$dir/$n.err")
      code=$?
    else
      out=""; code=127; echo "hooks/$file does not exist" > "$dir/$n.err"
    fi
    printf '%s\t%s\t%s\t%s\n' "$file" "$code" "$(printf '%s' "$out" | head -c 20000 | base64 -w0)" "$(head -c 600 "$dir/$n.err" 2>/dev/null | base64 -w0)" > "$dir/$n.line"
  ) </dev/null &
done <<< "$HOOK_FILES"
wait
i=1
while [ "$i" -le "$n" ]; do
  cat "$dir/$i.line" 2>/dev/null
  i=$((i + 1))
done
rm -rf "$dir"
`;

/** Run a group's hook scripts against one message. Returns each script's exit code and output. */
export async function runHookScripts(
  chatId: number,
  uid: number,
  files: string[],
  eventJson: string,
): Promise<Map<string, HookScriptResult>> {
  const result = await request(chatId, uid, {
    command: HOOK_DISPATCHER,
    env: { HOOK_FILES: files.join('\n') },
    stdin: eventJson,
    // Hooks run side by side, so the whole batch needs one hook's limit plus slack.
    timeoutMs: (HOOK_TIMEOUT_SECONDS + 10) * 1000,
    lane: 'hook',
  });

  const results = new Map<string, HookScriptResult>();
  for (const line of result.stdout.split('\n')) {
    const [file, code, out, err] = line.split('\t');
    if (!file || code === undefined) continue;
    results.set(file, {
      code: Number(code),
      stdout: Buffer.from(out ?? '', 'base64').toString('utf8'),
      stderr: Buffer.from(err ?? '', 'base64').toString('utf8'),
    });
  }
  return results;
}

/** Render a command result the way the model should see it. */
export function describeResult(result: SandboxResult): string {
  const parts: string[] = [];
  if (result.timedOut) parts.push('The command was stopped because it ran past its time limit.');
  if (result.writeBlocked) {
    parts.push('The workspace is over its disk quota, so this command could not write any files. Delete what you no longer need (rm), then try again.');
  } else if (result.overQuota) {
    parts.push('The command was stopped because the workspace went over its disk quota. Delete files you no longer need before writing more.');
  }
  parts.push(`exit code: ${result.code ?? `killed by ${result.signal}`}`);
  if (result.stdout.trim()) parts.push(`stdout:\n${result.stdout.trimEnd()}`);
  if (result.stderr.trim()) parts.push(`stderr:\n${result.stderr.trimEnd()}`);
  if (!result.stdout.trim() && !result.stderr.trim()) parts.push('(no output)');
  if (result.truncated) parts.push('(output was cut off; write large results to a file instead)');
  if (result.quotaBytes && result.usageBytes > result.quotaBytes * 0.8) {
    const mb = (n: number) => Math.round(n / 1024 / 1024);
    parts.push(`Workspace is using ${mb(result.usageBytes)} MB of its ${mb(result.quotaBytes)} MB quota. Delete files you no longer need.`);
  }
  return parts.join('\n');
}
