/**
 * /qwen: a local open model (Qwen3.5-9B, Q4_K_M, on llama.cpp) that the owner or a manager asks
 * directly, for things Claude will not or cannot do. It is used only through this command: Claude
 * is not given it as a tool and is not told to use it.
 *
 * It runs in the group's jobs machine through jobq (/work/llm/qwen.py there): one run at a time,
 * paused during calls, never on the workbench, where ~6 GB and 2 cores for minutes would starve
 * calls, hooks and commands. The prompt reaches the machine as data (an environment variable
 * written to a file), never as part of the shell command. The answer is posted as plain text and
 * labelled as the local model's.
 */

import { runInSandbox } from './sandbox.js';

export const QWEN_MAX_PROMPT = 6000;
/** jobq may hold the run up to 10 minutes behind other jobs, and the run itself is capped at 15. */
export const QWEN_TIMEOUT_SECONDS = 26 * 60;

export interface QwenRequest {
  prompt: string;
  /** "/qwen think ...": let the model reason first (much slower). */
  think: boolean;
}

/** The question from "/qwen [think] <text>", with the replied-to message's text when there is one. */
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

export const QWEN_COMMAND =
  'mkdir -p /work/llm/req && f=$(mktemp /work/llm/req/q.XXXXXX) && printf "%s" "$QWEN_PROMPT" > "$f" && ' +
  'env -u QWEN_PROMPT jobq run --remote -u "$QWEN_USER" -n qwen -m 6500 --max-wait 600 --timeout 900 -- python3 -I /work/llm/qwen.py "$f"; ' +
  'rc=$?; rm -f "$f"; exit $rc';

export type QwenRunner = typeof runInSandbox;

/** Runs one /qwen request; resolves with the text to post (the answer, or why there is none). */
export async function askQwen(chatId: number, uid: number, request: QwenRequest, asker: string, run: QwenRunner = runInSandbox): Promise<string> {
  const env: Record<string, string> = { QWEN_PROMPT: request.prompt, QWEN_USER: qwenUser(asker) };
  if (request.think) env.QWEN_THINK = '1';
  const result = await run(chatId, uid, QWEN_COMMAND, QWEN_TIMEOUT_SECONDS, env, { priority: 'background', flow: 'qwen' });
  const answer = result.stdout.trim();
  if (result.code === 0 && answer) return answer;
  const why = result.timedOut
    ? 'it took too long'
    : /gave up after waiting/.test(result.stderr)
      ? 'the jobs machine stayed busy with other jobs for 10 minutes'
      : result.stderr.trim().split('\n').filter(Boolean).pop()?.slice(0, 300) || `exit ${result.code}`;
  return answer ? `${answer}\n\n(Local Qwen stopped early: ${why}.)` : `Local Qwen gave no answer: ${why}.`;
}
