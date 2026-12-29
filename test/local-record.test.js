/**
 * An install with no company record keeps the bot's keyed state on its own machine
 * (lib/local-record.js behind lib/schedule-store.js). Temporary folders only; the
 * network client is replaced by one that fails the test when it is called.
 */
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync } = require("fs");
const { spawnSync } = require("child_process");
const { join } = require("path");
const os = require("os");
const assert = require("assert");
const { LocalRecord, recordDir, recordProblem, keptSchedules } = require("../lib/local-record");
const { ScheduleStore } = require("../lib/schedule-store");
const { createChannelState } = require("../lib/channel-state");

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  ok   ${name}`); passed++; } catch (err) { console.log(`  FAIL ${name}\n       ${err.message}`); failed++; }
}
const quiet = { warn() {}, info() {}, error() {}, debug() {} };
const job = (id, extra = {}) => ({ id, channel: "111", cron: "0 9 * * *", prompt: `do ${id}`, ...extra });
const ids = (jobs) => jobs.map((j) => j.id);
const NO_NETWORK = () => { throw new Error("the network was used"); };
const VARS = ["COMPANY_RECORD_BASE_URL", "COMPANY_RECORD_READ_TOKEN", "SLASHBIN_STATE_SIGNING_KEY__TEAM_BOT"];

(async () => {
  console.log("\nLocal record — an install with no company record");
  const root = mkdtempSync(join(os.tmpdir(), "local-record-"));
  // Every record folder in this file, a child process's too, is under the temporary folder.
  process.env.XDG_STATE_HOME = join(root, "state-home");
  delete process.env.BOT_RECORD_DIR;
  let n = 0;
  const fresh = () => { const d = join(root, `s${n++}`); mkdirSync(d); return d; };
  const mk = (stateDir, over = {}) => new ScheduleStore({ env: {}, bot: "b", log: quiet, fetchImpl: NO_NETWORK, stateDir, ...over });
  const scheduleFile = (d) => join(recordDir(d), "schedules%2Fb.json");

  await check("none of the three settings: jobs are saved here and a restarted bot loads them", async () => {
    const d = fresh(), a = mk(d);
    assert.ok(a.configured);
    assert.strictEqual(a.where, recordDir(d));
    assert.strictEqual(await a.load(), true);
    a.mutate(null, (jobs) => [...jobs, job("standup")]);
    assert.strictEqual(await a.flush(), true);
    const b = mk(d);
    await b.load();
    assert.deepStrictEqual(ids(b.jobs()), ["standup"]);
    assert.strictEqual(statSync(scheduleFile(d)).mode & 0o777, 0o600);
    assert.strictEqual(statSync(recordDir(d)).mode & 0o777, 0o700);
  });

  await check("some but not all of the settings is refused, whichever is missing, and nothing is written here", async () => {
    for (let mask = 1; mask < 7; mask++) {
      const d = fresh(), env = {};
      VARS.forEach((v, i) => { if (mask & (1 << i)) env[v] = "x"; });
      const s = mk(d, { env });
      assert.strictEqual(s.configured, false);
      assert.strictEqual(await s.load(), false);
      assert.ok(!existsSync(recordDir(d)));
    }
  });

  await check("all three settings: the company record is used, never the local files", async () => {
    const d = fresh();
    const s = mk(d, { env: Object.fromEntries(VARS.map((v) => [v, "http://127.0.0.1:1"])) });
    assert.strictEqual(s.where, "company record");
    assert.strictEqual(await s.load(), false, "the stand-in network refuses");
    assert.ok(!existsSync(recordDir(d)));
  });

  await check("an older version's schedules file is imported once; later edits to it change nothing", async () => {
    const d = fresh(), legacyFile = join(d, "schedules.json"), warnings = [];
    writeFileSync(legacyFile, JSON.stringify([job("old-a"), job("old-b", { _lastRun: "k" })]));
    const a = mk(d, { log: { ...quiet, warn: (m) => warnings.push(m) } });
    assert.strictEqual(await a.load(null, { legacyFile }), true);
    assert.deepStrictEqual(a.jobs(), [job("old-a"), job("old-b", { _lastRun: "k" })]);
    assert.ok(warnings.some((w) => /imported 2 .*same state folder/.test(w)));
    a.mutate(null, () => []);
    await a.flush();
    const b = mk(d);
    await b.load(null, { legacyFile });
    assert.deepStrictEqual(b.jobs(), [], "deleted jobs came back from the old file");
    assert.strictEqual(JSON.parse(readFileSync(legacyFile, "utf8")).length, 2, "the old file is left alone");
  });

  await check("a damaged old schedules file is refused, and is imported once repaired", async () => {
    const d = fresh(), legacyFile = join(d, "schedules.json");
    writeFileSync(legacyFile, "[{");
    const s = mk(d);
    assert.strictEqual(await s.load(null, { legacyFile }), false);
    assert.strictEqual(s.isLoaded(), false);
    assert.ok(!existsSync(scheduleFile(d)));
    writeFileSync(legacyFile, JSON.stringify([job("back")]));
    assert.strictEqual(await s.load(null, { legacyFile }), true);
    assert.deepStrictEqual(ids(s.jobs()), ["back"]);
  });

  await check("an old file that is not a list of jobs is refused, not read as empty", async () => {
    for (const text of ["{}", "null", '{"jobs":"bad"}', '[null,1,"bad"]', "[[]]"]) {
      const d = fresh(), legacyFile = join(d, "schedules.json");
      writeFileSync(legacyFile, text);
      assert.strictEqual(await mk(d).load(null, { legacyFile }), false, text);
      assert.ok(!existsSync(scheduleFile(d)), text);
    }
    const d = fresh(), legacyFile = join(d, "schedules.json");
    writeFileSync(legacyFile, JSON.stringify({ jobs: [job("wrapped")] }));
    const s = mk(d);
    assert.strictEqual(await s.load(null, { legacyFile }), true);
    assert.deepStrictEqual(ids(s.jobs()), ["wrapped"]);
  });

  await check("an old file that turns up after the first start is never imported, for a new channel's list either", async () => {
    const d = fresh(), legacyFile = join(d, "schedules.json");
    const a = mk(d);
    assert.strictEqual(await a.load(null, { legacyFile }), true);
    await a.closeImport();
    writeFileSync(legacyFile, JSON.stringify([job("planted")]));
    const b = mk(d);
    for (const scope of [null, "222"]) {
      assert.strictEqual(await b.load(scope, { legacyFile }), true);
      assert.deepStrictEqual(b.jobs(scope), []);
    }
    const { ShardedRecord } = require("../lib/sharded-record");
    const open = async (legacy) => { const r = new ShardedRecord({ store: mk(d), bot: "b", name: "answers", buckets: 2, log: quiet, legacy }); assert.strictEqual(await r.open(), true); return r; };
    await open(() => null);
    assert.strictEqual((await open(() => ({ planted: 1 }))).map.size, 0);
  });

  await check("the record folder is outside the state folder, and one inside a run's folder is a problem", () => {
    const d = fresh(), work = fresh();
    assert.ok(!recordDir(d).startsWith(d));
    assert.notStrictEqual(recordDir(d), recordDir(work));
    assert.strictEqual(recordDir(d + "/"), recordDir(d));
    assert.strictEqual(recordDir(d, { XDG_STATE_HOME: "relative" }).startsWith(join(os.homedir(), ".local", "state")), true);
    assert.strictEqual(recordDir(d, { BOT_RECORD_DIR: "~/kept" }), join(os.homedir(), "kept"));
    assert.strictEqual(recordProblem(recordDir(d), [d, work, undefined]), null);
    assert.strictEqual(recordProblem(work + "-beside", [work]), null);
    symlinkSync(work, join(root, "alias"));
    for (const dir of [work, join(work, "deep", "er"), join(root, "alias", "x")]) assert.match(recordProblem(dir, [d, work]), /BOT_RECORD_DIR/);
  });

  await check("a bypass bot is told at start that its commands can change the records; a restricted or confined one is not", () => {
    const start = (extra) => { const d = fresh(), r = spawnSync(process.execPath, [join(__dirname, "..", "bot.js")], { cwd: d, encoding: "utf8", timeout: 30_000,
      env: { PATH: process.env.PATH, HOME: root, DISCORD_TOKEN: "x", BOT_STATE_DIR: d, CLAUDE_CWD: fresh(), BOT_RECORD_DIR: join(root, "kept-warn"), BOT_TIMEZONE: "UTC", BOT_REQUIRE_ALLOWLIST: "true", ...extra } }); return r.stdout + r.stderr; };
    const told = /a command run by this bot can change them/;
    const open = start({ BOT_PERMISSION_MODE: "bypass" });
    assert.match(open, told);
    assert.match(open, /ALLOWED_USERS is empty/, "warned, not refused: it reaches the next check");
    assert.doesNotMatch(start({}), told);
    const confined = start({ BOT_PERMISSION_MODE: "bypass", BOT_CONFINE: "true" });
    assert.match(confined, /Permission mode is bypass/);
    assert.doesNotMatch(confined, told);
  });

  await check("the bot refuses to start on a record folder a run can write, and passes that point on one it cannot", () => {
    const d = fresh(), work = fresh();
    const start = (dir) => spawnSync(process.execPath, [join(__dirname, "..", "bot.js")], { cwd: d, encoding: "utf8", timeout: 30_000,
      env: { PATH: process.env.PATH, HOME: root, DISCORD_TOKEN: "x", BOT_STATE_DIR: d, CLAUDE_CWD: work, BOT_RECORD_DIR: dir, BOT_TIMEZONE: "UTC", BOT_REQUIRE_ALLOWLIST: "true" } });
    const bad = start(join(work, "kept"));
    assert.strictEqual(bad.status, 78, bad.stdout + bad.stderr);
    assert.match(bad.stdout + bad.stderr, /set BOT_RECORD_DIR to a folder outside/);
    const good = start(join(root, "kept-outside"));
    assert.strictEqual(good.status, 78, "stops at the next check, the allowlist");
    assert.match(good.stdout + good.stderr, /ALLOWED_USERS is empty/);
    assert.doesNotMatch(good.stdout + good.stderr, /BOT_RECORD_DIR/);
  });

  await check("doctor fails a record folder a run can write, passes one it cannot, and says nothing with a company record", async () => {
    const { checkRecordDir } = await import("../scripts/lib/checks.mjs");
    const d = fresh(), work = fresh();
    const at = (dir, env = {}) => checkRecordDir(d, null, work, d, { BOT_RECORD_DIR: dir, ...env });
    assert.strictEqual(at(join(root, "kept-outside")).status, "pass");
    assert.strictEqual(at(join(work, "kept")).status, "fail");
    assert.strictEqual(at(join(d, "kept")).status, "fail");
    assert.strictEqual(at(join(work, "kept"), Object.fromEntries(VARS.map((v) => [v, "x"]))), null);
  });

  await check("a damaged kept file is refused, never overwritten", async () => {
    for (const text of ["", "{", "null", "[]", '{"version":0,"value":{}}', '{"version":2}']) {
      const d = fresh();
      mkdirSync(recordDir(d), { recursive: true });
      writeFileSync(scheduleFile(d), text);
      const s = mk(d);
      assert.strictEqual(await s.load(), false, text);
      await assert.rejects(new LocalRecord({ dir: recordDir(d) }).set("schedules/b", {}, 0), /unreadable file/);
      assert.strictEqual(readFileSync(scheduleFile(d), "utf8"), text);
      assert.deepStrictEqual(readdirSync(recordDir(d)), ["schedules%2Fb.json"], "a lock or temporary file was left");
    }
  });

  await check("a change another process saved meanwhile is kept", async () => {
    const d = fresh(), a = mk(d), b = mk(d);
    await a.load(); await b.load();
    a.mutate(null, (jobs) => [...jobs, job("from-a")]);
    await a.flush();
    b.mutate(null, (jobs) => [...jobs, job("from-b")]);
    assert.strictEqual(await b.flush(), true);
    assert.deepStrictEqual(ids(b.jobs()), ["from-a", "from-b"]);
  });

  await check("two processes writing one key at once lose no write", async () => {
    const d = fresh();
    const script = `
      const { LocalRecord } = require(${JSON.stringify(join(__dirname, "..", "lib", "local-record.js"))});
      const { spawn } = require("child_process");
      const add = async (tag) => { const r = new LocalRecord({ dir: ${JSON.stringify(recordDir(d))} });
        for (let i = 0; i < 40; i++) for (;;) { const row = await r.get("k"); const v = row?.value ?? []; if ((await r.set("k", [...v, tag + i], row?.version ?? 0)).ok) break; } };
      if (process.argv[1] === "child") add("c"); else { const c = spawn(process.execPath, ["-e", process.env.SCRIPT, "child"], { stdio: "inherit" }); add("p"); c.on("exit", (code) => { process.exitCode = code; }); }`;
    const r = spawnSync(process.execPath, ["-e", script], { env: { ...process.env, SCRIPT: script }, encoding: "utf8", timeout: 30_000 });
    assert.strictEqual(r.status, 0, r.stderr);
    const row = await new LocalRecord({ dir: recordDir(d) }).get("k");
    assert.strictEqual(new Set(row.value).size, 80);
    assert.strictEqual(row.version, 80);
  });

  await check("a lock left by a dead process is taken over; a live one is waited for, then reported", async () => {
    const d = fresh(), rec = new LocalRecord({ dir: recordDir(d), lockWaitMs: 60 });
    await rec.set("k", 1, 0);
    const lock = join(recordDir(d), "k.json.lock");
    writeFileSync(lock, "");
    await assert.rejects(rec.set("k", 2, 1), /locked/);
    assert.strictEqual((await rec.get("k")).value, 1);
    const old = Date.now() / 1000 - 60;
    utimesSync(lock, old, old);
    assert.strictEqual((await rec.set("k", 2, 1)).ok, true);
    assert.ok(!existsSync(lock));
  });

  await check("a key cannot name a file outside the folder", async () => {
    const d = fresh();
    await new LocalRecord({ dir: recordDir(d) }).set("../../escape/x", 1, 0);
    assert.deepStrictEqual(readdirSync(d), [], "something was written in the state folder");
    assert.strictEqual(readdirSync(recordDir(d)).length, 1);
  });

  await check("seen channels and checkpoints survive a restart, seeded once from the older files", async () => {
    const d = fresh(), seen = join(d, "seen-channels.json"), marks = join(d, ".checkpoints.json");
    writeFileSync(seen, JSON.stringify(["1"])); writeFileSync(marks, JSON.stringify({ 1: "100" }));
    const make = () => createChannelState({ bot: "b", log: quiet, store: mk(d), legacySeenFile: seen, legacyCheckpointFile: marks });
    const a = make();
    assert.ok(a.configured);
    assert.strictEqual(await a.loadMarks(), true);
    const kept = JSON.parse(readFileSync(join(recordDir(d), "state%2Fb%2Fcheckpoints.json"), "utf8"));
    assert.ok(JSON.stringify(kept.value).includes("100"));
    rmSync(marks);
    assert.strictEqual(await make().loadMarks(), true);
  });

  await check("doctor reads the list kept here: every channel folder's, this bot's only", async () => {
    const d = fresh(), rec = new LocalRecord({ dir: recordDir(d) });
    assert.strictEqual(keptSchedules(recordDir(d), "b"), null);
    await rec.set("schedules/b", { jobs: [job("one")] }, 0);
    await rec.set("schedules/b/222", { jobs: [job("two", { cron: "*/5 * * * *" })] }, 0);
    await rec.set("schedules/bb", { jobs: [job("other")] }, 0);
    assert.deepStrictEqual(ids(keptSchedules(recordDir(d), "b").jobs).sort(), ["one", "two"]);
    const { checkScheduleCadence } = await import("../scripts/lib/checks.mjs");
    assert.match(checkScheduleCadence(d, null, d, 1_800_000, "b").detail, /2 job/);
    writeFileSync(scheduleFile(d), "{");
    assert.match(checkScheduleCadence(d, null, d, 1_800_000, "b").detail, /could not be parsed/);
  });

  await check("the bot and summarize.js pass their state folder", () => {
    const read = (f) => readFileSync(join(__dirname, "..", f), "utf8");
    assert.match(read("bot.js"), /new ScheduleStore\(\{ bot: BOT_NAME, log, stateDir: STATE_DIR \}\)/);
    assert.match(read("bot.js"), /createChannelState\(\{ bot: BOT_NAME, log, stateDir: STATE_DIR,/);
    assert.match(read("bot.js"), /privateMemoryDeny\(\[RECORD_DIR\], \["Edit"\]\)/);
    assert.match(read("summarize.js"), /createChannelState\(\{[^}]*stateDir: STATE_DIR,/);
  });

  rmSync(root, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})();
