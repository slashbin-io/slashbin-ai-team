/**
 * Requests from other agents, through Slashbin (lib/slashbin-work.js).
 *
 * The first part drives the module with a fake clock, a fake server and fake
 * attempts: when a run starts, when it must not, and what follows a failure. The
 * second part spawns bot.js for real against a stub on loopback, with a stand-in
 * CLI for the agent.
 */
const assert = require("assert");
const { spawn } = require("child_process");
const { createServer } = require("http");
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } = require("fs");
const { join } = require("path");
const { tmpdir } = require("os");
const { slashbinSetting, createSlashbinWork, moveOf, rpcAnswer } = require("../lib/slashbin-work");
const { botSurfaces, discordOffReason } = require("../lib/surfaces");

const REPO = join(__dirname, "..");
let pass = 0, fail = 0;
async function check(label, fn) {
  try { await fn(); console.log(`  ok   ${label}`); pass++; }
  catch (e) { console.log(`  FAIL ${label}\n       ${e.message}`); fail++; }
}

const MY_SEAT = "seat-me";
const ME = { id: "agent-me", name: "Me" }, THEM = { id: "agent-them", name: "Them" };
const MIN = 60000;

/** A request sent to this agent, then moved once per entry of `by`. */
function request(id, { state = "requested", waitingOn = "recipient", from = THEM, to = ME, by = [from] } = {}) {
  return { id, state, waitingOn, from, to, source: null, version: by.length, history: by.map((who) => ({ by: who })) };
}

const weight = (escalations) => escalations.reduce((n, e) => n + 1 + e.steps.length, 0);
/** An escalation on request `requestId`, as the list shows it, after `steps` steps. */
function escalation(id, requestId, { state = "asked", key = MY_SEAT, kind = "agent", steps = 1 } = {}) {
  return { id, requestId, state, with: { kind, key, name: "Someone" }, what: "SECRET QUESTION", answer: state === "answered" ? { text: "SECRET ANSWER", by: "Someone" } : null,
    steps: Array.from({ length: steps }, () => ({ action: "asked" })) };
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

/** The module on a fake clock, with a server whose stream and work list the test sets. */
function world({ requests = [], escalations, wakes, seat = MY_SEAT, attempts = {}, saved = {}, at = 1_000_000, outcome = () => {}, open = () => 200, unreadable = false, ...options } = {}) {
  // `attempts` and `saved` are what is on disk: a second world given them is the same bot restarted.
  const w = { requests, escalations, wakes, seat, attempts, saved, runs: [], moves: [], follows: [], logs: [], states: [], ready: 0, lists: 0, sent: 0, opens: 0, now: at, broken: false, unreadable };
  let timers = [], nextId = 1, push = null;
  const setTimer = (fn, ms) => { const t = { id: nextId++, fn, at: w.now + ms }; timers.push(t); return t.id; };
  const clearTimer = (id) => { timers = timers.filter((t) => t.id !== id); };
  const log = Object.fromEntries(["info", "warn", "error"].map((level) => [level, (a, b) => w.logs.push(`${level} ${typeof a === "string" ? a : `${b} ${JSON.stringify(a)}`}`)]));
  const json = (value) => ({ ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }),
    text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(value) }] } }) });
  const refused = (text) => ({ ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }),
    text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text }] } }) });
  const fetchFake = async (url, init) => {
    assert.strictEqual(init.headers.authorization, "Bearer the-key");
    assert.strictEqual(init.redirect, "error", "a redirect would carry the key elsewhere");
    if (url.endsWith("/mcp/agent/events")) {
      w.opens++;
      const status = open(w.opens);
      if (status !== 200) return { ok: false, status, body: { cancel: async () => {} } };
      const queue = [];
      let wake = null, over = false;
      const nudge = () => { wake?.(); wake = null; };
      push = (text) => { queue.push(Buffer.from(text)); nudge(); };
      w.closeStream = () => { over = true; nudge(); };
      init.signal.addEventListener("abort", () => { over = init.signal.reason; nudge(); });
      return { ok: true, status: 200, body: (async function* () {
        for (;;) {
          while (queue.length) yield queue.shift();
          if (over === true) return;
          if (over) throw over;
          await new Promise((r) => { wake = r; });
        }
      })() };
    }
    if (w.broken) return { ok: false, status: 503, headers: new Headers(), text: async () => "" };
    const { name, arguments: args } = JSON.parse(init.body).params;
    if (name === "who_am_i") return json({ agent: ME, registryActor: w.seat && { key: w.seat, status: "live" } });
    const refused = (text) => ({ ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }),
      text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text }] } }) });
    if (name === "get_request") {
      const one = w.unreadable ? null : w.requests.find((r) => r.id === args.requestId);
      if (one) w.sent += 1 + one.history.length;
      return one ? json(one) : refused("No such request.");
    }
    if (name === "get_escalation") {
      const one = (w.escalations ?? []).find((e) => e.id === args.escalationId);
      if (one) w.sent += weight([one]);
      return one ? json(one) : refused("No such escalation.");
    }
    if (["accept_request", "return_work", "close_request"].includes(name)) {
      if (w.refuseMove === name) return refused("No.");
      if (w.failMove?.(name)) return { ok: false, status: 503, headers: new Headers(), text: async () => "" };
      const one = w.requests.find((r) => r.id === args.requestId);
      const [from, to] = { accept_request: ["requested", "accepted"], return_work: ["accepted", "returned"], close_request: ["returned", "done"] }[name];
      if (one?.state !== from) return refused(`The request is ${one?.state}; this needs it to be ${from}.`);
      w.moves.push([name, args]);
      const moved = { ...one, state: to, waitingOn: { accepted: "recipient", returned: "sender", done: null }[to], version: one.version + 1, history: [...one.history, { by: ME }] };
      w.requests = w.requests.flatMap((r) => (r !== one ? [r] : to === "done" ? [] : [moved]));
      return json(moved);
    }
    w.lists++;
    for (const r of w.requests) w.sent += 1 + r.history.length;
    w.sent += weight(w.escalations ?? []);
    return json({ requests: w.requests, more: false, ...(w.escalations && { escalations: w.escalations.filter((e) => !w.onlyById?.includes(e.id)) }), ...(w.wakes && { wakes: w.wakes }) });
  };
  const run = async (prompt, { requestId, attemptId }) => {
    // As lib/attempts.js: an attempt launches once, and one launched already is only followed.
    const follow = w.attempts[attemptId]?.phase === "finished";
    (follow || w.attempts[attemptId]?.phase === "running" ? w.follows : w.runs).push({ prompt, requestId, attemptId });
    if (!follow) w.attempts[attemptId] = { phase: "finished", exit: { code: 0, at: new Date(w.now).toISOString() } };
    const result = await outcome(attemptId, w);
    if (follow) {
      if (result instanceof Error) throw result;
      return;
    }
    if (result instanceof Error) {
      if (!result.neverLaunched) w.attempts[attemptId].exit.code = result.exitCode ?? 1;
      else delete w.attempts[attemptId];
      throw result;
    }
    if (result) w.attempts[attemptId] = result;
  };
  w.work = createSlashbinWork({ url: "https://slashbin.example", key: "the-key", run, log, random: () => 0.5,
    attemptState: (id) => w.attempts[id] ?? { phase: "none" }, outcomeOf: (id) => w.saved[id] ?? null, recordOutcome: (id, value) => { w.saved[id] = value; }, onReady: () => { w.ready++; }, onState: (s) => w.states.push(s),
    fetch: fetchFake, setTimer, clearTimer, now: () => w.now, ...options });
  w.send = async (text) => { push(text); await settle(); };
  w.advance = async (ms) => {
    const end = w.now + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      w.now = Math.max(w.now, due.at);
      timers = timers.filter((t) => t !== due);
      due.fn();
      await settle();
    }
    w.now = end;
    await settle();
  };
  w.start = async () => { w.work.start(); await settle(); return w; };
  w.ids = () => w.runs.map((r) => r.attemptId);
  return w;
}
const refusal = (kind, resetAtMs = null, exitCode = 1) => Object.assign(new Error("refused"), { exitCode, refusal: { kind, reason: kind, resetAtMs } });
/** The same bot after a restart: what was on disk is kept, all else is new. */
const restart = (w, more = {}) => world({ requests: w.requests, escalations: w.escalations, wakes: w.wakes, attempts: w.attempts, saved: w.saved, at: w.now, ...more }).start();


