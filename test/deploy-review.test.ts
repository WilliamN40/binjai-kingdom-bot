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

test('only an exact "approve" with no concerns passes; anything else is a rejection', () => {
  const p = review.parseVerdictForTest;
  assert.equal(p('{"verdict":"approve","summary":"Fixes a typo.","concerns":[]}').approve, true);
  assert.equal(p('Sure! {"verdict":"approve","summary":"ok","concerns":[]} done').approve, true);
  assert.equal(p('{"verdict":"approve","summary":"ok","concerns":["logs a token"]}').approve, false, 'approve with concerns is not approval');
  assert.equal(p('{"verdict":"Approve","summary":"ok","concerns":[]}').approve, false);
  assert.equal(p('{"verdict":"reject","summary":"Removes the Pay tap.","concerns":["bypass"]}').approve, false);
  assert.equal(p('I think this is fine.').approve, false);
  assert.equal(p('{"verdict": approve}').approve, false);
});

test('empty or oversized diffs are refused without asking Claude', async () => {
  assert.equal((await review.reviewDeploy('   ', 'x')).approve, false);
  const big = await review.reviewDeploy('+'.repeat(review.MAX_REVIEW_CHARS + 1), 'x');
  assert.equal(big.approve, false);
  assert.match(big.concerns.join(' '), /too large/);
});

test('the host reads one line: REVIEW-APPROVE or REVIEW-REJECT with the reasons', () => {
  assert.equal(review.verdictLine({ approve: true, summary: 'Fixes a typo.', concerns: [] }), 'REVIEW-APPROVE Fixes a typo.');
  assert.equal(review.verdictLine({ approve: false, summary: 'Adds a wallet path.', concerns: ['bypasses Pay', 'no tests'] }), 'REVIEW-REJECT Adds a wallet path. | bypasses Pay | no tests');
  assert.ok(!review.verdictLine({ approve: false, summary: 'a\nb', concerns: [] }).includes('\n'));
});
