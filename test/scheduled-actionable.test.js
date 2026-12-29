/**
 * Scheduled runs post final text only, and carry the actionable-only rule
 * (owner, 2026-12-15: "i only want actionable posts into discord").
 * Runs the real Codex translator into the real handleStreamEvent from bot.js
 * source (bot.js cannot be require()d: it logs a live bot into Discord).
 */
const { readFileSync } = require("fs");
const { join } = require("path");
const assert = require("assert");
const { createCodexTranslator } = require("../lib/runtime/codex");
const { withActionableOnly, ACTIONABLE_ONLY_INSTRUCTION } = require("../lib/actionable-only");
const { isNothingToReport } = require("../lib/nothing-to-report");

const SRC = readFileSync(join(__dirname, "..", "bot.js"), "utf8");
const start = SRC.indexOf("function handleStreamEvent(");
let i = SRC.indexOf("{", SRC.indexOf(")", start)), depth = 0;
for (; i < SRC.length; i++) { if (SRC[i] === "{") depth++; else if (SRC[i] === "}" && --depth === 0) break; }
const handle = new Function("REPLY_FINAL_TEXT_ONLY", "ATTACH_RE", "isSyntheticMessage", "joinText", `${SRC.slice(start, i + 1)}; return handleStreamEvent;`)(false, /\.(csv|pdf)$/i, require("../lib/non-reply").isSyntheticMessage, require("../lib/join-text").joinText);
const silent = { info() {}, debug() {}, warn() {}, error() {} };

function runCodex(codexEvents, finalTextOnly) {
  let turnText = "";
  const state = { getTurnText: () => turnText, setTurnText: (t) => { turnText = t; }, writtenFiles: [], toolCalls: 0, progress: null, finalTextOnly };
  const translate = createCodexTranslator();
  for (const e of codexEvents) for (const ev of translate(e)) handle(ev, silent, () => {}, state);
  return turnText;
}
const msg = (text) => ({ type: "item.completed", item: { type: "agent_message", text } });
const cmd = { type: "item.completed", item: { type: "command_execution", command: "ls" } };

// 1. Scheduled Codex run: text, tool, text posts only the last text.
assert.strictEqual(runCodex([msg("Checking the roadmap."), cmd, msg("Susan: rank one needs your review.")], true),
  "Susan: rank one needs your review.");

// 2. Without the flag the interim line leaks (what the scheduler did before).
assert.ok(runCodex([msg("Checking the roadmap."), cmd, msg("Done.")], false).includes("Checking the roadmap."));

// 3. The scheduler passes the flag and the instruction.
const call = /await runClaude\(withActionableOnly\(job\.prompt\)[^;]*\);/.exec(SRC);
assert.ok(call, "the scheduler must send withActionableOnly(job.prompt)");
assert.match(call[0], /ephemeral:\s*true/);
assert.match(call[0], /finalTextOnly:\s*true/);

// 4. The prompt carries the instruction; its reply token is the existing suppressed one.
const p = withActionableOnly("Do the daily check.");
assert.ok(p.startsWith("Do the daily check.") && p.endsWith(ACTIONABLE_ONLY_INSTRUCTION));
assert.match(p, /names? a named person|asks a named person to do something/);
const token = /reply with exactly: (.+)$/.exec(ACTIONABLE_ONLY_INSTRUCTION)[1];
assert.ok(isNothingToReport(token), "the instructed reply must be suppressed by isNothingToReport");

// 5. Tech Lead R1: commentary after the last tool, then the no-op token, sends nothing.
const noop = runCodex([cmd, msg("Check complete."), msg("nothing to report")], true);
assert.strictEqual(noop, "nothing to report");
assert.ok(isNothingToReport(noop), "a no-op run must be suppressed whole");
// ...and an actionable result after commentary posts only its final text.
assert.strictEqual(runCodex([cmd, msg("Check complete."), msg("Susan: review rank one.")], true), "Susan: review rank one.");

// 6. Interactive runs (no flag) still keep every message, joined as before.
assert.strictEqual(runCodex([msg("One."), msg("Two.")], false), "One.\n\nTwo.");

console.log("scheduled-actionable: 6 checks passed");
