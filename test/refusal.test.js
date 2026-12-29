/**
 * Runner refusals (lib/refusal.js): out of tokens, over a usage limit,
 * rate-limited. The same signals as the Foreman's src/refusal.ts, with
 * Claude's as defaults and every one of them a setting.
 */
const assert = require("assert");
const { parseRunnerRefusal, detectRefusal, refusalReply, parseReset, DEFAULT_RULES, CLAUDE_REFUSAL_PATTERNS } = require("../lib/refusal");

let pass = 0, fail = 0;
function check(label, fn) {
  try { fn(); console.log(`  ok   ${label}`); pass++; }
  catch (e) { console.log(`  FAIL ${label}\n       ${e.message}`); fail++; }
}

// 2026-11-05 06:00 UTC is 00:00 in Chicago (CST, UTC-6).
const NOW = Date.parse("2026-11-05T06:00:00Z");
const RESULT_429 = JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: "API Error: Rate limited", session_id: "s" });
const BANNER = JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "You've hit your limit · resets 3am (America/Chicago)", session_id: "s" });

check("Claude's 429 result is a refusal, in the runner's own words", () => {
  const r = detectRefusal({ stdout: RESULT_429 }, DEFAULT_RULES, NOW);
  assert.deepStrictEqual(r, { reason: "API Error: Rate limited", resetAtMs: undefined });
});

check("Claude's usage-limit banner is a refusal, with the reset it states", () => {
  const r = detectRefusal({ stdout: BANNER }, DEFAULT_RULES, NOW);
  assert.strictEqual(r.reason, "You've hit your limit · resets 3am (America/Chicago)");
  assert.strictEqual(r.resetAtMs, Date.parse("2026-11-05T09:00:00Z"));
});

check("the banner in stderr, and with a curly apostrophe, is a refusal too", () => {
  assert.ok(detectRefusal({ stdout: "", stderr: "Error: You’ve hit your session limit" }));
});

check("an ordinary failure is not a refusal; nor is prose that only mentions a limit", () => {
  assert.strictEqual(detectRefusal({ stdout: JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "boom" }), stderr: "crashed", exitCode: 1 }), undefined);
  assert.strictEqual(detectRefusal({ stdout: "the session limit for uploads is 10MB" }), undefined);
});

check("a reset already past today is tomorrow's", () => {
  // 10:00 Chicago; "resets 3am" is 3am tomorrow.
  const now = Date.parse("2026-11-05T16:00:00Z");
  assert.strictEqual(parseReset("resets 3am (America/Chicago)", DEFAULT_RULES.resetPattern, now), Date.parse("2026-11-06T09:00:00Z"));
});

check("defaults are Claude's, the same patterns as the Foreman's", () => {
  const d = parseRunnerRefusal({});
  assert.deepStrictEqual(d.refusalPatterns, [...CLAUDE_REFUSAL_PATTERNS]);
  assert.deepStrictEqual(d.refusalExitCodes, []);
  assert.strictEqual(d.backoffMinutes, 15);
});

check("another runner is a settings change: its own patterns, exit codes, reset and back-off", () => {
  const rules = parseRunnerRefusal({
    RUNNER_REFUSAL_PATTERNS: JSON.stringify(["rate_limit_exceeded"]),
    RUNNER_REFUSAL_EXIT_CODES: "75, 99",
    RUNNER_RESET_PATTERN: String.raw`retry after (?<iso>\S+Z)`,
    RUNNER_REFUSAL_BACKOFF_MINUTES: "30",
  });
  const r = detectRefusal({ stdout: "error: rate_limit_exceeded; retry after 2026-11-05T07:00:00Z" }, rules, NOW);
  assert.strictEqual(r.resetAtMs, Date.parse("2026-11-05T07:00:00Z"));
  assert.strictEqual(detectRefusal({ stdout: BANNER }, rules, NOW), undefined, "Claude's banner is no longer this runner's refusal");
  assert.deepStrictEqual(detectRefusal({ stdout: "", exitCode: 75 }, rules, NOW), { reason: "exit 75", resetAtMs: undefined });
  assert.strictEqual(rules.backoffMinutes, 30);
});

check("a malformed setting is refused at load, naming it", () => {
  assert.throws(() => parseRunnerRefusal({ RUNNER_REFUSAL_PATTERNS: "not json" }), /RUNNER_REFUSAL_PATTERNS/);
  assert.throws(() => parseRunnerRefusal({ RUNNER_REFUSAL_PATTERNS: "[\"(unclosed\"]" }), /RUNNER_REFUSAL_PATTERNS.*not a valid regular expression/);
  assert.throws(() => parseRunnerRefusal({ RUNNER_REFUSAL_PATTERNS: "[]" }), /RUNNER_REFUSAL_PATTERNS/);
  assert.throws(() => parseRunnerRefusal({ RUNNER_REFUSAL_EXIT_CODES: "1,x" }), /RUNNER_REFUSAL_EXIT_CODES/);
  assert.throws(() => parseRunnerRefusal({ RUNNER_RESET_PATTERN: "(" }), /RUNNER_RESET_PATTERN/);
  assert.throws(() => parseRunnerRefusal({ RUNNER_REFUSAL_BACKOFF_MINUTES: "0" }), /RUNNER_REFUSAL_BACKOFF_MINUTES/);
});

// Policy blocks. Shapes: platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/handle-streaming-refusals
// and /build-with-claude/refusals-and-fallback; the CLI notice is the string in the installed 2.1.335 binary.
const STOP_REFUSAL = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Hello.." }], stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: "This request was declined because it could enable cyber harm." } } });
const STOP_DETAILS_NULL = JSON.stringify({ stop_details: { type: "refusal", category: null, explanation: null } });
const CLI_NOTICE = JSON.stringify({ type: "result", is_error: true, result: "This model's safeguards flagged this message. This sometimes happens with safe, normal conversations." });

