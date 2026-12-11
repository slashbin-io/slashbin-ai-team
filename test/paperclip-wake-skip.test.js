/**
 * A wake on a mirrored card whose source repo is in the configured lane starts
 * no model run and writes nothing; everything else wakes as before.
 */
const assert = require("assert");
const { mkdtempSync } = require("fs");
const { join } = require("path");
const { tmpdir } = require("os");
const { createPaperclipPoller } = require("../lib/paperclip");
const { createWakeSkip } = require("../lib/wake-skip");

let pass = 0, fail = 0;
async function check(label, fn) {
  try { await fn(); console.log(`  ok   ${label}`); pass++; }
  catch (e) { console.log(`  FAIL ${label}\n       ${e.message}`); fail++; }
}
const logs = [];
const log = { info(o, m) { logs.push({ level: "info", o, m }); }, warn(o, m) { logs.push({ level: "warn", o, m }); }, error() {}, child() { return log; } };
const ok = (v) => ({ ok: true, text: async () => JSON.stringify(v) });

function board(description, { depth = 1, wake = { wakeReason: "issue_commented" } } = {}) {
  const card = { id: "c-1", identifier: "SLA-7", title: "Release gate", status: "in_progress", assigneeAgentId: "agent-em",
    assigneeUserId: null, labels: [], createdAt: "2026-01-01T00:00:00Z", createdByAgentId: "agent-po", description, requestDepth: depth };
  const writes = [];
  const fetch = async (url, init = {}) => {
    const path = url.replace(/^.*\/api/, "");
    if (path === "/heartbeat-runs/r1") return ok({ id: "r1", contextSnapshot: wake });
    if (path === "/agents/me") return ok({ id: "agent-em", name: "Engineering Manager", companyId: "co-1" });
    if (path === "/companies/co-1/agents") return ok([{ id: "agent-em", name: "Engineering Manager" }]);
    if (path === "/agents/me/inbox-lite") return ok([{ id: card.id, status: card.status, unresolvedBlockerIssueIds: [] }]);
    const m = path.match(/^\/issues\/([^/]+)(\/[a-z]+)?$/);
    if (!m) return { ok: false, status: 404, text: async () => "" };
    if (init.method && init.method !== "GET") { writes.push({ path, method: init.method, body: init.body ? JSON.parse(init.body) : null, run: init.headers?.["x-paperclip-run-id"] }); return ok({}); }
    if (!m[2]) return ok({ ...card, blockedBy: [] });
    if (m[2] === "/activity") return ok([]);
    if (m[2] === "/comments") return ok([{ id: "c0", authorUserId: "user-1", createdAt: "2026-01-01T00:00:01Z", body: "Please release it." }]);
    if (m[2] === "/runs") return ok([{ id: "r1", agentId: "agent-em", status: "running" }]);
    return { ok: false, status: 404, text: async () => "" };
  };
  return { writes, fetch };
}
const ENV = { PAPERCLIP_WAKE_SKIP_URL: "https://registry.example.com/mcp", PAPERCLIP_WAKE_SKIP_LANE: "dispatched", PAPERCLIP_WAKE_SKIP_BEARER_ENV: "B", B: "tok" };
/** A registry stand-in: lanes by repo; `down` makes every lookup throw. */
const registry = ({ lanes = {}, down = false } = {}) => {
  const calls = [];
  return { calls, client: () => ({ call: async (tool, args) => { calls.push({ tool, args }); if (down) throw new Error("registry unreachable"); return { repo: args.repo, lane: lanes[args.repo] ?? "other" }; } }) };
};
async function run(description, reg, opts) {
  logs.length = 0;
  const b = board(description, opts);
  let answered = 0;
  const poller = createPaperclipPoller({ url: "https://board.example.com", apiKey: "k", stateFile: join(mkdtempSync(join(tmpdir(), "ws-")), "s.json"),
    log, fetch: b.fetch, answer: async () => { answered++; return "Done."; }, wakeSkip: createWakeSkip({ env: ENV, client: reg.client, log }) });
  await poller.tick();
  return { answered, writes: b.writes };
}