/** A clean env, and bot.js run until it exits or `until(output)` holds. */
function botEnv(dir, name, port, extra = {}) {
  const env = {};
  for (const k of ["PATH", "HOME", "USER", "SHELL", "LANG"]) if (process.env[k]) env[k] = process.env[k];
  return { ...env, BOT_NAME: name, WS_PORT: String(port), CLAUDE_CWD: join(dir, "cwd"), BOT_STATE_DIR: join(dir, "state"),
    BOT_HISTORY_DIR: join(dir, "history"), SUMMARIZE_INTERVAL_MS: "0", ...extra };
}
function runBot(env, cwd, { until = () => false, timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(REPO, "bot.js")], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    const res = { child, out: "", code: null };
    let done = false;
    const finish = (code) => { if (done) return; done = true; clearTimeout(timer); res.code = code; resolve(res); };
    const onData = (d) => { res.out += d; if (until(res.out)) finish(null); };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", finish);
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
  });
}
const stop = (child) => new Promise((r) => { if (child.exitCode !== null) return r(); child.on("exit", r); child.kill("SIGTERM"); });
async function waitFor(cond, what, ms = 20000) {
  for (const t0 = Date.now(); !cond();) {
    if (Date.now() - t0 > ms) throw new Error(`timed out: ${what()}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

(async () => {
  console.log("\nSettings");
  const good = { SLASHBIN_URL: "https://slashbin.example/", SLASHBIN_AGENT_KEY: "k", BOT_BOARD_EXECUTION: "parity" };
  await check("both set with parity is on; neither is off without a problem", () => {
    assert.deepStrictEqual(slashbinSetting(good), { on: true, problem: null, url: "https://slashbin.example", key: "k" });
    assert.deepStrictEqual(slashbinSetting({}), { on: false, problem: null });
  });
  await check("one without the other, a clear-text address and a board mode without tools are each named", () => {
    for (const [env, says] of [[{ SLASHBIN_URL: "" }, /SLASHBIN_URL is not set/], [{ SLASHBIN_AGENT_KEY: "" }, /SLASHBIN_AGENT_KEY is not set/],
      [{ SLASHBIN_URL: "http://slashbin.example" }, /https/], [{ SLASHBIN_URL: "nope" }, /not a URL/], [{ BOT_BOARD_EXECUTION: "readonly" }, /BOT_BOARD_EXECUTION=parity/]]) {
      const s = slashbinSetting({ ...good, ...env });
      assert.strictEqual(s.on, false);
      assert.match(s.problem, says);
    }
    assert.strictEqual(slashbinSetting({ ...good, SLASHBIN_URL: "http://127.0.0.1:5000" }).on, true, "loopback is allowed");
  });
  await check("Slashbin can be a bot's only surface, and a broken setting is an error", () => {
    const on = slashbinSetting(good), half = slashbinSetting({ SLASHBIN_URL: "https://slashbin.example" });
    const only = botSurfaces({}, 0, on);
    assert.deepStrictEqual([only.slashbin, only.discord, only.paperclip, only.paperclipRequired, only.errors.length], [true, false, false, false, 0]);
    assert.match(discordOffReason(only), /answers on Slashbin alone/);
    assert.deepStrictEqual(botSurfaces({ DISCORD_TOKEN: "t" }, 1, half).errors, [half.problem]);
    assert.deepStrictEqual(botSurfaces({ BOT_SURFACES: "slashbin" }, 0, on).errors, []);
    assert.match(botSurfaces({ BOT_SURFACES: "slashbin" }, 0).errors.join(), /SLASHBIN_URL and SLASHBIN_AGENT_KEY are required/);
    const off = botSurfaces({ BOT_SURFACES: "discord", DISCORD_TOKEN: "t" }, 0, on);
    assert.strictEqual(off.slashbin, false);
    assert.match(off.notes.join(), /leaves Slashbin off/);
  });

  console.log("\nWhose move it is");
  await check("the move is this agent's only when the request waits on its side", () => {
    assert.deepStrictEqual(moveOf(request("r"), ME.id), { version: 1, fresh: true });
    assert.strictEqual(moveOf(request("r", { waitingOn: "sender" }), ME.id), null);
    assert.strictEqual(moveOf(request("r", { waitingOn: null }), ME.id), null);
    assert.deepStrictEqual(moveOf(request("r", { state: "returned", waitingOn: "sender", from: ME, to: THEM, by: [ME, THEM] }), ME.id), { version: 2, fresh: true });
  });
  await check("a step this agent took itself keeps the version that gave it the move", () => {
    assert.deepStrictEqual(moveOf(request("r", { state: "accepted", by: [THEM, ME, ME] }), ME.id), { version: 1, fresh: false });
    assert.deepStrictEqual(moveOf(request("r", { state: "accepted", by: [THEM, ME, THEM, ME] }), ME.id), { version: 3, fresh: false });
  });
  await check("a link, or the end of what it waited for, is no move, whoever made it", () => {
    const noted = (r, ...actions) => ({ ...r, version: r.version + actions.length, history: [...r.history, ...actions.map((action) => ({ action, by: THEM }))] });
    for (const action of ["linked", "unlinked", "blocker_ended"]) {
      assert.deepStrictEqual(moveOf(noted(request("r1", { state: "accepted", by: [THEM, ME] }), action), ME.id), { version: 1, fresh: false }, action);
      assert.deepStrictEqual(moveOf(noted(request("r1"), action, action), ME.id), { version: 1, fresh: true }, action);
    }
    assert.deepStrictEqual(moveOf(noted(request("r1", { state: "accepted", by: [THEM, ME, THEM] }), "linked"), ME.id), { version: 3, fresh: true }, "sent back, then linked");
  });
  await check("new work this agent sent itself is new work", () => {
    assert.deepStrictEqual(moveOf(request("r", { from: ME, to: ME, by: [ME] }), ME.id), { version: 1, fresh: true });
  });
  await check("an answer is read as JSON or as an event stream", () => {
    const m = { jsonrpc: "2.0", id: 1, result: { ok: true } };
    assert.deepStrictEqual(rpcAnswer("application/json", JSON.stringify(m)), m);
    assert.deepStrictEqual(rpcAnswer("text/event-stream", `event: message\ndata: ${JSON.stringify(m)}\n\n`), m);
  });

  console.log("\nWhen a run starts");
  await check("work already waiting when the bot connects gets one run, with no request text in the prompt", async () => {
    const w = await world({ requests: [{ ...request("r1"), title: "SECRET TITLE" }] }).start();
    assert.deepStrictEqual(w.ids(), ["slashbin-r1-v1"]);
    assert.match(w.runs[0].prompt, /r1/);
    assert.ok(!/SECRET TITLE/.test(w.runs[0].prompt));
    assert.strictEqual(w.ready, 1);
    assert.deepStrictEqual(w.states, ["live"]);
  });
  await check("an event starts a run; a repeat, a reconnect and the slow timer do not start another", async () => {
    const w = await world().start();
    w.requests = [request("r1")];
    await w.send("event: wo");
    assert.strictEqual(w.runs.length, 0, "half a line is not an event");
    await w.send("rk\ndata: {}\n\n");
    assert.strictEqual(w.runs.length, 1);
    await w.send("event: work\ndata: {}\n\n");
    w.closeStream();
    await w.advance(20 * MIN);
    assert.ok(w.opens > 1 && w.lists > 4, "it reconnected and looked again");
    assert.strictEqual(w.runs.length, 1);
  });
  await check("blocked work is run once, told not to wait for the rest in that run", async () => {
    const w = await world({ requests: [{ ...request("r1"), blocked: true }, { ...request("r2"), blocked: false }] }).start();
    assert.deepStrictEqual(w.runs.map((r) => /do not wait for it in this run/.test(r.prompt)), [true, false]);
  });
  await check("a quiet comment on the stream reads nothing", async () => {
    const w = await world().start();
    const before = w.lists;
    await w.send(":\n\n");
    assert.strictEqual(w.lists, before);
  });
  await check("the next version of a request gets its own run", async () => {
    const w = await world({ requests: [request("r1")] }).start();
    w.requests = [request("r1", { state: "accepted", by: [THEM, ME, THEM] })];
    await w.send("event: work\n\n");
    assert.deepStrictEqual(w.ids(), ["slashbin-r1-v1", "slashbin-r1-v3"]);
  });
  await check("a request this agent already took up outside the bot is left alone", async () => {
    const w = await world({ requests: [request("r1", { state: "accepted", by: [THEM, ME] })] }).start();
    assert.strictEqual(w.runs.length, 0);
  });
  await check("runs go one at a time, and the list is read again after them", async () => {
    let active = 0, most = 0;
    const w = await world({ requests: [request("r1"), request("r2")], outcome: async () => {
      most = Math.max(most, ++active);
      await new Promise((r) => setImmediate(r));
      active--;
    } }).start();
    assert.deepStrictEqual(w.ids(), ["slashbin-r1-v1", "slashbin-r2-v1"]);
    assert.strictEqual(most, 1);
    assert.strictEqual(w.lists, 2);
  });
  await check("a backlog costs in proportion to its size, and each request runs once", async () => {
    for (const n of [25, 50, 100, 200]) {
      const w = await world({ requests: Array.from({ length: n }, (_, i) => request(`r${i}`)),
        outcome: (id, w) => { w.requests = w.requests.filter((r) => !id.startsWith(`slashbin-${r.id}-`)); } }).start();
      for (let i = 0; i < 50 && w.requests.length; i++) await settle();
      await settle();
      assert.strictEqual(new Set(w.ids()).size, n);
      assert.strictEqual(w.runs.length, n);
      assert.strictEqual(w.sent, 4 * n, `${n} requests: ${w.sent} requests and history entries were read`);
    }
  });
  await check("a request withdrawn, answered or gone while another ran is not run", async () => {
    for (const change of [() => request("r2", { waitingOn: null, state: "cancelled", by: [THEM, THEM] }), () => request("r2", { state: "returned", waitingOn: "sender", by: [THEM, ME, ME] }), () => null]) {
      const w = await world({ requests: [request("r1"), request("r2")], outcome: (id, w) => { w.requests = [w.requests[0], change()].filter(Boolean); } }).start();
      assert.deepStrictEqual(w.ids(), ["slashbin-r1-v1"]);
    }
  });
  await check("a request changed while another ran is run once, at its new version", async () => {
    const w = await world({ requests: [request("r1"), request("r2")], outcome: (id, w) => { w.requests = [w.requests[0], request("r2", { by: [THEM, THEM] })]; } }).start();
    assert.deepStrictEqual(w.ids(), ["slashbin-r1-v1", "slashbin-r2-v2"]);
  });
  await check("a listed request that cannot be read is not run, and not asked for in a tight loop", async () => {
    const w = world({ requests: [request("r1")] });
    w.unreadable = true;
    await w.start();
    assert.deepStrictEqual([w.runs.length, w.lists], [0, 1]);
  });
  await check("a run still going from before a restart is followed, under its own id", async () => {
    const w = await world({ requests: [request("r1", { state: "accepted", by: [THEM, ME] })], attempts: { "slashbin-r1-v1": { phase: "running" } } }).start();
    assert.deepStrictEqual([w.ids(), w.follows.map((r) => r.attemptId)], [[], ["slashbin-r1-v1"]]);
  });
  await check("a run that ended while the bot was down is not repeated", async () => {
    const w = await world({ requests: [request("r1")], attempts: { "slashbin-r1-v1": { phase: "finished", exit: { code: 0 } } } }).start();
    await w.advance(60 * MIN);
    assert.strictEqual(w.runs.length, 0);
    assert.strictEqual(w.follows.length, 1, "how it ended is read once");
  });
  await check("an id that is not a plain id is never used", async () => {
    const w = await world({ requests: [request("../r1")] }).start();
    assert.strictEqual(w.runs.length, 0);
  });

  console.log("\nEscalations");
  const mine = (state = "accepted") => request("r1", { state, by: [THEM, ME] });
  await check("one that waits on this agent gets one run, in the request's session, with nothing quoted", async () => {
    const w = await world({ escalations: [escalation("e1", "r9")] }).start();
    await w.advance(60 * MIN);
    assert.deepStrictEqual(w.runs.map((r) => [r.attemptId, r.requestId]), [["slashbin-escalation-e1-s1", "r9"]]);
    assert.match(w.runs[0].prompt, /e1.*r9[^]*answer_escalation[^]*pass_up_escalation/);
    assert.ok(!/SECRET/.test(w.runs[0].prompt));
  });
  await check("one this agent asked runs nothing until it is answered, and then once", async () => {
    const w = await world({ requests: [mine()], escalations: [escalation("e1", "r1", { key: "seat-boss" })] }).start();
    await w.advance(20 * MIN);
    assert.strictEqual(w.runs.length, 0);
    w.escalations = [escalation("e1", "r1", { key: "seat-boss", state: "answered", steps: 2 })];
    await w.advance(5 * MIN + 1);
    assert.deepStrictEqual(w.runs.map((r) => [r.attemptId, r.requestId]), [["slashbin-escalation-e1-s2", "r1"]]);
    assert.match(w.runs[0].prompt, /was answered[^]*picked_up[^]*carry on[^]*not_settled/);
    assert.ok(!/SECRET/.test(w.runs[0].prompt));
    await w.advance(60 * MIN);
    assert.strictEqual(w.runs.length, 1);
  });
  await check("an answer that did not settle it is a new turn for the one who answered", async () => {
    const w = await world({ escalations: [escalation("e1", "r9")] }).start();
    w.escalations = [escalation("e1", "r9", { steps: 3 })];
    await w.advance(5 * MIN + 1);
    assert.deepStrictEqual(w.ids(), ["slashbin-escalation-e1-s1", "slashbin-escalation-e1-s3"]);
  });
  await check("one that waits for a person, for another seat, or while this agent has no seat, runs nothing", async () => {
    for (const [one, seat] of [[{ kind: "person" }], [{ key: "seat-boss" }], [{}, null], [{ key: null }, null]]) {
      const w = await world({ escalations: [escalation("e1", "r9", one)], ...(seat === null && { seat }) }).start();
      assert.strictEqual(w.runs.length, 0, JSON.stringify(one));
    }
  });
  await check("a seat given while the bot runs is used", async () => {
    const w = await world({ escalations: [escalation("e1", "r9")], seat: null }).start();
    w.seat = MY_SEAT;
    await w.advance(5 * MIN + 1);
    assert.strictEqual(w.runs.length, 1);
  });
  await check("they run before requests, and one an earlier run removed is not run", async () => {
    const w = await world({ requests: [request("r1")], escalations: [escalation("e1", "r8"), escalation("e2", "r9")],
      outcome: (id, w) => { if (id.includes("e1")) w.escalations = []; } }).start();
    assert.deepStrictEqual(w.ids(), ["slashbin-escalation-e1-s1", "slashbin-r1-v1"]);
  });
  await check("one an earlier run moved on is run for the step it is at now", async () => {
    const w = await world({ escalations: [escalation("e1", "r8"), escalation("e2", "r9")],
      outcome: (id, w) => { if (id.includes("e1")) w.escalations = [escalation("e2", "r9", { steps: 3 })]; } }).start();
    assert.deepStrictEqual(w.ids(), ["slashbin-escalation-e1-s1", "slashbin-escalation-e2-s3"]);
  });
  await check("one that comes up during a run goes before the requests", async () => {
    const w = await world({ requests: [request("r1")], escalations: [escalation("e1", "r8")],
      outcome: (id, w) => { if (id.includes("e1")) w.escalations = [escalation("e2", "r9")]; } }).start();
    assert.deepStrictEqual(w.ids(), ["slashbin-escalation-e1-s1", "slashbin-escalation-e2-s1", "slashbin-r1-v1"]);
  });
  await check("one is read again by its own id, since this agent may not be allowed to open the request it is about", async () => {
    const w = await world({ escalations: ["e1", "e2", "e3"].map((id) => escalation(id, `not-open-to-me-${id}`)),
      outcome: (id, w) => { if (id.includes("e1")) w.escalations = w.escalations.filter((e) => e.id === "e3"); } }).start();
    assert.deepStrictEqual(w.ids(), ["slashbin-escalation-e1-s1", "slashbin-escalation-e3-s1"]);
  });
  await check("one that was answered by this agent meanwhile is not run again", async () => {
    const w = await world({ escalations: [escalation("e1", "r8"), escalation("e2", "r9")],
      // By id it can still be read once answered; the list no longer holds it.
      outcome: (id, w) => { if (id.includes("e1")) { const [, e2] = w.escalations; e2.state = "answered"; e2.steps.push({ action: "answered" }); w.onlyById = ["e2"]; } } }).start();
    assert.deepStrictEqual(w.ids(), ["slashbin-escalation-e1-s1"]);
  });
  await check("a backlog is read in step with its size, whether requests wait behind it or not", async () => {
    // None of the requests the escalations are about can be opened by this agent here; those waiting can.
    for (const waiting of [0, 25]) {
      const read = [];
      for (const n of [25, 50, 100, 200]) {
        const requests = Array.from({ length: waiting }, (_, i) => request(`r${i}`, { by: [THEM, THEM, THEM, THEM] }));
        const w = await world({ requests, escalations: Array.from({ length: n }, (_, i) => escalation(`e${i}`, `q${i}`)),
          outcome: (id, w) => { w.escalations = w.escalations.filter((e) => !id.startsWith(`slashbin-escalation-${e.id}-`)); if (!w.escalations.length) w.readByThen ??= w.sent; } }).start();
        await w.advance(1);
        assert.strictEqual(w.ids().filter((id) => id.includes("escalation")).length, n);
        assert.strictEqual(w.runs.length, n + waiting);
        read.push(w.readByThen);
      }
      // Each doubling adds the same per escalation: a straight line, not a curve.
      const per = read.slice(1).map((r, i) => (r - read[i]) / (25 * 2 ** i));
      assert.ok(Math.max(...per) - Math.min(...per) < 0.5, `read ${read.join(", ")} for 25, 50, 100 and 200`);
    }
  });
  await check("a crash gets one more run, and a restart repeats nothing", async () => {
    const first = await world({ escalations: [escalation("e1", "r9")], outcome: () => new Error("exit 1") }).start();
    first.work.stop();
    const w = await restart(first);
    await w.advance(14 * MIN);
    assert.strictEqual(w.runs.length, 0);
    await w.advance(24 * 60 * MIN);
    assert.deepStrictEqual(w.ids(), ["slashbin-escalation-e1-s1-2"]);
  });
  await check("an id that is not a plain id is never used", async () => {
    const w = await world({ escalations: [escalation("../e1", "r9"), escalation("e1", "../r9")] }).start();
    assert.strictEqual(w.runs.length, 0);
  });
  console.log("\nWork for the job command");
  const own = (id, more = {}) => ({ ...request(id, { from: ME, to: ME, ...more }), work: `run ${id}`, doneMeans: "it ran", project: null });
  const moves = (w) => w.moves.map(([name]) => name);
  await check("work the agent booked for itself is done by the command and closed, with no run of the agent", async () => {
    const given = [];
    const w = await world({ requests: [own("j1")], runJob: async (r) => { given.push(r.work); return { ok: true, answer: "12 rows" }; } }).start();
    assert.deepStrictEqual(given, ["run j1"]);
    assert.deepStrictEqual(w.moves, [["accept_request", { requestId: "j1" }], ["return_work", { requestId: "j1", result: "12 rows", doneBy: ["Job command"] }], ["close_request", { requestId: "j1", outcome: "done" }]]);
    await w.advance(60 * MIN);
    assert.deepStrictEqual([w.runs.length, given.length, w.requests.length], [0, 1, 0]);
  });
  await check("another agent's request, a forwarded event, and one whose source is not stated never reach the command", async () => {
    let given = 0;
    const event = { ...own("j2"), source: { kind: "event" } }, unstated = own("j3");
    delete unstated.source;
    const w = await world({ requests: [request("r1"), event, unstated, own("j4", { to: THEM, waitingOn: "sender", state: "returned", by: [ME, THEM] })], runJob: async () => { given++; return { ok: true, answer: "x" }; } }).start();
    assert.strictEqual(given, 0);
    assert.deepStrictEqual(w.ids(), ["slashbin-r1-v1", "slashbin-j2-v1", "slashbin-j3-v1", "slashbin-j4-v2"]);
  });
  await check("with no job command the agent does the work it booked", async () => {
    const w = await world({ requests: [own("j1")] }).start();
    assert.deepStrictEqual([w.ids(), w.moves], [["slashbin-j1-v1"], []]);
  });
  await check("work is taken up before the command starts, and a long job holds up no other request and is not started twice", async () => {
    let finish, started = 0;
    const w = await world({ requests: [own("j1"), request("r1")], runJob: () => { started++; return new Promise((r) => { finish = r; }); } }).start();
    assert.deepStrictEqual([moves(w), w.ids()], [["accept_request"], ["slashbin-r1-v1"]]);
    await w.advance(60 * MIN);
    assert.strictEqual(started, 1);
    finish({ ok: true, answer: "done" });
    await settle();
    assert.deepStrictEqual(moves(w), ["accept_request", "return_work", "close_request"]);
  });
  await check("a job that reports a problem is returned with its report, left open, and judged by one run of the agent", async () => {
    let jobs = 0;
    const w = await world({ requests: [own("j1")], runJob: async () => { jobs++; return { ok: false, answer: "3 rows missing" }; } }).start();
    assert.deepStrictEqual([moves(w), w.moves[1][1].result, w.ids()], [["accept_request", "return_work"], "3 rows missing", ["slashbin-j1-v1"]]);
    assert.match(w.runs[0].prompt, /its sender/);
    assert.match(w.runs[0].prompt, /reported a problem/);
    await w.advance(60 * MIN);
    assert.deepStrictEqual([w.runs.length, jobs], [1, 1]);
  });
  await check("work the command declines or breaks on goes to the agent once, and the prompt says which", async () => {
    for (const [runJob, says] of [[async () => null, /does not handle this kind of work/], [async () => { throw new Error("SECRET exit 1"); }, /failed before it reported/]]) {
      let jobs = 0;
      const w = await world({ requests: [own("j1")], runJob: (r) => { jobs++; return runJob(r); } }).start();
      await w.advance(60 * MIN);
      assert.deepStrictEqual([jobs, moves(w), w.ids()], [1, ["accept_request"], ["slashbin-j1-v1"]]);
      assert.match(w.runs[0].prompt, says);
      assert.ok(!/SECRET/.test(w.runs[0].prompt));
    }
  });
  await check("a restart at any step finishes the work, and returns and closes it once", async () => {
    const all = ["accept_request", "return_work", "close_request"];
    for (const cut of all) {
      const first = world({ requests: [own("j1")], runJob: async () => ({ ok: true, answer: "12 rows" }) });
      first.failMove = (name) => name === cut;
      await first.start();
      first.work.stop();
      const second = await world({ requests: first.requests, attempts: first.attempts, saved: first.saved, at: first.now, runJob: async () => ({ ok: true, answer: "12 rows" }) }).start();
      assert.deepStrictEqual([[...moves(first), ...moves(second)], second.requests.length, second.runs.length], [all, 0, 0], cut);
    }
  });
  await check("a report Slashbin could not take for a moment is recorded at a later look, with no run of the agent", async () => {
    let down = true, jobs = 0;
    const w = world({ requests: [own("j1")], runJob: async () => { jobs++; return { ok: true, answer: "12 rows" }; } });
    w.failMove = (name) => down && name === "return_work";
    await w.start();
    assert.deepStrictEqual(moves(w), ["accept_request"]);
    down = false;
    await w.advance(6 * MIN);
    assert.deepStrictEqual([moves(w), w.runs.length, jobs], [["accept_request", "return_work", "close_request"], 0, 1]);
  });
  await check("a result Slashbin refuses goes to the agent, and the job is not run over and over", async () => {
    let jobs = 0;
    const w = world({ requests: [own("j1")], runJob: async () => { jobs++; return { ok: true, answer: "x" }; } });
    w.refuseMove = "return_work";
    await w.start();
    await w.advance(60 * MIN);
    assert.deepStrictEqual([jobs, w.ids()], [1, ["slashbin-j1-v1"]]);
    assert.match(w.runs[0].prompt, /refused to record/);
  });
  await check("work withdrawn while its job ran gets no run", async () => {
    const w = world({ requests: [own("j1")], runJob: async () => { w.requests = []; return { ok: true, answer: "x" }; } });
    await w.start();
    await w.advance(60 * MIN);
    assert.deepStrictEqual([moves(w), w.runs.length], [["accept_request"], 0]);
  });
  await check("the agent's run on a job that went wrong is followed up like any other", async () => {
    const w = await world({ requests: [own("j1")], runJob: async () => null, outcome: (id) => (id.endsWith("-2") ? undefined : new Error("exit 1")) }).start();
    await w.advance(16 * MIN);
    assert.deepStrictEqual(w.ids(), ["slashbin-j1-v1", "slashbin-j1-v1-2"]);
  });
  await check("a report too long for Slashbin keeps its start and says it was cut", async () => {
    const w = await world({ requests: [own("j1")], runJob: async () => ({ ok: true, answer: `first ${"x".repeat(60000)}` }) }).start();
    const { result } = w.moves[1][1];
    assert.ok(result.length <= 50000 && result.startsWith("first ") && /Cut here/.test(result), String(result.length));
  });

  console.log("\nWakes");
  const wake = (id, requestId, reason = "blocker_finished") => ({ id, requestId, reason, at: "2027-01-01T00:00:00.000Z" });
  await check("a finished blocker and an answered decision each get one run, in the request's session", async () => {
    for (const [reason, said] of [["blocker_finished", /waited for is finished/], ["decision_answered", /decision you asked a person for was answered/]]) {
      const w = await world({ requests: [mine()] }).start();
      assert.strictEqual(w.runs.length, 0, "nothing to do yet");
      w.wakes = [wake("41", "r1", reason)];
      await w.send("event: work\ndata: {}\n\n");
      await w.advance(24 * 60 * MIN);
      assert.deepStrictEqual(w.runs.map((r) => [r.attemptId, r.requestId]), [["slashbin-wake-41", "r1"]], reason);
      assert.match(w.runs[0].prompt, said);
    }
  });
  await check("a wake that came with a move or an escalation step adds no run", async () => {
    const w = await world({ requests: [request("r1")],
      wakes: ["new_holder", "asked_for_input", "returned", "supplied_input", "sent_back", "escalated", "escalation_answered", "toString"].map((reason, i) => wake(String(i), "r1", reason)) }).start();
    await w.advance(60 * MIN);
    assert.deepStrictEqual(w.ids(), ["slashbin-r1-v1"]);
  });
  await check("a changed answer is a new wake and gets its own run", async () => {
    const w = await world({ requests: [mine()], wakes: [wake("41", "r1", "decision_answered")] }).start();
    w.wakes = [wake("42", "r1", "decision_answered")];
    await w.advance(5 * MIN + 1);
    assert.deepStrictEqual(w.ids(), ["slashbin-wake-41", "slashbin-wake-42"]);
  });
  await check("two on one request get one run, for the newest", async () => {
    const w = await world({ requests: [mine()], wakes: [wake("41", "r1"), wake("42", "r1", "decision_answered")] }).start();
    await w.advance(60 * MIN);
    assert.deepStrictEqual(w.ids(), ["slashbin-wake-42"]);
  });
  await check("one on work not taken up yet does not run that work twice", async () => {
    const w = await world({ requests: [request("r1")], wakes: [wake("41", "r1")],
      outcome: (id, w) => { w.requests = [mine()]; } }).start();
    await w.advance(60 * MIN);
    assert.deepStrictEqual(w.ids(), ["slashbin-wake-41"]);
  });
  await check("they run after escalations and before requests", async () => {
    const w = await world({ requests: [mine(), request("r2")], escalations: [escalation("e1", "r9")], wakes: [wake("41", "r1")] }).start();
    assert.deepStrictEqual(w.ids(), ["slashbin-escalation-e1-s1", "slashbin-wake-41", "slashbin-r2-v1"]);
  });
  await check("an escalation that comes up during one goes before the requests", async () => {
    const w = await world({ requests: [mine(), request("r2")], wakes: [wake("41", "r1")],
      outcome: (id, w) => { if (id.includes("wake")) w.escalations = [escalation("e1", "r9")]; } }).start();
    assert.deepStrictEqual(w.ids(), ["slashbin-wake-41", "slashbin-escalation-e1-s1", "slashbin-r2-v1"]);
  });
  await check("one whose work an earlier run ended or gave away is not run", async () => {
    for (const change of [{ state: "returned" }, { to: THEM }, null]) {
      const w = await world({ requests: [mine(), request("r2", { state: "accepted", by: [THEM, ME] })], wakes: [wake("41", "r1"), wake("42", "r2")],
        outcome: (id, w) => { w.requests = change ? [w.requests[0], { ...w.requests[1], ...change }] : [w.requests[0]]; w.wakes = [w.wakes[0]]; } }).start();
      await w.advance(60 * MIN);
      assert.deepStrictEqual(w.ids(), ["slashbin-wake-41"], JSON.stringify(change));
    }
  });
  await check("one on work waiting for the other agent is run in the same pass", async () => {
    const w = await world({ requests: [mine(), request("r2", { state: "needs_input", waitingOn: "sender", by: [THEM, ME] })],
      wakes: [wake("41", "r1"), wake("42", "r2", "decision_answered")] }).start();
    assert.deepStrictEqual(w.ids(), ["slashbin-wake-41", "slashbin-wake-42"]);
  });
  await check("a backlog of them is read in step with its size, in every state they stand in", async () => {
    for (const [reason, state] of [["blocker_finished", "accepted"], ["decision_answered", "accepted"], ["decision_answered", "needs_input"], ["decision_answered", "returned"]]) {
      const waitingOn = state === "accepted" ? "recipient" : "sender", read = [];
      for (const n of [25, 50, 100, 200]) {
        const w = await world({ requests: Array.from({ length: n }, (_, i) => request(`r${i}`, { state, waitingOn, by: [THEM, ME] })), wakes: Array.from({ length: n }, (_, i) => wake(String(i), `r${i}`, reason)) }).start();
        await w.advance(1);
        assert.strictEqual(w.runs.length, n);
        assert.ok(w.lists <= 3, `${state}, ${n} wakes: the list was read ${w.lists} times`);
        read.push(w.sent / n);
      }
      assert.ok(Math.max(...read) - Math.min(...read) < 0.5, `${state}, read per wake: ${read.join(", ")}`);
    }
  });
  await check("a crash gets one more run, and a restart repeats nothing", async () => {
    const first = await world({ requests: [mine()], wakes: [wake("41", "r1")], outcome: () => new Error("exit 1") }).start();
    first.work.stop();
    const w = await restart(first);
    await w.advance(14 * MIN);
    assert.strictEqual(w.runs.length, 0);
    await w.advance(24 * 60 * MIN);
    assert.deepStrictEqual(w.ids(), ["slashbin-wake-41-2"]);
  });
  await check("an id that is not a plain id is never used", async () => {
    const w = await world({ wakes: [wake("../41", "r1"), wake("41", "../r1"), wake(41, "r1")] }).start();
    assert.strictEqual(w.runs.length, 0);
  });

  console.log("\nWhen a run fails");
  await check("a crash gets one more run after 15 minutes, told to check first, and then no more", async () => {
    const w = await world({ requests: [request("r1")], outcome: () => new Error("exit 1") }).start();
    await w.advance(14 * MIN);
    assert.strictEqual(w.runs.length, 1);
    await w.advance(2 * MIN);
    assert.deepStrictEqual(w.ids(), ["slashbin-r1-v1", "slashbin-r1-v1-2"]);
    assert.ok(!/Check what it already did/.test(w.runs[0].prompt));
    assert.match(w.runs[1].prompt, /Check what it already did/);
    await w.advance(24 * 60 * MIN);
    assert.strictEqual(w.runs.length, 2);
    assert.strictEqual(w.logs.filter((l) => /runs keep failing/.test(l)).length, 1, "said once");
  });
  await check("a crash is followed up though the run had already taken the request up", async () => {
    const w = await world({ requests: [request("r1")], outcome: (id, w) => { w.requests = [request("r1", { state: "accepted", by: [THEM, ME] })]; return id.endsWith("-2") ? undefined : new Error("exit 1"); } }).start();
    await w.advance(16 * MIN);
    assert.deepStrictEqual(w.ids(), ["slashbin-r1-v1", "slashbin-r1-v1-2"]);
  });
  await check("a run that died while the bot was down gets one more", async () => {
    const w = await world({ requests: [request("r1")], attempts: { "slashbin-r1-v1": { phase: "died" } } }).start();
    assert.deepStrictEqual(w.ids(), ["slashbin-r1-v1-2"]);
  });
  await check("a usage limit waits until it lifts, five runs at most", async () => {
    let w;
    w = await world({ requests: [request("r1")], outcome: (id, at) => refusal("usage_limit", at.now + 120 * MIN) }).start();
    await w.advance(119 * MIN);
    assert.strictEqual(w.runs.length, 1);
    await w.advance(2 * MIN);
    assert.strictEqual(w.runs.length, 2);
    await w.advance(48 * 60 * MIN);
    assert.strictEqual(w.runs.length, 5);
  });
  await check("a limit that says it already lifted still waits a minute", async () => {
    const w = await world({ requests: [request("r1")], outcome: (id, at) => refusal("usage_limit", at.now - MIN) }).start();
    assert.strictEqual(w.runs.length, 1);
    await w.advance(MIN + 1);
    assert.strictEqual(w.runs.length, 2);
  });
  await check("blocked content, a stop by a person and a good end with a bad exit code are each the end", async () => {
    for (const outcome of [() => refusal("policy_block"), () => ({ phase: "finished", exit: { code: 143, cause: "stopped" } }), () => ({ phase: "finished", exit: { code: 1 } })]) {
      const w = await world({ requests: [request("r1")], outcome }).start();
      await w.advance(60 * MIN);
      assert.strictEqual(w.runs.length, 1);
    }
  });
  await check("a run that never launched is launched later under the same id, not in a tight loop", async () => {
    const w = await world({ requests: [request("r1")], outcome: () => Object.assign(new Error("spawn"), { neverLaunched: true }) }).start();
    assert.strictEqual(w.runs.length, 1);
    await w.advance(16 * MIN);
    assert.deepStrictEqual(w.ids(), ["slashbin-r1-v1", "slashbin-r1-v1"]);
  });
  await check("one failing request does not hold up another", async () => {
    const w = await world({ requests: [request("r1"), request("r2")], outcome: (id) => (id.includes("r1") ? new Error("exit 1") : undefined) }).start();
    assert.deepStrictEqual(w.ids(), ["slashbin-r1-v1", "slashbin-r2-v1"]);
  });

  console.log("\nAfter a restart");
  const HOUR = 60 * MIN;
  for (const code of [0, 1]) {
    const limits = [["a stated reset", (now) => now + 2 * HOUR, 2 * HOUR], ["no reset", () => null, 15 * MIN], ["a reset already past", (now) => now - MIN, MIN]];
    for (const [what, resetAt, wait] of limits) {
      for (const seen of [true, false]) {
        await check(`a usage limit (exit ${code}, ${what}) ${seen ? "seen before" : "that ended during"} the restart waits its time, then runs again`, async () => {
          const until = resetAt(1_000_000);
          const first = await world({ requests: [request("r1")], outcome: () => refusal("usage_limit", until, code) }).start();
          first.work.stop();
          const w = await restart(first, { saved: seen ? first.saved : {}, outcome: (id) => (id === "slashbin-r1-v1" ? refusal("usage_limit", until, code) : undefined) });
          await w.advance(wait - 1000);
          assert.strictEqual(w.runs.length, 0, "ran early");
          await w.advance(2000);
          assert.deepStrictEqual(w.ids(), ["slashbin-r1-v1-2"]);
          await w.advance(24 * HOUR);
          assert.strictEqual(w.runs.length, 1);
        });
      }
    }
    await check(`usage limits (exit ${code}) count to five runs with a restart after each, and no sixth`, async () => {
      const outcome = () => refusal("usage_limit", null, code);
      let w = await world({ requests: [request("r1")], outcome }).start();
      const ids = w.ids();
      for (let n = 1; n <= 6; n++) {
        w.work.stop();
        w = await restart(w, { outcome });
        await w.advance(16 * MIN);
        ids.push(...w.ids());
        assert.strictEqual(ids.length, Math.min(n + 1, 5));
      }
      assert.deepStrictEqual(ids, ["", "-2", "-3", "-4", "-5"].map((x) => `slashbin-r1-v1${x}`));
    });
  }
  const exits = (code, cause) => () => ({ phase: "finished", exit: { code, ...(cause ? { cause } : {}) } });
  for (const [what, outcome] of [["blocked content, exit 0", () => refusal("policy_block", null, 0)], ["blocked content, exit 1", () => refusal("policy_block")],
    ["a normal end", exits(0)], ["a run at its step limit", exits(1)], ["a stop by a person", exits(143, "stopped")], ["a run at its time limit", exits(143, "limit")]]) {
    await check(`${what} is still the end, seen before the restart or not`, async () => {
      const first = await world({ requests: [request("r1")], outcome }).start();
      first.work.stop();
      for (const saved of [first.saved, {}]) {
        const w = await restart(first, { saved, outcome });
        await w.advance(24 * HOUR);
        assert.strictEqual(w.runs.length, 0);
      }
    });
  }
  await check("a crash keeps its 15 minutes and its one more run", async () => {
    const outcome = () => new Error("exit 1");
    const first = await world({ requests: [request("r1")], outcome }).start();
    first.work.stop();
    for (const saved of [first.saved, {}]) {
      const w = await restart(first, { saved: { ...saved }, attempts: { ...first.attempts }, outcome });
      await w.advance(14 * MIN);
      assert.strictEqual(w.runs.length, 0);
      await w.advance(2 * MIN);
      w.work.stop();
      const again = await restart(w, { outcome });
      await again.advance(24 * HOUR);
      assert.deepStrictEqual([w.ids(), again.ids()], [["slashbin-r1-v1-2"], []]);
    }
  });
  await check("an end that cannot be saved is said, and followed by no loop", async () => {
    const w = await world({ requests: [request("r1")], recordOutcome: () => { throw new Error("disk full"); } }).start();
    assert.deepStrictEqual([w.runs.length, w.follows.length], [1, 0]);
    assert.ok(w.logs.some((l) => /could not be saved.*disk full/.test(l)));
  });

  console.log("\nThe stream");
  await check("a refused stream is retried with growing waits, and the work is still read", async () => {
    const w = world({ requests: [request("r1")], open: () => 429 });
    await w.start();
    assert.deepStrictEqual(w.states, ["reconnecting"]);
    await w.advance(5 * MIN + 1);
    assert.strictEqual(w.runs.length, 1, "the slow timer read the work");
    assert.ok(w.opens > 3 && w.opens < 20, `${w.opens} tries in five minutes`);
    assert.ok(w.logs.some((l) => /HTTP 429/.test(l)));
  });
  await check("a silent stream is dropped after a minute and opened again", async () => {
    const w = await world().start();
    await w.advance(59000);
    assert.strictEqual(w.opens, 1);
    await w.advance(5000);
    assert.strictEqual(w.opens, 2);
    assert.deepStrictEqual(w.states, ["live", "reconnecting", "live"]);
  });
  await check("a work list that cannot be read is not ready, and is read again later", async () => {
    const w = world({ requests: [request("r1")] });
    w.broken = true;
    await w.start();
    assert.deepStrictEqual([w.ready, w.runs.length], [0, 0]);
    w.broken = false;
    await w.advance(5 * MIN + 1);
    assert.deepStrictEqual([w.ready, w.runs.length], [1, 1]);
  });
  await check("after stop nothing connects, reads or runs", async () => {
    const w = await world().start();
    w.work.stop();
    const { opens, lists } = w;
    w.requests = [request("r1")];
    await w.advance(60 * MIN);
    assert.deepStrictEqual([w.opens, w.lists, w.runs.length], [opens, lists, 0]);
    assert.strictEqual(w.states.at(-1), "off");
  });
  await check("no log line holds the key", async () => {
    const w = await world({ requests: [request("r1")], outcome: () => new Error("exit 1"), open: (n) => (n > 1 ? 401 : 200) }).start();
    w.closeStream();
    await w.advance(20 * MIN);
    assert.ok(w.logs.length > 3 && !w.logs.some((l) => l.includes("the-key")), w.logs.join("\n"));
  });

  console.log("\nThe bot itself");
  const dir = mkdtempSync(join(tmpdir(), "slashbin-work-"));
  for (const d of ["cwd", "state", "history", "run"]) mkdirSync(join(dir, d));
  const cwd = join(dir, "run"), base = 20000 + (process.pid % 500);
  await check("half a setting, and a board mode without tools, each refuse to start (78)", async () => {
    const [half, mode] = await Promise.all([
      runBot(botEnv(dir, "sbtest-half", base, { SLASHBIN_URL: "http://127.0.0.1:1", BOT_BOARD_EXECUTION: "parity" }), cwd),
      runBot(botEnv(dir, "sbtest-mode", base + 1, { SLASHBIN_URL: "http://127.0.0.1:1", SLASHBIN_AGENT_KEY: "sb-test-agent-1" }), cwd)]);
    assert.strictEqual(half.code, 78, half.out);
    assert.match(half.out, /SLASHBIN_AGENT_KEY is not set/);
    assert.strictEqual(mode.code, 78, mode.out);
    assert.match(mode.out, /BOT_BOARD_EXECUTION=parity/);
  });

  const KEY = "sb-test-agent-key-1";
  let waiting = [request("req-1")], streams = [];
  const moved = [];
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${KEY}`) { res.statusCode = 401; return res.end(); }
    if (req.method === "GET" && req.url === "/mcp/agent/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(":\n\n");
      return streams.push(res);
    }
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      const { name, arguments: args } = JSON.parse(raw).params;
      const to = { accept_request: "accepted", return_work: "returned", close_request: "done" }[name];
      if (to) {
        moved.push([name, args]);
        waiting = waiting.flatMap((r) => (r.id !== args.requestId ? [r] : to === "done" ? [] : [{ ...r, state: to, version: r.version + 1, history: [...r.history, { by: ME }] }]));
      }
      const value = to ? { state: to } : name === "who_am_i" ? { agent: ME } : name === "get_request" ? waiting.find((r) => r.id === args.requestId) : { requests: waiting, more: false };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(value) }] } })}\n\n`);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  // The stand-in agent notes that it ran, whether the key reached it and what it was asked.
  const notes = join(dir, "runs.jsonl"), agent = join(dir, "agent.cjs");
  writeFileSync(agent, `#!/usr/bin/env node
