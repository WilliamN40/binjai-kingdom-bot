import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-review-test-'));
process.env.CLAUDEGRAM_ENV_PATH = path.join(dataDir, 'no-such.env');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.DATA_DIR = dataDir;

const review = await import('../src/secretary/deploy-review.js');

test('three verdicts: approve passes (nits allowed), reject needs a concrete reason, anything else is unsure', () => {
  const p = review.parseVerdict;
  assert.deepEqual(p('{"verdict":"approve","summary":"Fixes a typo.","concerns":[],"nits":["test name"]}'), { verdict: 'approve', summary: 'Fixes a typo.', concerns: [], nits: ['test name'] });
  assert.equal(p('Sure! {"verdict":"approve","summary":"ok","concerns":["minor"]} done').verdict, 'approve', 'concerns on an approval become nits');
  assert.equal(p('{"verdict":"reject","summary":"Removes the Pay tap.","concerns":["src/x.ts:12 - bypass"]}').verdict, 'reject');
  assert.equal(p('{"verdict":"reject","summary":"Looks risky.","concerns":[]}').verdict, 'unsure', 'a rejection without a reason goes to the owner');
  assert.equal(p('{"verdict":"Approve","summary":"ok"}').verdict, 'unsure');
  assert.equal(p('{"verdict":"unsure","summary":"Big.","concerns":["too large"]}').verdict, 'unsure');
  assert.equal(p('I think this is fine.').verdict, 'unsure');
  assert.equal(p('{"verdict": approve}').verdict, 'unsure');
});

test('empty or oversized diffs are unsure without asking Claude', async () => {
  assert.equal((await review.reviewDeploy({ diff: '   ', context: 'x' })).verdict, 'unsure');
  const big = await review.reviewDeploy({ diff: '+'.repeat(review.MAX_REVIEW_CHARS + 1), context: 'x' });
  assert.equal(big.verdict, 'unsure');
  assert.match(big.concerns.join(' '), /too large/);
});

test('the host reads one line per review, and token-like strings never leave the reviewer', () => {
  assert.equal(review.verdictLine({ verdict: 'approve', summary: 'Fixes a typo.', concerns: [], nits: ['naming'] }), 'REVIEW-APPROVE Fixes a typo. | nit: naming');
  assert.equal(review.verdictLine({ verdict: 'reject', summary: 'Adds a wallet path.', concerns: ['a.ts:3 - bypasses Pay'], nits: [] }), 'REVIEW-REJECT Adds a wallet path. | a.ts:3 - bypasses Pay');
  assert.equal(review.verdictLine({ verdict: 'unsure', summary: 'Big.', concerns: ['too large'], nits: [] }), 'REVIEW-UNSURE Big. | too large');
  assert.ok(!review.verdictLine({ verdict: 'reject', summary: 'a\nb', concerns: ['c'], nits: [] }).includes('\n'));
  const leaked = review.verdictLine({ verdict: 'reject', summary: 'found sk-ant-oat01-abcdefghijklmnop and wk_secretsecret123 and 123456789:AAHabcdefghijklmnopqrstuvwxyz0123456789', concerns: ['x'], nits: [] });
  assert.doesNotMatch(leaked, /sk-ant-oat01|wk_secret|AAHabcdef/);
});
