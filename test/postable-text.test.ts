import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'postable-text-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;
process.env.CLAUDE_MODEL = 'claude-opus-5-5';

const { postableText } = await import('../src/secretary/agent.js');

test('blank and invisible-only answers post nothing', () => {
  for (const text of ['', '   ', '​', ' ​⁠ ', '﻿', '⠀', 'ㅤ\n']) assert.equal(postableText(text), '', JSON.stringify(text));
});

test('NO_REPLY and bracketed stand-ins post nothing', () => {
  for (const text of [
    'NO_REPLY',
    'NO_REPLY.',
    '[Empty final answer: per the launcher task\'s instructions, nothing is posted in the chat.]',
    '(Nothing posted: the build 22 job was started and recorded, and the launcher posts nothing.)',
    '(No reply was posted in the chat.)',
  ]) assert.equal(postableText(text), '', text);
});

test('real answers are kept, trimmed', () => {
  assert.equal(postableText('  Done: job 7995 queued.  '), 'Done: job 7995 queued.');
  assert.equal(postableText('(Nothing posted yet) but here is the plan: A, B.'), '(Nothing posted yet) but here is the plan: A, B.');
  assert.equal(postableText('Empty final answer is the rule for launchers.'), 'Empty final answer is the rule for launchers.');
  assert.equal(postableText('​hello'), 'hello');
});
