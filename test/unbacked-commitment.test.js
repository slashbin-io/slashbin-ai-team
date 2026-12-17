// A channel promise names a card, PR or running process, or the reply is held.
// Both directions matter: a missed promise reaches the owner; a flagged plain fact swallows an answer.

const assert = require("assert");
const { unbackedCommitments, commitmentCorrection } = require("../lib/unbacked-commitment");

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (err) { failures++; console.log(`  FAIL ${name}\n       ${err.message}`); }
}

const FLAG = [
  "The script is waiting to be merged; the card lands next.",
  "Building the upsell card now.",
  "The fix is in progress.",
  "ETA is tomorrow.",
  "I'll have it by 3pm.",
  "Next up is the sold-out card.",
];
const KEEP = [
  "PR #212 is waiting on merge.",
  "Not started: nothing is filed yet.",
  "The order total is $41.20.",
  "SLA-7239 is in progress.",
  "Running pid 4412 now.",
  "It will be done after the review.",
  "",
  null,
];

for (const s of FLAG) check(`flags: ${s}`, () => assert.ok(unbackedCommitments(s).length > 0));
for (const s of KEEP) check(`passes: ${s}`, () => assert.deepStrictEqual(unbackedCommitments(s), []));

check("mixed reply flags only the unbacked sentence", () => {
  const out = unbackedCommitments("PR #5 is waiting on merge. The card lands next.\nTotal is $4.10.");
  assert.deepStrictEqual(out, ["The card lands next."]);
});
check("one sentence with a fact and a backed promise passes", () => {
  assert.deepStrictEqual(unbackedCommitments("The total is $41.20 and PR #7 lands next."), []);
});
check("correction quotes the sentence, states the rule, stays bounded", () => {
  const c = commitmentCorrection(["The card lands next."]);
  assert.ok(c.includes("The card lands next.") && c.includes("not started"));
  assert.ok(commitmentCorrection(["x".repeat(5000)]).length < 2200);
});
check("bot.js holds and re-asks once", () => {
  const src = require("fs").readFileSync(require("path").join(__dirname, "..", "bot.js"), "utf8");
  assert.ok(/require\("\.\/lib\/unbacked-commitment"\)/.test(src));
  assert.ok(/unbackedCommitments\([^)]*\)[\s\S]{0,1500}?commitmentCorrection\(/.test(src));
  assert.ok(src.includes("nonReplyCorrection("));
});

if (failures) { console.log(`${failures} failed`); process.exit(1); }
