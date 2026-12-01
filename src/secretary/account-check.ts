/**
 * Checks that a Claude account's token works, with the smallest possible request, and records
 * the plan-limit reading it brings back. Used right after a token is set from chat.
 */

import { query } from '@anthropic-ai/claude-agent-sdk';
import { config } from '../config.js';
import { subprocessEnv } from './agent.js';
import { accountEnv, claudeAccounts } from './accounts.js';
import { recordRateLimit } from './plan-limits.js';

export interface AccountCheck {
  ok: boolean;
  /** What went wrong, in Claude's words, when it did not work. */
  error?: string;
  /** The account is fine but at a plan limit right now. */
  limited?: boolean;
}

/**
 * Tests account `index` with `token` when given (the token just set, even if the slot has been
 * changed again since), else with whatever token the account has now.
 */
export async function checkAccount(index: number, token?: string, timeoutMs = 60_000): Promise<AccountCheck> {
  const account = token ? { index, token } : claudeAccounts().find((a) => a.index === index);
  if (!account) return { ok: false, error: `There is no account ${index}.` };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let limited = false;
  try {
    for await (const message of query({
      prompt: 'Reply with exactly: OK',
      options: {
        model: 'haiku',
        tools: [],
        settingSources: [],
        persistSession: false,
        maxTurns: 1,
        abortController: controller,
        env: accountEnv(subprocessEnv(), account),
        ...(config.CLAUDE_USE_BUNDLED_EXECUTABLE ? {} : { pathToClaudeCodeExecutable: config.CLAUDE_EXECUTABLE_PATH }),
        stderr: () => {},
      },
    })) {
      if (message.type === 'rate_limit_event') {
        recordRateLimit(message.rate_limit_info, new Date(), index);
        if (message.rate_limit_info?.status === 'rejected') limited = true;
      } else if (message.type === 'result') {
        if (message.subtype === 'success' && !message.is_error) return { ok: true };
        const error = message.subtype === 'success' ? message.result : message.errors?.join('; ') || message.subtype;
        // A token that works but is out of usage is still a good token.
        return limited ? { ok: true, limited: true } : { ok: false, error };
      }
    }
    return { ok: false, error: 'No answer came back.' };
  } catch (error) {
    if (limited) return { ok: true, limited: true };
    return { ok: false, error: controller.signal.aborted ? 'It did not answer within a minute.' : (error as Error).message };
  } finally {
    clearTimeout(timer);
  }
}
