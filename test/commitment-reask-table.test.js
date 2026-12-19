/**
 * The commitment re-ask delivers only its final answer (PR 217, Tech Lead round 1).
 * Table over every stream shape, for both outcomes, through the real Codex
 * translator, bot.js's real handleStreamEvent, the close flush and the real
 * re-ask delivery (lib/commitment-reask.js). Whether the re-ask runs
 * final-text-only is read from bot.js's own re-ask call, so a re-ask that drops
 * the option fails every row that carries working notes.
 */
const { readFileSync } = require("fs");
const { join } = require("path");
const assert = require("assert");
const { isSyntheticMessage } = require("../lib/non-reply");
const { joinText } = require("../lib/join-text");
const { createCodexTranslator } = require("../lib/runtime/codex");
const { createReaskDelivery } = require("../lib/commitment-reask");

const SRC = readFileSync(join(__dirname, "..", "bot.js"), "utf8");
function extractFn(name) {
  const start = SRC.indexOf(`function ${name}(`);
  assert.ok(start > -1, `${name} not found`);
  let i = SRC.indexOf("{", SRC.indexOf(")", start)), depth = 0;
  for (; i < SRC.length; i++) { if (SRC[i] === "{") depth++; else if (SRC[i] === "}" && --depth === 0) break; }
  return SRC.slice(start, i + 1);
}
const handle = new Function("REPLY_FINAL_TEXT_ONLY", "ATTACH_RE", "isSyntheticMessage", "joinText",
  `${extractFn("handleStreamEvent")}; return handleStreamEvent;`)(false /* the default */, /\.(csv|pdf)$/i, isSyntheticMessage, joinText);

// What bot.js asks of the re-ask run.
const reaskCall = SRC.slice(SRC.indexOf("runClaude(commitmentCorrection(held)"), SRC.indexOf("clearInterval(typing);", SRC.indexOf("runClaude(commitmentCorrection(held)")));
const reaskFinalTextOnly = /finalTextOnly:\s*true/.test(reaskCall);

const silent = { info() {}, debug() {}, warn() {}, error() {} };
const HELD = "I'll file it tomorrow.";
const claudeText = (t) => ({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
const claudeTool = { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: {} }] } };
const cxMsg = (t) => ({ type: "item.completed", item: { type: "agent_message", text: t } });
const cxTool = { type: "item.completed", item: { type: "command_execution", command: "true" } };

const SHAPES = {
  "standalone final text": { codex: false, events: (f) => [claudeText(f)] },
  "Claude commentary before a tool, then final text": { codex: false, events: (f) => [claudeText("Checking."), claudeTool, claudeText(f)] },
  "Codex commentary then final text, no tool": { codex: true, events: (f) => [cxMsg("Check complete."), cxMsg(f)] },
  "Codex commentary, tool, final text": { codex: true, events: (f) => [cxMsg("Check complete."), cxTool, cxMsg(f)] },
  "Codex tool, commentary, final text": { codex: true, events: (f) => [cxTool, cxMsg("Check complete."), cxMsg(f)] },
};

function reask(shape, finalAnswer) {
  const posted = [];
  const delivery = createReaskDelivery({ enqueue: (i) => posted.push(i), heldItems: [HELD], log: silent });
  const translate = shape.codex ? createCodexTranslator() : (e) => [e];
  let turnText = "";
  const state = { getTurnText: () => turnText, setTurnText: (t) => { turnText = t; }, writtenFiles: [], toolCalls: 0, progress: null, finalTextOnly: reaskFinalTextOnly };
  for (const e of shape.events(finalAnswer)) for (const ev of translate(e)) handle(ev, silent, delivery.onItem, state);
  if (turnText.trim()) { const v = turnText; turnText = ""; if (v.trim()) delivery.onItem(v); }   // the close flush, as runClaude does
  delivery.settle(turnText, HELD);
  return posted;
}

assert.ok(/if \(turnText\.trim\(\)\) \{\s*fullResponse \+= turnText;/.test(SRC), "close flush shape changed: update this test");
for (const [name, shape] of Object.entries(SHAPES)) {
  assert.deepStrictEqual(reask(shape, "nothing to report"), [HELD], `${name}: the sentinel must restore the held answer alone`);
  assert.deepStrictEqual(reask(shape, "Not started; no PR is open."), ["Not started; no PR is open."], `${name}: a correction must post alone`);
  console.log(`ok   ${name}`);
}
console.log(`${Object.keys(SHAPES).length} shapes, both outcomes`);