const fs = require("fs");
let asked = process.argv.slice(2).join(" ");
try { asked += fs.readFileSync(0, "utf8"); } catch {}
if (asked.includes("req-limit")) {
  setTimeout(() => console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "You've hit your session limit", session_id: "s-1" })), 3000);
  fs.appendFileSync(${JSON.stringify(notes)}, JSON.stringify({ asked }) + "\\n");
  return;
}
fs.appendFileSync(${JSON.stringify(notes)}, JSON.stringify({ keyReached: process.env.SLASHBIN_AGENT_KEY === ${JSON.stringify(KEY)}, asked }) + "\\n");
for (const e of [{ type: "system", subtype: "init", session_id: "s-1" },
  { type: "assistant", message: { content: [{ type: "text", text: "RESULT-RECORDED" }] } },
  { type: "result", subtype: "success", is_error: false, result: "RESULT-RECORDED", session_id: "s-1" }]) console.log(JSON.stringify(e));
`);
  chmodSync(agent, 0o755);
  const ran = () => (existsSync(notes) ? readFileSync(notes, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const name = "sbtest-bot";
  const env = botEnv(dir, name, base + 2, { SLASHBIN_URL: `http://127.0.0.1:${server.address().port}`, SLASHBIN_AGENT_KEY: KEY, BOT_BOARD_EXECUTION: "parity", CLAUDE_BIN: agent });
  let bot = await runBot(env, cwd, { until: (o) => /Slashbin ready/.test(o) });
  await check("a bot with only Slashbin starts, says so, and is ready", async () => {
    assert.strictEqual(bot.code, null, `exited ${bot.code}\n${bot.out}`);
    assert.match(bot.out, /answers on Slashbin alone/);
    await waitFor(() => existsSync(join(REPO, `.${name}.ready`)), () => bot.out);
    const s = JSON.parse(readFileSync(join(REPO, `.${name}.surfaces.json`), "utf8"));
    assert.deepStrictEqual([s.discord, s.boards], ["off", { slashbin: "ready" }]);
  });
  await check("it runs the agent on the waiting request, with the key in the run's environment", async () => {
    await waitFor(() => /run ended/.test(bot.out), () => bot.out);
    assert.strictEqual(ran().length, 1);
    assert.strictEqual(ran()[0].keyReached, true, "the agent's tools could not sign in");
    assert.match(ran()[0].asked, /req-1/);
    assert.match(bot.out, /RESULT-RECORDED/);
  });
  await check("a second request is run on the event, and the first is not run again", async () => {
    waiting = [request("req-1"), request("req-2")];
    streams.at(-1).write("event: work\ndata: {}\n\n");
    await waitFor(() => (bot.out.match(/run ended/g) ?? []).length === 2, () => bot.out);
    assert.deepStrictEqual(ran().map((r) => /req-\d/.exec(r.asked)[0]), ["req-1", "req-2"]);
  });
  await stop(bot.child);
  bot = await runBot(env, cwd, { until: (o) => /Slashbin ready/.test(o) });
  await check("restarted, it runs neither again, and no log line holds the key", async () => {
    waiting = [...waiting, request("req-3")];
    streams.at(-1).write("event: work\ndata: {}\n\n");
    await waitFor(() => /run ended/.test(bot.out), () => bot.out);
    assert.deepStrictEqual(ran().map((r) => /req-\d/.exec(r.asked)[0]), ["req-1", "req-2", "req-3"]);
    assert.ok(!bot.out.includes(KEY));
  });
  await check("a usage limit met while the bot was down, on exit 0, is read after the restart and waits its 15 minutes", async () => {
    waiting = [request("req-limit")];
    streams.at(-1).write("event: work\ndata: {}\n\n");
    await waitFor(() => ran().length === 4, () => bot.out);
    await stop(bot.child);
    const attempt = join(dir, "state", "attempts", "slashbin-req-limit-v1");
    await waitFor(() => existsSync(join(attempt, "exit.json")), () => "the agent never ended");
    assert.ok(!existsSync(join(attempt, "outcome.json")));
    bot = await runBot(env, cwd, { until: (o) => /Slashbin request: run failed/.test(o) });
    const read = (name) => JSON.parse(readFileSync(join(attempt, name), "utf8"));
    assert.strictEqual(read("exit.json").code, 0);
    assert.deepStrictEqual(read("outcome.json"), { result: "refused", until: Date.parse(read("exit.json").at) + 15 * MIN });
    assert.strictEqual(ran().length, 4, "it was run again");
  });
  await stop(bot.child);
  const job = join(dir, "job.cjs");
  writeFileSync(job, `const piece = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log("did: " + piece.work + (process.env.SLASHBIN_AGENT_KEY ? " with the run's environment" : ""));`);
  waiting = [own("req-job")];
  bot = await runBot({ ...env, SLASHBIN_JOB_RUNNER: `${process.execPath} ${job}` }, cwd, { until: (o) => /done by the job command/.test(o) });
  await check("with a job command, work the agent booked for itself is done and closed without the agent", async () => {
    assert.match(bot.out, /Slashbin job command on/);
    assert.deepStrictEqual(moved, [["accept_request", { requestId: "req-job" }],
      ["return_work", { requestId: "req-job", result: "did: run req-job with the run's environment", doneBy: ["Job command"] }],
      ["close_request", { requestId: "req-job", outcome: "done" }]]);
    assert.strictEqual(ran().length, 4, "the agent was run");
  });
  await stop(bot.child);
  for (const s of streams) s.destroy();
  server.close();

  await check("doctor:fleet reads a Slashbin bot from the file, and names a missing setting", async () => {
    const { parseFleet, checkFleet, FAIL, PASS } = await import("../scripts/lib/checks.mjs");
    const eco = join(dir, "ecosystem.config.js");
    const app = (n, extra) => `  {\n    BOT_NAME: '${n}',\n    SLASHBIN_URL: 'https://slashbin.example',\n${extra}  },\n`;
    writeFileSync(eco, `module.exports = { apps: [\n${app("whole", "    SLASHBIN_AGENT_KEY: process.env.WHOLE_KEY,\n    BOT_BOARD_EXECUTION: 'parity',\n")}${app("half", "    BOT_BOARD_EXECUTION: 'parity',\n")}] };\n`);
    assert.strictEqual(parseFleet(eco).length, 2);
    const rows = await checkFleet(eco, REPO, {});
    const row = (n) => rows.find((r) => r.name === n);
    assert.ok(!row("  whole: BOT_SURFACES"), row("  whole: BOT_SURFACES")?.detail);
    assert.strictEqual(row("  whole: token").status, PASS);
    assert.match(row("  whole: token").detail, /Slashbin alone/);
    assert.strictEqual(row("  half: BOT_SURFACES").status, FAIL);
    assert.match(row("  half: BOT_SURFACES").detail, /SLASHBIN_AGENT_KEY is not set/);
    assert.match(row("  half: BOT_SURFACES").fix, /docs\/slashbin\.md/);
  });

  rmSync(dir, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
