/**
 * Paperclip live events — a seat checks its inbox the moment one of its runs
 * opens; the socket decides only when, never what, so nothing runs twice.
 */
const assert = require("assert");
const { EventEmitter } = require("events");
const { createServer } = require("http");
const { mkdtempSync } = require("fs");
const { join } = require("path");
const { tmpdir } = require("os");
const { WebSocket, WebSocketServer } = require("ws");
const { eventsUrl, wakesFor, backoffMs, eventsSetting, createLiveEvents, startBoard, LIVE, RECONNECTING, OFF } = require("../lib/paperclip-events");
const { createPaperclipPoller, paperclipBoards } = require("../lib/paperclip");

let pass = 0, fail = 0;
async function check(label, fn) {
  try { await fn(); console.log(`  ok   ${label}`); pass++; }
  catch (e) { console.log(`  FAIL ${label}\n       ${e.message}`); fail++; }
}
const silent = { info() {}, warn() {}, error() {}, child() { return silent; } };
const ME = { id: "agent-1", companyId: "co-1" };
const tickOf = () => new Promise((r) => setImmediate(r));

/** A clock whose timers fire only when the test says so. */
function clock() {
  let next = 1;
  const timers = new Map();
  return {
    timers,
    setTimer: (fn, ms) => { const id = next++; timers.set(id, { fn, ms }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    fire(pred = () => true) {
      for (const [id, t] of [...timers]) if (pred(t)) { timers.delete(id); t.fn(); return t; }
      throw new Error("no timer to fire");
    },
  };
}

/** A socket the test drives: open, message, ping, error, close. */
function fakeSockets() {
  const made = [];
  class FakeSocket extends EventEmitter {
    constructor(url, opts) { super(); this.url = url; this.opts = opts; this.terminated = false; made.push(this); }
    terminate() { this.terminated = true; this.emit("close", 1006); }
    close() { this.emit("close", 1000); }
  }
  return { made, FakeSocket };
}

function seat({ c = clock(), whoami = async () => ME } = {}) {
  const { made, FakeSocket } = fakeSockets();
  const wakes = [], states = [];
  const ev = createLiveEvents({
    url: "https://board.example.com/", apiKey: "k", whoami, log: silent, WebSocket: FakeSocket,
    onWake: (r) => wakes.push(r), onState: (s) => states.push(s),
    setTimer: c.setTimer, clearTimer: c.clearTimer, random: () => 0.5,
  });
  return { ev, made, wakes, states, c };
}

(async () => {
  console.log("paperclip-events");

  await check("the socket URL is the company's events path on the board's origin, ws for http", () => {
    assert.strictEqual(eventsUrl("https://board.example.com/", "co 1"), "wss://board.example.com/api/companies/co%201/events/ws");
    assert.strictEqual(eventsUrl("http://127.0.0.1:3100", "c"), "ws://127.0.0.1:3100/api/companies/c/events/ws");
  });

  await check("only a run event for this agent wakes the seat", () => {
    assert.ok(wakesFor({ type: "heartbeat.run.queued", payload: { agentId: "agent-1" } }, "agent-1"));
    assert.ok(wakesFor({ type: "heartbeat.run.status", payload: { agentId: "agent-1", status: "running" } }, "agent-1"));
    assert.ok(!wakesFor({ type: "heartbeat.run.queued", payload: { agentId: "agent-2" } }, "agent-1"));
    assert.ok(!wakesFor({ type: "activity.logged", payload: { agentId: "agent-1" } }, "agent-1"));
    assert.ok(!wakesFor({ type: "heartbeat.run.queued" }, "agent-1"));
    assert.ok(!wakesFor(null, "agent-1"));
  });

  await check("backoff doubles from 1 s and stops at 60 s, half of it jittered", () => {
    const mid = (a) => backoffMs(a, { random: () => 0.5 });
    assert.deepStrictEqual([0, 1, 2, 3].map(mid), [750, 1500, 3000, 6000]);
    assert.strictEqual(mid(20), 45000);
    assert.strictEqual(backoffMs(20, { random: () => 0 }), 30000);
    assert.strictEqual(backoffMs(20, { random: () => 1 }), 60000);
  });

  await check("PAPERCLIP_EVENTS is on unless it says off; a typo stays on and is reported", () => {
    for (const v of [undefined, "", "on", "1", "true", "YES"]) assert.deepStrictEqual(eventsSetting(v), { on: true, problem: null }, String(v));
    for (const v of ["off", "0", "false", "No"]) assert.strictEqual(eventsSetting(v).on, false, v);
    const typo = eventsSetting("of");
    assert.strictEqual(typo.on, true);
    assert.match(typo.problem, /PAPERCLIP_EVENTS/);
  });

  await check("an open is live and reconciles first; the seat's key goes as a bearer header", async () => {
    const { ev, made, wakes, states } = seat();
    ev.start(); await tickOf();
    assert.strictEqual(made.length, 1);
    assert.strictEqual(made[0].url, "wss://board.example.com/api/companies/co-1/events/ws");
    assert.strictEqual(made[0].opts.headers.authorization, "Bearer k");
    made[0].emit("open");
    assert.deepStrictEqual(states, [LIVE]);
    assert.deepStrictEqual(wakes, ["connected"]);
  });

  await check("an event for this agent wakes it; another agent's, another type, or junk does not", async () => {
    const { ev, made, wakes } = seat();
    ev.start(); await tickOf(); made[0].emit("open"); wakes.length = 0;
    const send = (e) => made[0].emit("message", Buffer.from(typeof e === "string" ? e : JSON.stringify(e)));
    send({ type: "heartbeat.run.queued", payload: { agentId: "agent-2", runId: "r2" } });
    send({ type: "activity.logged", payload: { agentId: "agent-1" } });
    send("not json");
    assert.deepStrictEqual(wakes, []);
    send({ type: "heartbeat.run.queued", payload: { agentId: "agent-1", runId: "r1" } });
    send({ type: "heartbeat.run.status", payload: { agentId: "agent-1", runId: "r1", status: "running" } });
    assert.deepStrictEqual(wakes, ["heartbeat.run.queued", "heartbeat.run.status"]);
  });

  await check("a drop reconnects after backoff, and the new open reconciles again", async () => {
    const { ev, made, wakes, states, c } = seat();
    ev.start(); await tickOf(); made[0].emit("open");
    made[0].emit("close", 1006);
    assert.strictEqual(ev.state(), RECONNECTING);
    const t = c.fire();
    assert.strictEqual(t.ms, 750);
    await tickOf();
    assert.strictEqual(made.length, 2);
    made[1].emit("open");
    assert.deepStrictEqual(states, [LIVE, RECONNECTING, LIVE]);
    assert.deepStrictEqual(wakes, ["connected", "connected"]);
  });

  await check("failed attempts back off further; a good open resets the backoff", async () => {
    const { ev, made, c } = seat();
    ev.start(); await tickOf();
    made[0].emit("close", 1006);
    assert.strictEqual(c.fire().ms, 750); await tickOf();
    made[1].emit("close", 1006);
    assert.strictEqual(c.fire().ms, 1500); await tickOf();
    made[2].emit("open"); made[2].emit("close", 1006);
    assert.strictEqual(c.fire((t) => t.ms !== 75000).ms, 750);
  });

  await check("a refused upgrade never wakes and keeps reconnecting", async () => {
    const { ev, made, wakes } = seat();
    ev.start(); await tickOf();
    made[0].emit("error", new Error("Unexpected server response: 401"));
    made[0].emit("close", 1006);
    assert.strictEqual(ev.state(), RECONNECTING);
    assert.deepStrictEqual(wakes, []);
  });

  await check("a who-am-I failure retries instead of opening a socket", async () => {
    const { ev, made } = seat({ whoami: async () => { throw new Error("503"); } });
    ev.start(); await tickOf();
    assert.strictEqual(made.length, 0);
    assert.strictEqual(ev.state(), RECONNECTING);
  });

  await check("a socket with no ping for 75 s is replaced; a ping keeps it", async () => {
    const { ev, made, c } = seat();
    ev.start(); await tickOf(); made[0].emit("open");
    made[0].emit("ping");
    assert.strictEqual([...c.timers.values()].filter((t) => t.ms === 75000).length, 1);
    c.fire((t) => t.ms === 75000);
    assert.ok(made[0].terminated);
    assert.strictEqual(ev.state(), RECONNECTING);
  });

  await check("stop closes the socket, cancels the retry, and never reconnects", async () => {
    const { ev, made, c } = seat();
    ev.start(); await tickOf(); made[0].emit("open");
    ev.stop();
    assert.strictEqual(ev.state(), OFF);
    assert.strictEqual(c.timers.size, 0);
  });

  await check("the board polls at POLL_MS without events, RECONCILE_MS while live, and reschedules on a change", async () => {
    const c = clock();
    const ticks = [];
    const off = startBoard({ tick: async (r) => ticks.push(r), pollMs: 15000, reconcileMs: 60000, setTimer: c.setTimer, clearTimer: c.clearTimer });
    assert.strictEqual([...c.timers.values()][0].ms, 15000);
    c.fire(); await tickOf();
    assert.deepStrictEqual(ticks, ["poll"]);
    assert.strictEqual([...c.timers.values()][0].ms, 15000);
    off.stop();

    let state = null;
    const events = { start() {}, stop() {}, state: () => state };
    const c2 = clock();
    const board = startBoard({ tick: async () => {}, events, pollMs: 15000, reconcileMs: 60000, setTimer: c2.setTimer, clearTimer: c2.clearTimer });
    assert.strictEqual([...c2.timers.values()][0].ms, 15000, "not yet live: the fast rate");
    state = LIVE; board.reschedule();
    assert.deepStrictEqual([...c2.timers.values()].map((t) => t.ms), [60000]);
    state = RECONNECTING; board.reschedule();
    assert.deepStrictEqual([...c2.timers.values()].map((t) => t.ms), [15000], "a drop falls back to the fast rate at once");
  });

  await check("a tick asked for while one runs is owed: exactly one more pass, under the newer reason", async () => {
    let release, inboxReads = 0;
    const gate = new Promise((r) => { release = r; });
    const fetch = async (url) => {
      const path = url.replace(/^.*\/api/, "");
      if (path === "/agents/me") return { ok: true, text: async () => JSON.stringify(ME) };
      if (path.startsWith("/companies/co-1/issues?")) return { ok: true, text: async () => "[]" };
      if (path === "/agents/me/inbox-lite") {
        inboxReads++;
        if (inboxReads === 1) await gate;
        return { ok: true, text: async () => "[]" };
      }
      throw new Error(`unexpected ${path}`);
    };
    let saved = null;
    const stateStore = { read: () => saved, write: (v) => { saved = v; }, getDoc: () => null, putDoc() {}, flush: async () => true };
    const poller = createPaperclipPoller({ url: "https://board.example.com", apiKey: "k", stateStore, answer: async () => "", log: silent, fetch });
    const first = poller.tick("poll");
    await tickOf();
    await poller.tick("heartbeat.run.queued");
    await poller.tick("heartbeat.run.status");
    // Each tick asked for while one runs reads the inbox once for the routine lane only.
    assert.strictEqual(inboxReads, 3, "the serial lane's read, and one routine-lane read per request");
    release();
    await first;
    assert.strictEqual(inboxReads, 4, "the owed tick ran once, not once per request");
    await poller.tick("poll");
    assert.strictEqual(inboxReads, 5);
    assert.deepStrictEqual(await poller.whoami(), ME);
  });

  await check("an event naming its card passes the card as a second arg; one without passes null", async () => {
    const wakes = [];
    const { made, FakeSocket } = fakeSockets();
    const ev = createLiveEvents({ url: "https://board.example.com/", apiKey: "k", whoami: async () => ME, log: silent, WebSocket: FakeSocket,
      onWake: (...a) => wakes.push(a), setTimer: clock().setTimer, clearTimer: clock().clearTimer, random: () => 0.5 });
    ev.start(); await tickOf(); made[0].emit("open"); wakes.length = 0;
    const send = (e) => made[0].emit("message", Buffer.from(JSON.stringify(e)));
    send({ type: "heartbeat.run.status", payload: { agentId: "agent-1", issueId: "c-9" } });
    send({ type: "heartbeat.run.queued", payload: { agentId: "agent-1" } });
    send({ type: "heartbeat.run.queued", payload: { agentId: "agent-1", issueId: 42 } });
    assert.deepStrictEqual(wakes, [["heartbeat.run.status", "c-9"], ["heartbeat.run.queued", null], ["heartbeat.run.queued", null]]);
    ev.stop();
  });

  await check("startBoard ticks reconcile while events are live, poll otherwise", async () => {
    let state = null;
    const events = { start() {}, stop() {}, state: () => state };
    const c = clock();
    const ticks = [];
    const board = startBoard({ tick: async (r) => ticks.push(r), events, pollMs: 15000, reconcileMs: 60000, setTimer: c.setTimer, clearTimer: c.clearTimer });
    c.fire(); await tickOf();
    state = LIVE;
    c.fire(); await tickOf();
    state = RECONNECTING;
    c.fire(); await tickOf();
    assert.deepStrictEqual(ticks, ["poll", "reconcile", "poll"]);
    board.stop();
  });

  /** A real poller over a fake board: every /runs read recorded. */
  function boardPoller({ cards, gates = {}, now = () => 0, routine = [], runGates = {}, runFails = {} }) {
    const reads = [];
    let inboxReads = 0, routineReads = 0;
    const fetch = async (url, init) => {
      const path = url.replace(/^.*\/api/, "");
      const body = (v) => ({ ok: true, text: async () => JSON.stringify(v) });
      if (path === "/agents/me") return body(ME);
      if (path === "/agents/me/inbox-lite") { const n = inboxReads++;
        if (n >= 200) return new Promise(() => {}); /* a runaway read loop parks here, so its test fails instead of spinning */
        if (gates[n]) await gates[n]; return body(cards()); }
      if (path.includes("originKind=routine_execution")) return routineReads++, body(cards().filter((c) => routine.includes(c.id)).map((c) => ({ ...c, originKind: "routine_execution" })));
      if (/\/runs$/.test(path)) {
        reads.push(path);
        const id = path.split("/")[2], g = runGates[id];
        if (g) { delete runGates[id]; g.reached(); await g.wait; }
        if (runFails[id]) { runFails[id]--; return { ok: false, status: 502, text: async () => "bad gateway" }; }
        return body([]);
      }
      if ((init?.method ?? "GET") === "GET") return body([]);
      throw new Error(`unexpected ${path}`);
    };
    let saved = null; const docs = new Map();
    const stateStore = { read: () => saved, write: (v) => { saved = v; }, getDoc: (k) => docs.get(k) ?? null, putDoc: (k, v) => { docs.set(k, v); }, flush: async () => true };
    const poller = createPaperclipPoller({ url: "https://board.example.com", apiKey: "k", stateStore, answer: async () => "", log: process.env.DBG ? { ...silent, warn: console.log, error: console.log } : silent, fetch, clock: now });
    const runs = () => reads.map((p) => p.split("/")[2]);
    return { poller, runs, boardReads: () => [inboxReads, routineReads] };
  }
  const todo = (...ids) => () => ids.map((id) => ({ id, identifier: id.toUpperCase(), status: "todo", assigneeAgentId: ME.id }));

  await check("a wake naming a card handles that card alone; a poll handles the whole inbox", async () => {
    const { poller, runs } = boardPoller({ cards: todo("c-1", "c-2", "c-3") });
    await poller.tick("heartbeat.run.status", "c-2");
    assert.deepStrictEqual(runs(), ["c-2"]);
    await poller.tick("poll");
    assert.deepStrictEqual(runs().slice(1).sort(), ["c-1", "c-2", "c-3"]);
  });

  await check("scoped wakes during a busy pass are owed once, with the union of their cards", async () => {
    let release; const gate = new Promise((r) => { release = r; });
    const { poller, runs } = boardPoller({ cards: todo("c-1", "c-2", "c-3", "c-4"), gates: { 0: gate } });
    const first = poller.tick("poll");
    await tickOf();
    await poller.tick("heartbeat.run.status", "c-2");
    await poller.tick("heartbeat.run.queued", "c-3");
    await poller.tick("heartbeat.run.status", "c-2");
    release(); await first;
    assert.deepStrictEqual(runs(), ["c-1", "c-2", "c-3", "c-4", "c-2", "c-3"], "one full pass, then one pass over c-2 and c-3 only");
  });

  await check("an unscoped wake among the owed ones makes the owed pass cover the whole inbox", async () => {
    let release; const gate = new Promise((r) => { release = r; });
    const { poller, runs } = boardPoller({ cards: todo("c-1", "c-2", "c-3"), gates: { 0: gate } });
    const first = poller.tick("poll");
    await tickOf();
    await poller.tick("heartbeat.run.status", "c-2");
    await poller.tick("connected");
    release(); await first;
    assert.strictEqual(runs().length, 6, "two full passes");
    await poller.tick("heartbeat.run.status", "c-1");
    assert.deepStrictEqual(runs().slice(6), ["c-1"], "the scope is spent: a later scoped wake is not widened");
  });

  await check("a blocked card unchanged since it was handled is skipped by a reconcile, for 5 minutes; a poll or a change reads it", async () => {
    let t = 1000, stamp = "2026-12-04T10:00:00Z";
    const cards = () => [{ id: "b-1", identifier: "B1", status: "blocked", updatedAt: stamp, assigneeAgentId: ME.id },
      { id: "c-1", identifier: "C1", status: "todo", assigneeAgentId: ME.id }];
    const { poller, runs } = boardPoller({ cards, now: () => t });
    const count = (id) => runs().filter((x) => x === id).length;
    await poller.tick("poll");
    assert.strictEqual(count("b-1"), 1);
    await poller.tick("reconcile");
    assert.strictEqual(count("b-1"), 1, "unchanged blocked card skipped");
    assert.strictEqual(count("c-1"), 2, "a todo card is not skipped");
    await poller.tick("poll");
    assert.strictEqual(count("b-1"), 2, "a poll still reads it");
    await poller.tick("reconcile");
    assert.strictEqual(count("b-1"), 2);
    stamp = "2026-12-04T10:01:00Z";
    await poller.tick("reconcile");
    assert.strictEqual(count("b-1"), 3, "a changed updatedAt is read");
    await poller.tick("reconcile");
    assert.strictEqual(count("b-1"), 3);
    t += 299999;
    await poller.tick("reconcile");
    assert.strictEqual(count("b-1"), 3, "still inside the sweep window");
    t += 1;
    await poller.tick("reconcile");
    assert.strictEqual(count("b-1"), 4, "300000 ms on the clock: read again");
  });

  const runGate = () => { let open, reached; const at = new Promise((r) => { reached = r; }); const wait = new Promise((r) => { open = r; }); return { wait, at, reached, open }; };

  // Tech Lead R1 (PR #196): a named-card wake admits only its card in both lanes, idle or busy.
  for (const type of ["heartbeat.run.queued", "heartbeat.run.status"]) {
    await check(`R1 ${type}: a named-card wake reads only that card, routine lane included, idle or busy`, async () => {
      let release; const gate = new Promise((r) => { release = r; });
      const { poller, runs } = boardPoller({ cards: todo("o", "r-1", "r-2"), routine: ["r-1", "r-2"], gates: { 2: gate } });
      await poller.tick(type, "o"); await poller.idle();
      assert.deepStrictEqual(runs(), ["o"], "an ordinary target reads no routine card");
      await poller.tick(type, "r-1"); await poller.idle();
      assert.deepStrictEqual(runs().slice(1), ["r-1"], "a routine target reads only itself");
      const first = poller.tick(type, "o");
      await tickOf();
      await poller.tick(type, "o");
      release(); await first; await poller.idle();
      assert.deepStrictEqual(runs().slice(2), ["o", "o"], "busy named wakes read no unrelated routine card");
    });
  }

  // Tech Lead R2: a card named by an owed event is read even when a reconcile, owed first, widens the pass.
  for (const type of ["heartbeat.run.queued", "heartbeat.run.status"]) {
    await check(`R2 ${type}: an owed event's blocked card is read despite an earlier owed reconcile`, async () => {
      const cards = () => [{ id: "o", identifier: "O", status: "todo", assigneeAgentId: ME.id },
        { id: "b", identifier: "B", status: "blocked", updatedAt: "2026-12-04T10:00:00Z", assigneeAgentId: ME.id }];
      const runGates = {};
      const { poller, runs } = boardPoller({ cards, now: () => 1000, runGates });
      const count = (id) => runs().filter((x) => x === id).length;
      await poller.tick("poll");
      assert.strictEqual(count("b"), 1, "primed");
      const g = runGate(); runGates.o = g;
      const first = poller.tick(type, "o");
      await g.at;
      await poller.tick("reconcile");
      await poller.tick(type, "b");
      g.open(); await first;
      assert.strictEqual(count("b"), 2, "the named blocked card is read by the owed pass");
      assert.strictEqual(count("o"), 3, "the reconcile still covers the whole inbox");
    });
  }

  // Tech Lead R3: both lanes skip a quiet blocked card on reconcile, for under 300000 ms.
  await check("R3: routine and ordinary blocked cards are both skipped by reconcile inside the window, read otherwise", async () => {
    let t = 1000, stamp = "2026-12-04T10:00:00Z";
    const cards = () => ["rb", "ob"].map((id) => ({ id, identifier: id.toUpperCase(), status: "blocked", updatedAt: stamp, assigneeAgentId: ME.id }));
    const { poller, runs } = boardPoller({ cards, now: () => t, routine: ["rb"] });
    const n = (id) => runs().filter((x) => x === id).length;
    const go = async (...a) => { await poller.tick(...a); await poller.idle(); };
    const both = (k, why) => { assert.strictEqual(n("rb"), k, `routine: ${why}`); assert.strictEqual(n("ob"), k, `ordinary: ${why}`); };
    await go("poll"); both(1, "priming poll reads");
    await go("reconcile"); await go("reconcile"); both(1, "unchanged, inside the window: skipped");
    t += 299999; await go("reconcile"); both(1, "299999 ms: still skipped");
    t += 1; await go("reconcile"); both(2, "300000 ms: read again");
    await go("reconcile"); both(2, "re-observed: skipped");
    stamp = "2026-12-04T10:01:00Z"; await go("reconcile"); both(3, "a changed updatedAt is read");
    await go("poll"); both(4, "a fallback poll reads");
    await go("heartbeat.run.status", "rb"); await go("heartbeat.run.status", "ob"); both(5, "an explicit event reads");
  });

  // Tech Lead round 2, R1: a named routine card whose handler is in flight is read again after it is let go.
  for (const type of ["heartbeat.run.queued", "heartbeat.run.status"]) {
    await check(`R2.1 ${type}: a named card in flight gets a fresh read after its handler releases, before the window expires`, async () => {
      const t = 1000;
      const cards = () => [{ id: "rb", identifier: "RB", status: "blocked", updatedAt: "2026-12-04T10:00:00Z", assigneeAgentId: ME.id }];
      const runGates = {};
      const { poller, runs } = boardPoller({ cards, now: () => t, routine: ["rb"], runGates });
      const g = runGate(); runGates.rb = g;
      await poller.tick("poll");
      await g.at;                       // the pre-event read is held
      await poller.tick(type, "rb");    // the event lands while it is in flight
      g.open();
      for (let i = 0; i < 50 && runs().length < 2; i++) { await poller.idle(); await tickOf(); }
      assert.strictEqual(runs().length, 2, "a fresh post-event read, without waiting 300000 ms");
      await poller.tick("reconcile"); await poller.idle();
      assert.strictEqual(runs().length, 2, "and then it is quiet again");
    });
  }

  // Tech Lead round 3, R1-R4: with every routine worker taken, a named card keeps its wake.
  for (const type of ["heartbeat.run.queued", "heartbeat.run.status"]) {
    await check(`R3 ${type}: both routine workers held, a named card gets a fresh read after release, before the window expires`, async () => {
      let t = 1000;
      const cards = () => ["r1", "r2"].map((id) => ({ id, identifier: id.toUpperCase(), status: "blocked", updatedAt: "2026-12-04T10:00:00Z", assigneeAgentId: ME.id }));
      const runGates = {};
      const { poller, runs } = boardPoller({ cards, now: () => t, routine: ["r1", "r2"], runGates });
      const n = (id) => runs().filter((x) => x === id).length;
      const g1 = runGate(), g2 = runGate(); runGates.r1 = g1; runGates.r2 = g2;
      await poller.tick("poll");
      await g1.at; await g2.at;          // both default workers hold pre-event reads
      await poller.tick(type, "r1");     // a new run on r1; status and updatedAt unchanged
      g1.open(); g2.open();
      for (let i = 0; i < 50 && n("r1") < 2; i++) { await poller.idle(); await tickOf(); }
      assert.strictEqual(n("r1"), 2, "a fresh post-event read of r1, without another wake or 300000 ms");
      assert.strictEqual(n("r2"), 1, "the wake stays on its card");
      await poller.tick("reconcile"); await poller.idle();
      assert.deepStrictEqual([n("r1"), n("r2")], [2, 1], "both read after their last event: quiet");
      t += 300000; await poller.tick("reconcile"); await poller.idle();
      assert.deepStrictEqual([n("r1"), n("r2")], [3, 2], "the window is still bounded");
    });
  }

  // Tech Lead round 4, R1/R2/R7/R8: waiting for a routine worker reads nothing.
  for (const type of ["heartbeat.run.queued", "heartbeat.run.status"]) {
    await check(`R4 ${type}: overlapping named wakes, serial pass busy and both workers held, settle; release reads both targets`, async () => {
      const live = ["o", "r1", "r2"];
      const cards = () => live.map((id) => ({ id, identifier: id.toUpperCase(), status: "todo", assigneeAgentId: ME.id }));
      const runGates = {}, lane = runGate();
      const { poller, runs, boardReads } = boardPoller({ cards, routine: ["r1", "r2", "r3", "r4"], runGates, gates: { 1: lane.wait } });
      const n = (id) => runs().filter((x) => x === id).length;
      const go = runGate(), g1 = runGate(), g2 = runGate(); Object.assign(runGates, { o: go, r1: g1, r2: g2 });
      const first = poller.tick("poll");
      await go.at; await g1.at; await g2.at;   // the serial pass and both default workers are held
      live.push("r3", "r4");                    // new runs expose two more routine cards
      const w3 = poller.tick(type, "r3");      // its lane read is held...
      await tickOf();
      await poller.tick(type, "r4");           // ...so this wake overlaps it
      lane.open(); await w3;
      for (let i = 0; i < 20; i++) await tickOf();
      const settled = boardReads();
      for (let i = 0; i < 200; i++) await tickOf();
      assert.deepStrictEqual(boardReads(), settled, "no board reads while every worker is taken");
      assert.ok(settled[0] <= 4, `bounded inbox reads before release (${settled[0]})`);
      assert.deepStrictEqual([n("r3"), n("r4")], [0, 0], "the targets wait for a worker");
      g1.open(); g2.open();
      for (let i = 0; i < 50 && (n("r3") < 1 || n("r4") < 1); i++) { await poller.idle(); await tickOf(); }
      assert.deepStrictEqual([n("r3"), n("r4")], [1, 1], "releasing capacity reads both targets");
      go.open(); await first; await poller.idle();
      const after = boardReads();
      for (let i = 0; i < 200; i++) await tickOf();
      assert.deepStrictEqual(boardReads(), after, "and then the board is quiet");
    });
  }

  // Tech Lead round 2, S3: a failed read is not recorded as quiet.
  await check("R2.2: a blocked card whose read failed is not skipped by the next reconcile, in either lane", async () => {
    const cards = () => ["rb", "ob"].map((id) => ({ id, identifier: id.toUpperCase(), status: "blocked", updatedAt: "2026-12-04T10:00:00Z", assigneeAgentId: ME.id }));
    const { poller, runs } = boardPoller({ cards, now: () => 1000, routine: ["rb"], runFails: { rb: 1, ob: 1 } });
    const n = (id) => runs().filter((x) => x === id).length;
    await poller.tick("poll"); await poller.idle();
    assert.deepStrictEqual([n("rb"), n("ob")], [1, 1], "first reads fail");
    await poller.tick("reconcile"); await poller.idle();
    assert.deepStrictEqual([n("rb"), n("ob")], [2, 2], "a failed read leaves the card unrecorded: reconcile reads it");
    await poller.tick("reconcile"); await poller.idle();
    assert.deepStrictEqual([n("rb"), n("ob")], [2, 2], "after a good read it is quiet");
  });

  await check("an extra board's events must be a boolean; false is kept, unset inherits", () => {
    const env = { PAPERCLIP_URL: "https://a.example.com", PAPERCLIP_API_KEY: "k", B_KEY: "k2", C_KEY: "k3", D_KEY: "k4",
      PAPERCLIP_EXTRA_BOARDS: JSON.stringify([
        { id: "b", url: "https://b.example.com", keyEnv: "B_KEY", events: false },
        { id: "c", url: "https://c.example.com", keyEnv: "C_KEY" },
        { id: "d", url: "https://d.example.com", keyEnv: "D_KEY", events: "no" },
      ]) };
    const { boards, problems } = paperclipBoards(env);
    assert.deepStrictEqual(boards.map((b) => [b.id, b.events]), [[null, undefined], ["b", false], ["c", undefined]]);
    assert.strictEqual(problems.length, 1);
    assert.match(problems[0], /events must be true or false/);
  });

  // The real ws library, against a local server shaped like Paperclip's.
  await check("against a real socket: the bearer key is accepted, run events wake, a refused key reconnects", async () => {
    const server = createServer();
    const wss = new WebSocketServer({ noServer: true });
    const seen = [];
    server.on("upgrade", (req, socket, head) => {
      seen.push({ url: req.url, auth: req.headers.authorization });
      if (req.headers.authorization !== "Bearer good") {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.send(JSON.stringify({ type: "heartbeat.run.queued", payload: { agentId: "agent-2" } }));
        ws.send(JSON.stringify({ type: "heartbeat.run.queued", payload: { agentId: "agent-1", runId: "r1" } }));
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${server.address().port}`;
    const run = (apiKey) => new Promise((resolve) => {
      const wakes = [], states = [];
      const ev = createLiveEvents({ url, apiKey, whoami: async () => ME, log: silent, WebSocket,
        onWake: (r) => { wakes.push(r); if (wakes.length === 2) { ev.stop(); resolve({ wakes, states }); } },
        onState: (s) => { states.push(s); if (s === RECONNECTING) { ev.stop(); resolve({ wakes, states }); } } });
      ev.start();
    });
    const good = await run("good");
    assert.deepStrictEqual(good.wakes, ["connected", "heartbeat.run.queued"]);
    assert.strictEqual(seen[0].url, "/api/companies/co-1/events/ws");
    const bad = await run("bad");
    assert.deepStrictEqual(bad.wakes, []);
    assert.strictEqual(bad.states[0], RECONNECTING);
    wss.close(); server.close();
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
