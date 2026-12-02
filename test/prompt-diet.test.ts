import { test } from 'node:test';
import assert from 'node:assert/strict';

const diet = await import('../src/secretary/prompt-diet.js');

function note(number: number, text: string) {
  return { number, askedBy: 'x', text, line: `- [2026-12-01 10:00] (asked by x) ${text}` };
}

// 40 long feature notes, a few rule notes and the asker's own preference.
const filler = (i: number) => `Feature ${i}: pixiv pool refresh for character${i} with bookmarks, artists, filters and backups in /work/thing${i}. `.repeat(4);
const notes = [
  note(1, 'Eben Lim (@ebenl_08) asked that answers to him be caveman style, very short.'),
  note(2, 'William N asked on 2026-11-27 that the bot reply in English for everyone. This is the group default.'),
  ...Array.from({ length: 40 }, (_, i) => note(i + 3, filler(i + 3))),
  note(43, 'Outbound gate: anything to people outside the group needs an OK from William or sean first. SALAI is blocklisted.'),
  note(44, 'SALAI lunch booking Wed 2 Dec 12:30 for 4 pax under Steven, deposit $10/pax.'),
  ...Array.from({ length: 8 }, (_, i) => note(45 + i, filler(45 + i))),
];

test('small note sets are shown whole', () => {
  const sel = diet.selectNotes(notes.slice(0, 5), 'hello');
  assert.equal(sel.shortened.length, 0);
  assert.ok(sel.text.includes(notes[3].line));
});

test('every note keeps its number; safety, default-language, recent and relevant notes stay whole', () => {
  const sel = diet.selectNotes(notes, 'what did steven say about the SALAI booking deposit?', 'Parvez (@haenemn)');
  for (const n of notes) assert.ok(sel.text.includes(`#${n.number} `), `note #${n.number} is listed`);
  assert.ok(sel.full.includes(43), 'outbound rule is never shortened');
  assert.ok(sel.full.includes(2), 'group default language is never shortened');
  assert.ok(sel.full.includes(44), 'the note that matches the question is whole');
  for (const n of [47, 48, 49, 50, 51, 52]) assert.ok(sel.full.includes(n), `recent note #${n} is whole`);
  assert.ok(!sel.full.includes(1), "another member's style note is shortened for Parvez");
  assert.ok(sel.shortened.length > 20, 'unrelated notes are shortened');
  assert.ok(sel.text.startsWith('(Notes that look unrelated'), 'the prompt says how to get the full text');
  const full = notes.map((n) => n.line).join('\n').length;
  assert.ok(sel.text.length < full * 0.6, `smaller: ${sel.text.length} vs ${full}`);
});

test("the asker's own style notes stay whole", () => {
  const sel = diet.selectNotes(notes, 'apa kabar', 'Eben Lim (@ebenl_08)');
  assert.ok(sel.full.includes(1));
});

test('an older personal preference that a later group-wide note replaced is not pinned, and is marked', () => {
  const at = (number: number, stamp: string, text: string) => ({ number, askedBy: 'x', text, line: `- [${stamp}] (asked by x) ${text}` });
  const many = [
    // The real 27 Nov sequence: sean's Chinese, William's Javanese, sean's 2 sentences, then William's English for everyone.
    at(1, '2026-11-27 12:26', "sean (@seanwinst) asked on 2026-11-27 for Chinese answers. Reply to sean's questions in Chinese (中文), kept short. This applies only to sean, not the whole group."),
    at(2, '2026-11-27 12:28', "William N (@WilliamN40) asked on 2026-11-27 for answers in Javanese (basa Jawa). Reply to William's questions in Javanese, kept short. This applies only to William, not the whole group."),
    at(3, '2026-11-27 12:44', "sean (@seanwinst) asked on 2026-11-27 that the bot's replies to his questions be at most 2 sentences long (in Chinese, plus the short English/Indonesian translation). This applies only to sean's questions, not the whole group."),
    at(4, '2026-11-27 14:47', 'William N (@WilliamN40) asked on 2026-11-27 that the bot stop using various languages and reply in English for everyone, so everyone can follow. This is the group default.'),
    ...Array.from({ length: 45 }, (_, i) => at(i + 5, '2026-12-01 10:00', filler(i + 5))),
    // A newer personal note that no group rule touches stays as it is.
    at(50, '2026-12-01 12:00', 'Eben Lim (@ebenl_08), 2026-12-01: answers to Eben must be in caveman full style. Applies only to Eben\'s own questions.'),
  ];
  const ov = diet.overriddenNotes(many);
  assert.deepEqual(ov.get(1), { by: 4, points: ['language'], whole: true });
  assert.deepEqual(ov.get(2), { by: 4, points: ['language'], whole: true });
  assert.deepEqual(ov.get(3), { by: 4, points: ['language'], whole: false }, 'the 2-sentence part still applies');
  assert.equal(ov.get(4), undefined);
  assert.equal(ov.get(50), undefined);

  const william = diet.selectNotes(many, 'apa kabar', 'William N (@WilliamN40)');
  assert.ok(!william.full.includes(2), 'Javanese note not pinned for William');
  assert.ok(william.full.includes(4), 'English-for-everyone stays whole');
  assert.match(william.text, /#2 [^\n]*\[older preference: the later group-wide note #4 overrides it; follow #4\]/);
  const sean = diet.selectNotes(many, 'apa kabar', 'sean (@seanwinst)');
  assert.ok(!sean.full.includes(1), 'Chinese note not pinned for sean');
  assert.ok(sean.full.includes(3), "sean's 2-sentence note is still pinned");
  assert.match(sean.text, /#3 [^\n]*\[its language part is overridden by the later group-wide note #4; the rest still applies\]/);
  const eben = diet.selectNotes(many, 'apa kabar', 'Eben Lim (@ebenl_08)');
  assert.ok(eben.full.includes(50));
  assert.doesNotMatch(eben.text, /#50 [^\n]*overrid/);
});

test('hooks and schedules are listed in full only when the question is about them', () => {
  assert.equal(diet.wantsHooks('kenapa pesan gw kehapus', []), true);
  assert.equal(diet.wantsHooks('turn off mahiru_pic please', ['mahiru_pic']), true);
  assert.equal(diet.wantsHooks('what is the weather today', ['mahiru_pic']), false);
  assert.equal(diet.wantsSchedules('remind me at 8pm', []), true);
  assert.equal(diet.wantsSchedules('cancel 16b2', ['16b2']), true);
  assert.equal(diet.wantsSchedules('what is the weather today', ['16b2']), false);
  assert.equal(diet.shortLine('x'.repeat(300)).length, 141);
});

test('MCP servers load up front only when the question points at them', () => {
  assert.equal(diet.serverRelevant('gmaps', 'makan mana yang halal deket buona vista'), true);
  assert.equal(diet.serverRelevant('gmail', 'any new email from shopee?'), true);
  assert.equal(diet.serverRelevant('sats4ai', 'udah bisa telfon orang blom'), true);
  assert.equal(diet.serverRelevant('gmaps', 'why isnt this codeblocked'), false);
  assert.equal(diet.serverRelevant('sats4ai', 'summarize yesterday'), false);
  assert.equal(diet.serverRelevant('mytool', 'use mytool to do it'), true, 'unknown servers match by name');
});
