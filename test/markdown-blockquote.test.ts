import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertToTelegramMarkdown } from '../src/telegram/markdown.js';

test('"> " lines become MarkdownV2 blockquotes with inline formatting', () => {
  const out = convertToTelegramMarkdown('> 🎯 **Ask:** reply ok\n> 🧩 **Core:** logging\n\nBody **bold** 1.5');
  assert.equal(out, '>🎯 *Ask:* reply ok\n>🧩 *Core:* logging\n\nBody *bold* 1\\.5\n');
});

test('">!" starts an expandable blockquote', () => {
  const out = convertToTelegramMarkdown('>! details\n> more\nend');
  assert.equal(out, '**>details\n>more||\nend\n');
});

test('">" inside fenced code stays literal, text without quotes is unchanged', () => {
  assert.equal(convertToTelegramMarkdown('```\n> x\n```'), '```\n> x\n```\n');
  assert.equal(convertToTelegramMarkdown('a > b - c.'), 'a \\> b \\- c\\.\n');
});
