/**
 * REPLY_FINAL_TEXT_ONLY — only the text after the run's last tool call is posted.
 *
 * A bot's first answer in a channel its customer reads opened with
 * "Grep the file for titles/horizon/state." — a note it wrote to itself
 * before a tool call, joined onto the answer because every text block of the run
 * accumulated into one reply. Off by default: every other bot must reply exactly
 * as it did before the flag existed.
 *
 * Runs the real handleStreamEvent from bot.js source — the file cannot be
 * require()d, importing it logs a live bot into Discord.
 */
const { readFileSync } = require("fs");
const { join } = require("path");
const assert = require("assert");

const SRC = readFileSync(join(__dirname, "..", "bot.js"), "utf8");

function extractFn(name) {
  const start = SRC.indexOf(`function ${name}(`);
  assert.ok(start > -1, `function ${name} not found in bot.js`);
  let i = SRC.indexOf("{", SRC.indexOf(")", start));
  let depth = 0;
  for (; i < SRC.length; i++) {
    if (SRC[i] === "{") depth++;
    else if (SRC[i] === "}" && --depth === 0) break;
  }
  return SRC.slice(start, i + 1);
}

const handlerSrc = extractFn("handleStreamEvent");
const { isSyntheticMessage } = require("../lib/non-reply");
const silentLog = { info() {}, debug() {}, warn() {}, error() {} };

function run(flag, events, { finalTextOnly } = {}) {
  const handle = new Function(
    "REPLY_FINAL_TEXT_ONLY", "ATTACH_RE", "isSyntheticMessage", "joinText",
    `${handlerSrc}; return handleStreamEvent;`
  )(flag, /\.(csv|pdf)$/i, isSyntheticMessage, require("../lib/join-text").joinText);
  let turnText = "";
  const state = {
    getTurnText: () => turnText,
    setTurnText: (t) => { turnText = t; },
    writtenFiles: [],
    toolCalls: 0,
    progress: null,
    finalTextOnly,
  };
  for (const e of events) handle(e, silentLog, () => {}, state);
  return { turnText, toolCalls: state.toolCalls };
}

const text = (t) => ({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
const tool = (name) => ({ type: "assistant", message: { content: [{ type: "tool_use", name, input: {} }] } });

// The shape that leaked on 2026-10-08: a working note, a tool call, the answer.
const leaked = [
  text("Grep the file for titles/horizon/state."),
  tool("Grep"),
  text("Alex, there are 11 items in flight."),
];

// 0. A resumed, killed run: Claude Code's synthetic "No response requested."
//    precedes the real answer. It must never join the reply, flag on or off.
for (const flag of [true, false]) {
  const r = run(flag, [
    { type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "No response requested." }] } },
    text("Real answer."),
  ]);
  assert.strictEqual(r.turnText, "Real answer.");
}

// 1. Flag on: only the text after the last tool call survives.
{
  const r = run(true, leaked);
  assert.strictEqual(r.turnText, "Alex, there are 11 items in flight.");
  assert.ok(!r.turnText.includes("Grep the file"), "pre-tool-call text must not be posted");
  assert.strictEqual(r.toolCalls, 1);
}

// 2. Flag on, several tool calls with notes between: only the tail survives,
//    including a text block and tool call in the SAME message.
{
  const r = run(true, [
    text("Let me check."),
    tool("Read"),
    { type: "assistant", message: { content: [
      { type: "text", text: "Now the roadmap." },
      { type: "tool_use", name: "Grep", input: {} },
    ] } },
    text("Answer part one. "),
    text("Answer part two."),
  ]);
  assert.strictEqual(r.turnText, "Answer part one. Answer part two.");
  assert.strictEqual(r.toolCalls, 2);
}

// 3. Flag on, no tool calls: the whole reply is posted, unchanged.
{
  const r = run(true, [text("Plain answer.")]);
  assert.strictEqual(r.turnText, "Plain answer.");
}

// 4. Flag off (every bot that does not opt in): behaviour is exactly as before —
//    all text across tool calls is joined into the reply, one paragraph apart.
{
  const r = run(false, leaked);
  assert.strictEqual(
    r.turnText,
    "Grep the file for titles/horizon/state.\n\nAlex, there are 11 items in flight."
  );
}

// 5. A Paperclip card answer posts only the final text even with the flag off
//    (SLA-1361: a note written before a hook-blocked retry opened the answer,
//    joined to it with no break).
{
  const r = run(false, leaked, { finalTextOnly: true });
  assert.strictEqual(r.turnText, "Alex, there are 11 items in flight.");
  assert.ok(/noBufferContext: true, finalTextOnly: true[,\s}]/.test(SRC), "the Paperclip answer must ask for final text only");
}

// 6. The flag reads "true" only — an unset or other value leaves it off.
assert.ok(
  /const REPLY_FINAL_TEXT_ONLY = process\.env\.REPLY_FINAL_TEXT_ONLY === "true";/.test(SRC),
  "REPLY_FINAL_TEXT_ONLY must default off"
);

// 7. A Stop hook refuses a draft: only the answer written after the refusal is
//    posted. Event shape recorded from Claude Code 2.1.358 (stream-json).
{
  const refused = [
    text("The refused draft."),
    { type: "user", message: { role: "user", content: [{ type: "text", text: "Stop hook feedback:\n[gate]: rewrite it" }] },
      isSynthetic: true, hook_feedback: { event: "Stop", text_at: 20 } },
    text("The corrected answer."),
  ];
  assert.strictEqual(run(true, refused).turnText, "The corrected answer.");
  assert.strictEqual(run(false, refused, { finalTextOnly: true }).turnText, "The corrected answer.");
  assert.strictEqual(run(false, refused).turnText, "The refused draft.\n\nThe corrected answer.");
  // A tool result is a user event too and must not drop text.
  const toolResult = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } };
  assert.strictEqual(run(true, [text("Answer."), toolResult]).turnText, "Answer.");
}

console.log("final-text-only: 7 checks passed");