check("a policy block is a refusal: stop_reason refusal, stop_details refusal, the CLI's safeguards notice", () => {
  for (const stdout of [STOP_REFUSAL, STOP_DETAILS_NULL, CLI_NOTICE, "Claude Opus 5.5\u2019s safeguards flagged this message."]) {
    assert.ok(detectRefusal({ stdout }, DEFAULT_RULES, NOW), stdout);
  }
  assert.ok(detectRefusal({ stdout: "", stderr: STOP_REFUSAL }, DEFAULT_RULES, NOW));
});

check("prose, escaped quotes and other stop reasons that merely mention refusal or policy are not refusals", () => {
  const quiet = [
    "The model refused the request; see our usage policy.",
    "refusal handling: set stop_reason to refusal when classifiers fire",
    JSON.stringify({ type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "I added a refusal test" }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: '{"stop_reason":"refusal"}' }] } }),
    JSON.stringify({ stop_details: null, stop_reason: "max_tokens" }),
    "Our safeguards flagged this message in the doc we are editing",
    "policy violation in the lint config",
  ];
  for (const stdout of quiet) assert.strictEqual(detectRefusal({ stdout }, DEFAULT_RULES, NOW), undefined, stdout);
});

// The policy_block kind: classified apart from account limits (table tests).
const { CLAUDE_POLICY_BLOCK_PATTERNS, CLAUDE_REFUSAL_PATTERNS: LIMIT_PATTERNS, createPolicyBlockCounter, parseRunnerRefusal: parseRules } = require("../lib/refusal");

check("each policy pattern maps to kind policy_block; account-limit controls stay unkinded", () => {
  for (const stdout of [STOP_REFUSAL, STOP_DETAILS_NULL, CLI_NOTICE, "Claude Opus 5.5\u2019s safeguards flagged this message."]) assert.strictEqual(detectRefusal({ stdout }, DEFAULT_RULES, NOW).kind, "policy_block", stdout);
  assert.strictEqual(detectRefusal({ stdout: "", stderr: STOP_REFUSAL }, DEFAULT_RULES, NOW).kind, "policy_block");
  for (const stdout of [JSON.stringify({ type: "result", is_error: true, api_error_status: 429 }), "You've hit your session limit \u00b7 resets 9am (America/Chicago)"]) assert.strictEqual(detectRefusal({ stdout }, DEFAULT_RULES, NOW).kind, undefined, stdout);
  assert.strictEqual(detectRefusal({ stdout: `${STOP_REFUSAL}\nYou've hit your session limit` }, DEFAULT_RULES, NOW).kind, undefined, "an account limit in the same tail wins");
  for (const p of CLAUDE_POLICY_BLOCK_PATTERNS) assert.ok(!LIMIT_PATTERNS.includes(p));
});

check("the burst threshold trips: 3 within 15 minutes across cards, not 3 spread wider, and it is config", () => {
  const c = createPolicyBlockCounter();
  assert.deepStrictEqual([c.record(NOW), c.record(NOW + 60_000), c.record(NOW + 120_000)], [false, false, true]);
  const spread = createPolicyBlockCounter();
  assert.deepStrictEqual([0, 1, 2, 3, 4].map((i) => spread.record(NOW + i * 10 * 60_000)), [false, false, false, false, false]);
  const rules = parseRules({ RUNNER_POLICY_BLOCK_THRESHOLD: "2", RUNNER_POLICY_BLOCK_WINDOW_MINUTES: "5" });
  assert.deepStrictEqual([rules.policyBlockThreshold, rules.policyBlockWindowMinutes], [2, 5]);
  assert.deepStrictEqual([parseRules({}).policyBlockThreshold, parseRules({}).policyBlockWindowMinutes], [3, 15]);
  assert.throws(() => parseRules({ RUNNER_POLICY_BLOCK_THRESHOLD: "0" }), /positive/);
});

check("a refused message is answered in plain words: the reset, no crash wording, not the runner's own text", () => {
  const refusal = detectRefusal({ stdout: BANNER }, DEFAULT_RULES, NOW);
  const said = refusalReply({ message: "Claude exited with code 1 after 8s", refusal, toolCalls: 0, producedText: true }, { timeZone: "America/Chicago" });
  assert.match(said, /usage limit/);
  assert.match(said, /Thu, Nov 5, 3:00\sAM CST/);
  assert.match(said, /send it again after that/);
  assert.doesNotMatch(said, /exited with code|\/fresh|already started|You've hit/);
});

check("a refusal with no stated reset says so; one that had run tools says to check what landed", () => {
  const said = refusalReply({ refusal: { reason: "API Error: Rate limited" }, toolCalls: 3 });
  assert.match(said, /don't have a time/);
  assert.match(said, /check what it finished/);
});

check("a policy block is not called a usage limit", () => {
  const said = refusalReply({ refusal: { kind: "policy_block", reason: "x" } });
  assert.match(said, /declined this request/);
  assert.doesNotMatch(said, /usage limit/);
});

check("bot.js posts it, and a refused resume keeps its session without the 'send /fresh' note", () => {
  const src = require("fs").readFileSync(require("path").join(__dirname, "..", "bot.js"), "utf8");
  assert.match(src, /msg\.reply\(err\.refusal \? refusalReply\(err, \{ timeZone: BOT_TIMEZONE \}\)/);
  const rethrow = src.indexOf("if (err?.refusal) throw err;");
  assert.ok(rethrow > -1 && rethrow < src.indexOf("If this keeps happening, send /fresh"));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