(async () => {
  await check("a mirrored card whose source repo is in the lane starts no run, writes nothing, logs one line", async () => {
    const reg = registry({ lanes: { "acme/api": "dispatched" } });
    const r = await run("source: acme/api#12\n\nBody", reg);
    assert.strictEqual(r.answered, 0);
    // The run is closed the quiet way (no comment, the card's own value written
    // back under the run) so the waiter ends and the execution slot is freed.
    assert.deepStrictEqual(r.writes.map((w) => [w.method, w.path, w.run, w.body]), [["PATCH", "/issues/c-1", "r1", { requestDepth: 1 }]]);
    const skips = logs.filter((l) => /wake skipped/.test(l.m));
    assert.strictEqual(skips.length, 1);
    assert.strictEqual(skips[0].o.paperclipTask, "SLA-7");
    assert.strictEqual(skips[0].o.source, "acme/api");
    assert.match(skips[0].o.reason, /dispatched/);
    assert.deepStrictEqual(reg.calls, [{ tool: "lane_for_repo", args: { repo: "acme/api" } }]);
  });

  await check("a skipped wake that needs a comment still ends its run, with one short note", async () => {
    const r = await run("source: acme/api#12", registry({ lanes: { "acme/api": "dispatched" } }), { wake: { wakeReason: "issue_assigned" } });
    assert.strictEqual(r.answered, 0);
    assert.deepStrictEqual(r.writes.map((w) => [w.method, w.path, w.run]), [["POST", "/issues/c-1/comments", "r1"]]);
  });

  // SLA-7059: the dispatcher hands a `blocked` hold to this seat and never
  // clears one itself, so skipping that wake dropped the step.
  await check("a lane card whose Next line hands this seat a hold to clear runs, and the registry is never asked", async () => {
    const reg = registry({ lanes: { "acme/api": "dispatched" } });
    const r = await run("stage blocked\nNext: Engineering Manager — clear the hold on acme/api#12\n\nsource: acme/api#12", reg);
    assert.strictEqual(r.answered, 1);
    assert.strictEqual(reg.calls.length, 0);
    assert.strictEqual(logs.filter((l) => /wake skipped/.test(l.m)).length, 0);
  });

  await check("a lane card whose Next line is a step the dispatcher runs (release gate) still skips", async () => {
    const r = await run("Next: Engineering Manager — run the release gate and apply `ready for prod release`\n\nsource: acme/api#12", registry({ lanes: { "acme/api": "dispatched" } }));
    assert.strictEqual(r.answered, 0);
  });

  await check("a hold handed to another seat still skips here", async () => {
    const r = await run("Next: Foreman — clear the hold on acme/api#12\n\nsource: acme/api#12", registry({ lanes: { "acme/api": "dispatched" } }));
    assert.strictEqual(r.answered, 0);
  });

  // Every handoff-label form the mirror writes: plain, bold with the colon inside, bold with it outside.
  for (const label of ["Next:", "**Next:**", "**Next**:"]) {
    const cases = [
      ["Engineering Manager — clear the hold on acme/api#12", 1],
      ["Engineering Manager — run the release gate and apply `ready for prod release`", 0],
      ["Foreman — clear the hold on acme/api#12", 0],
    ];
    for (const [step, answered] of cases) {
      await check(`${label} ${step.split(" — ")[0]} / ${step.split(" — ")[1].slice(0, 20)}: ${answered ? "runs" : "skips"}`, async () => {
        const r = await run(`${label} ${step}\n\nsource: acme/api#12`, registry({ lanes: { "acme/api": "dispatched" } }));
        assert.strictEqual(r.answered, answered);
      });
    }
  }

  await check("a card with no source line runs, and the registry is never asked", async () => {
    const reg = registry();
    const r = await run("Just a board task", reg);
    assert.strictEqual(r.answered, 1);
    assert.strictEqual(reg.calls.length, 0);
  });

  await check("a source repo in another lane runs", async () => {
    const r = await run("source: acme/web#3", registry({ lanes: { "acme/web": "human" } }));
    assert.strictEqual(r.answered, 1);
  });

  await check("an unreachable registry runs (fail open) and warns", async () => {
    const r = await run("source: acme/api#12", registry({ down: true }));
    assert.strictEqual(r.answered, 1);
    assert.ok(logs.some((l) => l.level === "warn" && /lookup failed/.test(l.m)));
  });

  await check("unset or partial settings build no skip", () => {
    const c = () => ({ call: async () => ({ lane: "x" }) });
    assert.strictEqual(createWakeSkip({ env: {}, client: c }), null);
    assert.strictEqual(createWakeSkip({ env: { ...ENV, PAPERCLIP_WAKE_SKIP_LANE: "" }, client: c }), null);
    assert.strictEqual(createWakeSkip({ env: { ...ENV, B: "" }, client: c }), null);
  });

  await check("answered lookups are cached for a minute, failures are not", async () => {
    let t = 0, calls = 0;
    const skip = createWakeSkip({ env: ENV, clock: () => t, client: () => ({ call: async () => { calls++; return { lane: "dispatched" }; } }) });
    const issue = { description: "source: acme/api#1" };
    await skip(issue); await skip(issue);
    assert.strictEqual(calls, 1);
    t = 61_000; await skip(issue);
    assert.strictEqual(calls, 2);
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
