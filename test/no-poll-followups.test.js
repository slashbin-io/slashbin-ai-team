// No chains, no polling prompt, no re-ask leak. Plain assertions, no framework.
const assert = require("assert");
const { execFileSync } = require("child_process");
const { mkdtempSync, readdirSync, readFileSync, mkdirSync, writeFileSync } = require("fs");
const { join } = require("path");
const { tmpdir } = require("os");
const { bookedByJob, readRequests } = require("../lib/schedule-requests");
const { joinText } = require("../lib/join-text");
const { commitmentCorrection } = require("../lib/unbacked-commitment");
const { isNothingToReport } = require("../lib/nothing-to-report");

const bot = readFileSync(join(__dirname, "..", "bot.js"), "utf8");
const CLI = join(__dirname, "..", "skill-pack", "bin", "schedule.mjs");
let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); } catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}
function cli(file, args, env) {
  try {
    return { ok: true, out: execFileSync("node", [CLI, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, BOT_SCHEDULES_FILE: file, BOT_CHANNEL_ID: "999", BOT_TIMEZONE: "UTC", ...env } }) };
  } catch (e) { return { ok: false, out: `${e.stdout || ""}${e.stderr || ""}` }; }
}
const requestCount = (file) => { try { return readdirSync(join(file, "..", "schedule-requests")).length; } catch { return 0; } };

console.log("\nA scheduled job's run books nothing");
check("a job run's wake is refused and leaves no request", () => {
  const f = join(mkdtempSync(join(tmpdir(), "np-")), "schedules.json");
  const r = cli(f, ["wake", "--in", "20m", "--prompt", "look again"], { BOT_SCHEDULED_RUN: "1" });
  assert.strictEqual(r.ok, false);
  assert.match(r.out, /never books another/);
  assert.strictEqual(requestCount(f), 0);
});
check("a job run's cron add is refused", () => {
  const f = join(mkdtempSync(join(tmpdir(), "np-")), "schedules.json");
  const r = cli(f, ["add", "--cron", "0 7 * * 1", "--prompt", "x", "--by", "t"], { BOT_SCHEDULED_RUN: "1" });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(requestCount(f), 0);
});
check("a person-triggered run still books a one-off", () => {
  const f = join(mkdtempSync(join(tmpdir(), "np-")), "schedules.json");
  const r = cli(f, ["wake", "--in", "20m", "--prompt", "look"], {});
  assert.strictEqual(r.ok, true, r.out);
  assert.strictEqual(requestCount(f), 1);
});
check("a request is attributed by its run's folder: a job run's add is refused, a person's is not, removes pass", () => {
  const add = { op: "add", job: { id: "a", prompt: "p", runAt: "2026-12-20T00:00:00Z", channel: "1" } };
  assert.strictEqual(bookedByJob(add, "job"), true);
  assert.strictEqual(bookedByJob(add, "person"), false);
  assert.strictEqual(bookedByJob({ op: "remove", id: "a" }, "job"), false);
});
check("overlap and hand-written: each run writes into its own folder, and a file with no known run is refused", () => {
  const f = join(mkdtempSync(join(tmpdir(), "np-")), "schedules.json");
  const jobDir = join(f, "..", "schedule-requests", "aaaaaaaaaaaaaaaa"), personDir = join(f, "..", "schedule-requests", "bbbbbbbbbbbbbbbb");
  // Both runs live at once; the job run writes by hand, with no stamp and none of schedule.mjs's checks.
  mkdirSync(jobDir, { recursive: true });
  writeFileSync(join(jobDir, "x.json"), JSON.stringify({ op: "add", job: { id: "h", prompt: "p", runAt: "2026-12-20T00:00:00Z", channel: "1" } }));
  assert.strictEqual(cli(f, ["wake", "--in", "20m", "--prompt", "look"], { BOT_SCHEDULE_REQUESTS_DIR: personDir }).ok, true);
  const read = (d) => readRequests(d).requests;
  assert.strictEqual(bookedByJob(read(jobDir)[0].request, "job"), true, "the hand-written add is the job run's, so it is refused");
  assert.strictEqual(bookedByJob(read(personDir)[0].request, "person"), false, "the overlapping person run's add stands");
  assert.strictEqual(readdirSync(join(f, "..", "schedule-requests")).length, 2);
});
check("bot.js reads requests only from a known run's folder; no end-of-run timing", () => {
  assert.ok(/runOrigins\.get\(e\.name\)/.test(bot) && /no known run wrote it/.test(bot));
  assert.ok(!/ranAsJob|inFlightRuns/.test(bot));
  assert.ok(/BOT_SCHEDULE_REQUESTS_DIR/.test(bot));
});
check("bot.js marks job runs and refuses with a warning", () => {
  assert.ok(/scheduledRun: true/.test(bot.slice(bot.indexOf("Firing wake job"))));
  assert.strictEqual((bot.match(/scheduledRun: true/g) || []).length, 2, "cron and wake both mark their run");
  assert.ok(/BOT_SCHEDULED_RUN/.test(bot));
  assert.ok(/log\.warn\([^;]*a scheduled job's run may not book another job/.test(bot));
});

console.log("\nThe prompt names the cause, not a watch");
check("promise rule rewritten", () => {
  assert.ok(!bot.includes("Book the follow-up with the scheduler in the SAME reply that promises it, and say the concrete fire time.\","));
  assert.ok(/name the step that will cause the change and who owns it/.test(bot));
  assert.ok(/A scheduled check never books another/.test(bot));
  assert.ok(/dies with the session/.test(bot));
});

console.log("\nThe re-ask does not leak");
check("the sentinel is the nothing-to-report convention", () => {
  assert.ok(isNothingToReport("nothing to report"));
  assert.ok(commitmentCorrection(["x"]).includes("exactly: nothing to report"));
});
check("bot.js posts the held answer when it stands and suppresses the sentinel", () => {
  const lib = require("fs").readFileSync(require("path").join(__dirname, "..", "lib", "commitment-reask.js"), "utf8");
  assert.ok(/isNothingToReport\(item\)\) return;/.test(lib));
  assert.ok(/for \(const item of heldItems\) enqueue\(item\)/.test(lib));
  assert.ok(/createReaskDelivery\(/.test(bot));
});
check("separate text blocks are separated", () => {
  assert.strictEqual(joinText("It is 21.8.", "Correction: x"), "It is 21.8.\n\nCorrection: x");
  assert.strictEqual(joinText("a\n", "b"), "a\nb");
  assert.strictEqual(joinText("", "b"), "b");
  assert.strictEqual(joinText("a", ""), "a");
  assert.ok(/joinText\(state\.getTurnText\(\), block\.text\)/.test(bot));
});

if (failures) { console.log(`${failures} failed`); process.exit(1); }
