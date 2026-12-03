import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isQuietTopic,
  quietRedirect,
  redirectQuietPost,
} from "../src/secretary/quiet-topics.js";

const group = { quietTopics: [0], quietAnswerTopic: 31714 };

test("treats General (no thread id) as quiet when 0 is listed", () => {
  assert.equal(isQuietTopic(group, undefined), true);
  assert.equal(isQuietTopic(group, 31714), false);
});

test("redirects answers from a quiet topic to the answer topic", () => {
  assert.deepEqual(quietRedirect(group, undefined), { threadId: 31714 });
  assert.equal(quietRedirect(group, 500), null);
});

test("does nothing without an answer topic, or when it is quiet itself", () => {
  assert.equal(quietRedirect({ quietTopics: [0] }, undefined), null);
  assert.equal(
    quietRedirect({ quietTopics: [0, 7], quietAnswerTopic: 7 }, undefined),
    null,
  );
  assert.equal(quietRedirect({}, undefined), null);
});

test("moves telegram-tool posts aimed at General to the answer topic", () => {
  const payload: Record<string, unknown> = {
    chat_id: -1,
    text: "Answer posted in Sekre",
  };
  assert.equal(redirectQuietPost(group, "sendMessage", payload), 0);
  assert.equal(payload.message_thread_id, 31714);
});

test("leaves posts to other topics and non-posting calls alone", () => {
  const elsewhere: Record<string, unknown> = {
    chat_id: -1,
    message_thread_id: 31714,
    text: "hi",
  };
  assert.equal(redirectQuietPost(group, "sendMessage", elsewhere), null);
  assert.equal(elsewhere.message_thread_id, 31714);
  const del: Record<string, unknown> = { chat_id: -1, message_id: 5 };
  assert.equal(redirectQuietPost(group, "deleteMessage", del), null);
  assert.equal(del.message_thread_id, undefined);
});

test("redirects a quiet non-General topic given as a string id", () => {
  const payload: Record<string, unknown> = {
    chat_id: -1,
    message_thread_id: "42",
    text: "x",
  };
  assert.equal(
    redirectQuietPost(
      { quietTopics: [42], quietAnswerTopic: 0 },
      "sendPhoto",
      payload,
    ),
    42,
  );
  assert.equal(payload.message_thread_id, undefined);
});

test('quiet-topic questions get reaction marks unless turned off', async () => {
  const { quietMarks } = await import('../src/secretary/quiet-topics.js');
  const g = { quietTopics: [0], quietAnswerTopic: 31714 };
  assert.equal(quietMarks(g, undefined), true, 'General question, answered in Sekre: marked');
  assert.equal(quietMarks(g, 31714), false, 'not a quiet topic: the normal 👀 applies instead');
  assert.equal(quietMarks({ ...g, quietReactions: false }, undefined), false, 'turned off');
  assert.equal(quietMarks({ quietTopics: [0] }, undefined), false, 'no answer topic: nothing is moved');
});

test('a quiet-topic question keeps 👌 only when the run posted its answer', async () => {
  const { quietDoneReaction } = await import('../src/secretary/quiet-topics.js');
  assert.equal(quietDoneReaction(1, false, false), '👌');
  assert.equal(quietDoneReaction(0, false, false), null, 'empty final answer, nothing posted');
  assert.equal(quietDoneReaction(2, true, false), null, 'passed on: the other run owns the ✍');
  assert.equal(quietDoneReaction(1, false, true), null, 'failed or stopped');
});
