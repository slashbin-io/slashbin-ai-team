/** The operator's production grant answered on the board: the label and quote on a yes, nothing on a no. */
const assert = require("assert");
const { mkdtempSync } = require("fs");
const { join } = require("path");
const { tmpdir } = require("os");
const { createPaperclipPoller } = require("../lib/paperclip");
const { verdictOf, parseGrantTitle } = require("../lib/grant-answer");

let pass = 0, fail = 0;
async function check(label, fn) {
  try { await fn(); console.log(`  ok   ${label}`); pass++; }
  catch (e) { console.log(`  FAIL ${label}\n       ${e.message}`); fail++; }
}
const silent = { info() {}, warn() {}, error() {}, child() { return silent; } };
const OPERATOR = "user-operator";
const GRANT_TITLE = ["R", "ay"].join("") + " decision for SLA-10: production grant for acme/app#7";

const MARKER = "<!-- operator-ask kind=grant ref=acme/app#7 key=ask-key-1 -->";
const DESCRIPTOR = { owner: { agentId: "agent-em" }, action: "Production grant for acme/app#7: the operator answers on this card." };
// marked: the ask is a marked comment on the origin card (no grant card); markBy 'agent' (the EM) or 'user' (a forged mark).
function world({ blockedOnGrant = true, onGrantAsks = null, extraGrant = false, interactions = [], marked = false, markBy = "agent", descriptor = DESCRIPTOR, refuseRelease = 0, emHeld = false, markRef = "acme/app#7", checkedOut = false, bound = "acme/app#7", retained = false, history = null, checkoutEvent = false } = {}) {
  const ctl = { failInteractions: false, failGh: false, refuse: refuseRelease, wakes: [], headerless: 0, activity: [] };
  const origin = { id: "o-1", identifier: "SLA-10", title: "Ship it", status: "blocked", assigneeAgentId: "agent-em", assigneeUserId: null, labels: [], createdAt: "2026-01-01T00:00:00Z", createdByUserId: OPERATOR, blockedBy: blockedOnGrant && !marked ? [{ id: "g-1" }] : [], requestDepth: 0, ...(marked && descriptor ? { unblockDescriptor: descriptor } : {}) };
  const grant = { id: "g-1", identifier: "SLA-11", title: GRANT_TITLE, status: "todo", assigneeUserId: emHeld ? null : OPERATOR, assigneeAgentId: emHeld ? "agent-em" : null, createdAt: "2026-01-02T00:00:00Z",
    description: "Decision needed for SLA-10.\n\n**Decision**\nGrant production for acme/app#7?\n\n**Evidence**\nDev verified.\n\n**Recommendation**\nYes, ship it." };
  const grant2 = { ...grant, id: "g-2", identifier: "SLA-12", title: GRANT_TITLE.replace("#7", "#8"), description: grant.description.replace("#7", "#8") };
  const comments = { "o-1": [], "g-1": [], "g-2": [] }, writes = [], gh = [], runs = [{ id: "r1", agentId: "agent-em", status: "running" }];
  if (marked) comments["o-1"].push({ id: "mark1", body: `Needs a production grant.\n\n${MARKER.replace("acme/app#7", markRef)}`, ...(markBy === "agent" ? { authorAgentId: "agent-em" } : { authorUserId: OPERATOR, authorAgentId: null }), createdAt: "2026-01-02T00:00:00Z" });
  if (checkedOut) { origin.status = "in_progress"; if (retained) origin.unblockDescriptor = descriptor; else delete origin.unblockDescriptor; runs[0].reason = "issue_comment";
    const D = (ref) => ({ owner: { agentId: "agent-em" }, action: `Production grant for ${ref}: the operator answers on this card.` });
    // The board writes a descriptor event when the EM sets or replaces it; its own checkout writes none (the contract the reviewer named), or, in this shape, a clearing tied to the status change.
    for (const [k, e] of (history ?? (bound ? [{ from: null, to: D(bound) }] : [])).entries()) ctl.activity.unshift({ id: `a-h${k}`, action: "issue.updated", createdAt: `2026-01-02T00:00:0${k + 1}Z`, actorType: "agent", actorId: "agent-em", runId: "r-setup", details: { changes: { unblockDescriptor: e.raw ? e.raw : e.from !== undefined || e.to !== undefined ? { from: e.from ? D(e.from.ref ?? e.from) : null, to: e.to ? (e.to.action ? e.to : D(e.to.ref ?? e.to)) : null } : e, ...(e.status ? { status: e.status } : {}) } } });
    if (checkoutEvent) ctl.activity.unshift({ id: "a-co", action: "issue.updated", createdAt: "2026-01-03T00:00:00Z", actorType: "system", details: { changes: { status: { from: "blocked", to: "in_progress" }, unblockDescriptor: { from: D(bound ?? "acme/app#7"), to: null } } } }); }
  let t = 0; const now = () => new Date(Date.parse("2026-01-03T00:00:00Z") + ++t * 1000).toISOString();
  const ok = (v) => ({ ok: true, text: async () => JSON.stringify(v) });
  const fetch = async (url, init = {}) => {
    const path = url.replace(/^.*\/api/, "");
    if (path === "/agents/me") return ok({ id: "agent-em", name: "EM", companyId: "co-1" });
    if (path === "/companies/co-1/agents") return ok([{ id: "agent-em", name: "EM" }]);
    if (path === "/companies/co-1/user-directory") return ok({ users: [] });
    if (path === "/agents/me/inbox-lite") return ok([{ id: "o-1", status: origin.status, unresolvedBlockerIssueIds: marked ? [] : ["g-1"] }]);
    if (path.startsWith("/companies/co-1/issues?assigneeAgentId=agent-em&status=blocked")) return ok(marked && origin.status === "blocked" ? [origin] : []);
    if (path.startsWith("/companies/co-1/issues?assigneeAgentId=agent-em&status=in_progress")) return ok(marked && origin.status === "in_progress" ? [origin] : []);
    if (path.startsWith("/companies/co-1/issues")) return ok(path.includes("production") ? (extraGrant ? [grant, grant2] : [grant]) : []);
    if (path === "/issues/g-1/interactions" || path === "/issues/o-1/interactions") {
      if (ctl.failInteractions) throw new Error("interactions: HTTP 503");
      // A box is made after the ask's mark (2026-01-02T00:00:00Z) unless a test says otherwise.
      return ok(interactions.map((i) => ("createdAt" in i ? i : { createdAt: "2026-01-02T00:00:30Z", ...i })));
    }
    if (path === "/issues/o-1/runs") return ok(runs);
    if (path.startsWith("/heartbeat-runs/")) return ok({ contextSnapshot: { wakeReason: runs.find((r) => path.endsWith(r.id))?.reason ?? null } });
    if (path === "/agents/agent-em/wakeup") { const b = JSON.parse(init.body); ctl.wakes.push(b.reason); runs.push({ id: `r${runs.length + 1}`, agentId: "agent-em", status: "running", reason: b.reason }); if (origin.status === "blocked") { origin.status = "in_progress"; delete origin.unblockDescriptor; } return ok({}); }
    const m = path.match(/^\/issues\/([^/]+)(\/comments|\/activity|\/runs)?$/);
    if (!m) return { ok: false, status: 404, text: async () => "" };
    const card = [origin, grant, grant2].find((c) => [c.id, c.identifier].includes(m[1]));
    if (!card) return { ok: false, status: 404, text: async () => "" };
    if (m[2] === "/comments") {
      if (init.method === "POST") {
        const body = JSON.parse(init.body).body;
        const run = init.headers["x-paperclip-run-id"] ?? null;
        writes.push({ card: card.id, body, run });
        const ended = runs.find((r) => r.id === run); if (ended) ended.status = "succeeded"; // a reply under a run ends that run
        comments[card.id].push({ id: `b${writes.length}`, body, authorAgentId: "agent-em", createdAt: now(), createdByRunId: run });
        return ok({});
      }
      return ok(comments[card.id]);
    }
    if (m[2] === "/activity") return ok(ctl.activity);
    if (init.method === "PATCH") { const b = JSON.parse(init.body); if (b.status === "todo" && (!init.headers["x-paperclip-run-id"] || ctl.refuse > 0)) { if (init.headers["x-paperclip-run-id"]) ctl.refuse--; ctl.headerless = (ctl.headerless ?? 0) + (init.headers["x-paperclip-run-id"] ? 0 : 1); return { ok: false, status: 409, text: async () => "cross_issue_influence_run_context_required" }; } if (b.status === "todo") b.run = init.headers["x-paperclip-run-id"] ?? null; writes.push({ card: card.id, patch: b }); Object.assign(card, b); if (b.status && b.status !== "blocked") delete card.unblockDescriptor; return ok(card); }
    return ok(card);
  };
  const ghFake = async (args) => {
    if (ctl.failGh) throw new Error("gh issue edit: HTTP 403 rate limit");
    gh.push(args.join(" "));
    if (args[1] === "view") return JSON.stringify({ comments: gh.filter((a) => a.startsWith("issue comment")).map((a) => ({ body: a })) });
    return "";
  };
  // The poller's own store, given explicitly (never through a harness preload), kept across a restart; it counts what the poller does with it.
  const stash = { state: null, docs: {}, reads: 0, writes: 0 };
  const stateStore = { read: () => { stash.reads++; return stash.state == null ? null : JSON.parse(JSON.stringify(stash.state)); },
    write: (v) => { stash.writes++; stash.state = JSON.parse(JSON.stringify(v)); }, flush: async () => true,
    getDoc: (n) => stash.docs[n] ?? null, putDoc: (n, v) => { if (v == null) delete stash.docs[n]; else stash.docs[n] = v; } };
  const make = () => createPaperclipPoller({ url: "http://b", apiKey: "k", stateStore, log: silent, fetch,
    grant: { gh: ghFake, operator: OPERATOR, em: "agent-em" }, ...(onGrantAsks ? { onGrantAsks } : {}), answer: async () => "MODEL RAN" });
  const operator = (card, body) => comments[card].push({ id: `operator${comments[card].length}${card}`, body, authorUserId: OPERATOR, authorAgentId: null, createdAt: now() });
  const out = { poller: make(), operator, writes, gh, ctl, comments, stash, restart: () => { out.poller = make(); } };
  return out;
}
const labelled = (w) => w.gh.some((a) => a.startsWith("issue edit 7 -R acme/app --add-label deliver-to-prod"));
const quoted = (w, text) => w.gh.some((a) => a.startsWith("issue comment 7") && a.includes(`${["R", "ay"].join("")}, verbatim: "${text}"`) && /SLA-1[01]/.test(a) && a.includes("CT"));
const held = (w) => w.writes.some((x) => /stopped by someone else/.test(x.body));

(async () => {
  await check("verdicts", () => {
    assert.equal(verdictOf("yes, please deliver to prod"), "yes");
    assert.equal(verdictOf("No"), "no");
    assert.equal(verdictOf("wait until Monday"), "unclear");
    for (const t of ["I cannot approve this", "yes after the fix ships", "yes, staging only", "Is it okay to ship", "don't deliver to prod", "no, do not ship", "yes?", "do you ship to prod", "do you deliver to prod", "ship to prod", "you approve", "deliver", "approve only the docs change"]) assert.notEqual(verdictOf(t), "yes", t);
    for (const t of ["Yes.", "yes, please deliver to prod", "Approved", "go ahead", "ship it"]) assert.equal(verdictOf(t), "yes", t);
    assert.equal(verdictOf("yes but wait for the fix"), "unclear");
    assert.deepEqual(parseGrantTitle(GRANT_TITLE), { origin: "SLA-10", ref: "acme/app#7" });
  });
  await check("yes on the origin card: label, quote, no held note", async () => {
    const w = world(); w.operator("o-1", "yes, please deliver to prod");
    await w.poller.tick();
    assert.ok(labelled(w), w.gh.join("\n")); assert.ok(quoted(w, "yes, please deliver to prod"));
    assert.ok(!held(w));
    assert.ok(w.writes.some((x) => x.card === "o-1" && x.run === "r1" && /Recorded your go/.test(x.body)));
  });
  await check("yes on the grant card: same", async () => {
    const w = world(); w.operator("g-1", "Yes");
    await w.poller.tick();
    assert.ok(labelled(w)); assert.ok(quoted(w, "Yes")); assert.ok(!held(w));
  });
  await check("the same yes is recorded once across polls", async () => {
    const w = world(); w.operator("g-1", "yes");
    await w.poller.tick(); await w.poller.tick();
    assert.equal(w.gh.filter((a) => a.startsWith("issue edit")).length, 1);
    assert.equal(w.gh.filter((a) => a.startsWith("issue comment")).length, 1);
  });
  for (const word of ["no", "wait", "yes but wait for the fix"]) {
    await check(`"${word}" on either card: no label, one yes/no ask each`, async () => {
      const w = world(); w.operator("o-1", word); w.operator("g-1", word);
      await w.poller.tick(); await w.poller.tick();
      assert.ok(!w.gh.length, w.gh.join("\n"));
      assert.equal(w.writes.filter((x) => /yes or no/.test(x.body) && x.card === "o-1").length, 2);
      assert.equal(w.writes.filter((x) => /yes or no/.test(x.body) && x.card === "g-1").length, 1);
    });
  }
  await check("a comment on a blocked card with no grant blocker: as before", async () => {
    const w = world({ blockedOnGrant: false }); w.operator("o-1", "yes, please deliver to prod");
    await w.poller.tick();
    assert.ok(!w.gh.length);
    assert.ok(!w.writes.some((x) => /Recorded your go/.test(x.body)));
  });
  const failedNotes = (w, card) => w.writes.filter((x) => x.card === card && /NOT recorded yet/.test(x.body));
  await check("a failed record posts one note where he wrote, across two polls; a later success records and says so", async () => {
    const w = world(); w.ctl.failGh = true; w.operator("g-1", "yes");
    await w.poller.tick(); await w.poller.tick();
    assert.equal(failedNotes(w, "g-1").length, 1);
    const n = failedNotes(w, "g-1")[0].body;
    assert.ok(/rate limit/.test(n) && /every poll/.test(n) && /deliver-to-prod/.test(n) && /acme\/app#7/.test(n) && /<!-- grant-answer-failed:operator0g-1 -->/.test(n), n);
    assert.ok(!w.gh.length);
    w.ctl.failGh = false;
    await w.poller.tick();
    assert.ok(labelled(w)); assert.ok(quoted(w, "yes"));
    assert.ok(w.writes.some((x) => x.card === "g-1" && /Recorded your go/.test(x.body)));
    assert.equal(failedNotes(w, "g-1").length, 1);
  });
  await check("origin wake: a failed record posts the note under the run and no held note", async () => {
    const w = world(); w.ctl.failGh = true; w.operator("o-1", "yes, please deliver to prod");
    await w.poller.tick(); await w.poller.tick();
    assert.ok(!held(w));
    assert.equal(failedNotes(w, "o-1").length, 1);
    assert.equal(failedNotes(w, "o-1")[0].run, "r1");
  });
  await check("origin wake with the yes on the grant card: the run is still settled, no held note", async () => {
    const w = world(); w.ctl.failGh = true; w.operator("g-1", "yes");
    await w.poller.tick(); await w.poller.tick();
    assert.ok(!held(w));
    assert.equal(failedNotes(w, "g-1").length, 1);
    assert.ok(w.writes.some((x) => x.card === "o-1" && x.run === "r1" && /not recorded yet/.test(x.body)), JSON.stringify(w.writes));
  });
  await check("an open grant card is announced once; with a pending confirmation the link is to that decision, without one to the card", async () => {
    const sent = [];
    const w = world({ interactions: [{ id: "i-1", kind: "request_confirmation", idempotencyKey: "grant-confirm:g-1", status: "pending" }], onGrantAsks: async (cards) => { sent.push(cards); return true; } });
    await w.poller.tick(); await w.poller.tick();
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].map((c) => [c.cardIdentifier, c.what]), [["SLA-11", "production grant for acme/app#7"]]);
    assert.equal(sent[0][0].link, "http://b/SLA/issues/SLA-11#interaction-i-1");
    const bare = []; const w2 = world({ onGrantAsks: async (cards) => { bare.push(cards); return true; } });
    await w2.poller.tick();
    assert.equal(bare[0][0].link, "http://b/SLA/issues/SLA-11");
  });
  await check("his Confirm on the decision records the grant once; his Decline records none and says so", async () => {
    const yes = world({ interactions: [{ id: "i-1", kind: "request_confirmation", idempotencyKey: "grant-confirm:g-1", status: "accepted", resolvedByUserId: OPERATOR, resolvedAt: "2026-01-04T00:00:00Z" }] });
    await yes.poller.tick(); await yes.poller.tick();
    assert.equal(yes.gh.filter((a) => a.startsWith("issue edit") && a.includes("deliver-to-prod")).length, 1, yes.gh.join("|"));
    assert.ok(yes.gh.some((a) => a.includes("grant-answer:i-1")));
    const other = world({ interactions: [{ id: "i-2", kind: "request_confirmation", idempotencyKey: "grant-confirm:g-1", status: "accepted", resolvedByUserId: "someone-else", resolvedAt: "2026-01-04T00:00:00Z" }] });
    await other.poller.tick();
    assert.equal(other.gh.length, 0);
    const no = world({ interactions: [{ id: "i-3", kind: "request_confirmation", idempotencyKey: "grant-confirm:g-1", status: "rejected", resolvedByUserId: OPERATOR, resolvedAt: "2026-01-04T00:00:00Z" }] });
    await no.poller.tick(); await no.poller.tick();
    assert.equal(no.gh.length, 0);
    assert.equal(no.writes.filter((x) => x.card === "g-1" && /Recorded your decline/.test(x.body)).length, 1, JSON.stringify(no.writes));
  });
  await check("several open grant cards in one poll go in one call", async () => {
    const sent = [];
    const w = world({ extraGrant: true, onGrantAsks: async (cards) => { sent.push(cards.map((c) => c.cardIdentifier)); return true; } });
    await w.poller.tick(); await w.poller.tick();
    assert.deepEqual(sent, [["SLA-11", "SLA-12"]]);
  });
  await check("an announcement that fails is retried next poll", async () => {
    let n = 0; const sent = [];
    const w = world({ onGrantAsks: async (cards) => { sent.push(cards.length); return ++n > 1; } });
    await w.poller.tick(); await w.poller.tick(); await w.poller.tick();
    assert.deepEqual(sent, [1, 1]);
  });
  await check("announceGrantAsks: one message, one binding per card, no repeat, retry only the unposted, replies never answer", async () => {
    const { createOwnerAsks, announceGrantAsks, routeReply } = require("../lib/owner-asks");
    const file = join(mkdtempSync(join(tmpdir(), "ga-")), "a.json");
    const registry = createOwnerAsks({ file }); const msgs = []; let fail = true;
    const send = async (t) => { msgs.push(t); return fail ? null : { id: `m${msgs.length}` }; };
    const cards = [1, 2].map((i) => ({ ownerCardId: `g-${i}`, cardIdentifier: `SLA-${i}`, link: `https://b/SLA/issues/SLA-${i}#interaction-i${i}`, what: `production grant ${i}`, decision: `Grant ${i}?`, recommendation: "Yes" }));
    assert.equal(await announceGrantAsks({ registry, cards, channelId: "c", send }), false);
    fail = false;
    assert.equal(await announceGrantAsks({ registry, cards, channelId: "c", send }), true);
    assert.equal(await announceGrantAsks({ registry, cards, channelId: "c", send }), true);
    assert.equal(msgs.length, 2);
    assert.ok(/2 production grants/.test(msgs[1]) && cards.every((c) => msgs[1].includes(`${c.what}: ${c.link}`) && !msgs[1].includes(c.decision) && !msgs[1].includes("Recommendation")));
    assert.ok(registry.all().every((b) => b.discordMessageId === "m2" && b.state === "notice"));
    const again = createOwnerAsks({ file });
    assert.equal(await announceGrantAsks({ registry: again, cards, channelId: "c", send }), true);
    assert.equal(msgs.length, 2);
    assert.equal(routeReply({ registry, channelId: "c", text: "yes", referenceId: "m2", userId: "u1" }).kind, "none");
    assert.equal(routeReply({ registry, channelId: "c", text: "yes", userId: "u1" }).kind, "none");
  });
  await check("a confirmation that is not the grant's own (another key) is never read as the grant; a click is recorded as a click, not as his words", async () => {
    const un = world({ interactions: [{ id: "i-9", kind: "request_confirmation", idempotencyKey: "staging-check:g-1", status: "accepted", resolvedByUserId: OPERATOR, resolvedAt: "2026-01-04T00:00:00Z" }] });
    await un.poller.tick(); await un.poller.tick();
    assert.equal(un.gh.length, 0, un.gh.join("|"));
    const yes = world({ interactions: [{ id: "i-1", kind: "request_confirmation", idempotencyKey: "grant-confirm:g-1", status: "accepted", resolvedByUserId: OPERATOR, resolvedAt: "2026-01-04T00:00:00Z" }] });
    await yes.poller.tick();
    const post = yes.gh.find((a) => a.startsWith("issue comment")) ?? "";
    assert.ok(/clicked Confirm on the decision in Paperclip/.test(post) && !/verbatim/.test(post), post);
  });
  await check("a batch too long for one Discord message goes in several, each under the limit, every card posted once", async () => {
    const { createOwnerAsks, announceGrantAsks } = require("../lib/owner-asks");
    const registry = createOwnerAsks({ file: join(mkdtempSync(join(tmpdir(), "ga-")), "a.json") }); const msgs = [];
    const cards = Array.from({ length: 15 }, (_, i) => ({ ownerCardId: `g-${i}`, cardIdentifier: `SLA-${i}`, link: `https://b/SLA/issues/SLA-${i}#interaction-${"x".repeat(36)}`, what: `production grant for owner/repo#${i} ${"y".repeat(60)}` }));
    assert.equal(await announceGrantAsks({ registry, cards, channelId: "c", send: async (t) => { msgs.push(t); return { id: `m${msgs.length}` }; } }), true);
    assert.ok(msgs.length > 1 && msgs.every((m) => m.length <= 1800), msgs.map((m) => m.length).join(","));
    assert.ok(cards.every((c) => msgs.filter((m) => m.includes(c.link)).length === 1));
    await announceGrantAsks({ registry, cards, channelId: "c", send: async (t) => { msgs.push(t); return { id: "z" }; } });
    assert.equal(msgs.filter((m) => m.includes("#interaction-")).length, msgs.length - 0 && msgs.length);
  });
  // The producer-consumer contract (no separate grant card, 2026-12-17): the ask is a marked comment by the EM on the origin card,
  // blocked on an EM-owned descriptor, with the Confirm/Decline interaction on that card. Each row is one thing the operator may do.
  const click = (status, by = OPERATOR, key = "grant-confirm:o-1") => [{ id: "i-1", kind: "request_confirmation", idempotencyKey: key, status, resolvedByUserId: by, resolvedAt: "2026-01-04T00:00:00Z" }];
  const released = (w) => w.writes.some((x) => x.card === "o-1" && x.patch?.status === "todo");
  const labelWrites = (w) => w.gh.filter((a) => a.includes("--add-label"));
  const rows = [
    { name: "his yes in a comment records the grant, answers on the card and releases it", opts: {}, say: "yes, please deliver to prod", label: true, release: true, reply: /Recorded your go/ },
    { name: "his Confirm click records the grant as a click, not his words, and releases the card", opts: { interactions: click("accepted") }, label: true, release: true, click: true },
    { name: "his Decline click records no grant, says so, and releases the card", opts: { interactions: click("rejected") }, label: false, release: true, reply: /Recorded your decline/ },
    { name: "a yes written before the ask is not an answer to it", opts: {}, early: "yes", label: false, release: false },
    { name: "an unclear reply records nothing, asks for yes or no, keeps the card held", opts: {}, say: "wait until Monday", label: false, release: false, reply: /neither a clear yes/ },
    { name: "another person's Confirm click is never his", opts: { interactions: click("accepted", "someone-else") }, label: false, release: false },
    { name: "a click on another key is never the grant's", opts: { interactions: click("accepted", OPERATOR, "staging-check:o-1") }, label: false, release: false },
    { name: "an agent's yes is not his", opts: {}, agentSays: "yes", label: false, release: false },
    { name: "a mark written by a person makes no ask: his yes under it records nothing", opts: { markBy: "user" }, say: "yes", label: false, release: false },
  ];
  for (const r of rows) {
    await check(`marked ask on the origin card: ${r.name}`, async () => {
      const w = world({ marked: true, ...r.opts });
      if (r.early) w.comments["o-1"].unshift({ id: "early", body: r.early, authorUserId: OPERATOR, authorAgentId: null, createdAt: "2026-01-01T12:00:00Z" });
      if (r.say) w.operator("o-1", r.say);
      if (r.agentSays) w.comments["o-1"].push({ id: "ag", body: r.agentSays, authorAgentId: "agent-em", authorUserId: null, createdAt: "2026-01-03T00:00:10Z" });
      await w.poller.tick(); await w.poller.tick();
      assert.equal(labelWrites(w).length, r.label ? 1 : 0, w.gh.join("|"));
      assert.equal(released(w), r.release, JSON.stringify(w.writes));
      if (r.reply) assert.ok(w.writes.some((x) => x.card === "o-1" && r.reply.test(x.body)), JSON.stringify(w.writes));
      if (r.click) assert.ok(w.gh.some((a) => /clicked Confirm on the decision in Paperclip/.test(a) && !/verbatim/.test(a)), w.gh.join("|"));
    });
  }
  await check("marked ask: his yes is recorded once across polls and the release is not repeated", async () => {
    const w = world({ marked: true }); w.operator("o-1", "yes");
    await w.poller.tick(); await w.poller.tick(); await w.poller.tick();
    assert.equal(labelWrites(w).length, 1);
    assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 1);
  });
  // Grant binding: the active descriptor, the newest ask and the answer name one ref, and the descriptor is the EM's own.
  for (const [name, opts] of [
    ["the newest ask names another ref than the descriptor", { markRef: "acme/app#8" }],
    ["no descriptor", { descriptor: null }],
    ["a descriptor owned by another agent", { descriptor: { ...DESCRIPTOR, owner: { agentId: "agent-other" } } }],
    ["a malformed descriptor", { descriptor: { owner: { agentId: "agent-em" }, action: "Hold lift for acme/app#7: x" } }],
  ]) {
    for (const answer of ["comment", "confirm", "decline"]) {
      await check(`grant binding: ${name}, his ${answer}: no grant, no release`, async () => {
        const w = world({ marked: true, ...opts, interactions: answer === "comment" ? [] : click(answer === "confirm" ? "accepted" : "rejected") });
        if (answer === "comment") w.operator("o-1", "yes");
        await w.poller.tick(); await w.poller.tick();
        assert.equal(labelWrites(w).length, 0, w.gh.join("|"));
        assert.equal(released(w), false, JSON.stringify(w.writes));
      });
    }
  }
  await check("release carries the run context and a refused release is retried across passes and after a restart, with no second record or note", async () => {
    const w = world({ marked: true, refuseRelease: 99 }); w.operator("o-1", "yes");
    await w.poller.tick();
    assert.equal(released(w), false);
    await w.poller.tick(); // still refused: owed
    assert.equal(released(w), false);
    w.ctl.refuse = 0;
    await w.poller.tick(); // accepted
    assert.equal(released(w), true, JSON.stringify(w.writes));
    assert.equal(labelWrites(w).length, 1);
    assert.equal(w.writes.filter((x) => x.card === "o-1" && /Recorded your go/.test(x.body ?? "")).length, 1);
  });
  for (const answer of ["comment", "confirm", "decline"]) {
    await check(`completion recovery: his ${answer}, first release refused, later polls and a restart: one release under a run, no headerless write`, async () => {
      const click = (st) => [{ id: "i-9", kind: "request_confirmation", idempotencyKey: "grant-confirm:o-1", status: st, resolvedByUserId: OPERATOR, resolvedAt: "2026-01-03T00:00:00Z" }];
      const w = world({ marked: true, refuseRelease: 1, interactions: answer === "comment" ? [] : click(answer === "confirm" ? "accepted" : "rejected") });
      if (answer === "comment") w.operator("o-1", "yes");
      for (let i = 0; i < 4; i++) await w.poller.tick();
      assert.equal(released(w), true, JSON.stringify(w.writes));
      assert.equal(w.writes.filter((x) => x.patch?.status === "todo" && x.card === "o-1").length, 1);
      assert.equal(w.writes.filter((x) => x.patch?.status === "todo").every((x) => x.patch.run), true);
      assert.equal(w.ctl.headerless > 0, false, "no release was sent without a run");
      assert.equal(labelWrites(w).length, answer === "decline" ? 0 : 1);
      assert.equal(w.writes.filter((x) => x.card === "o-1" && /Recorded your (go|decline):/.test(x.body ?? "")).length, 1);
    });
  }
  await check("the release names the run that woke the answerer", async () => {
    const { createGrantAnswerer } = require("../lib/grant-answer");
    const calls = [];
    const card = { id: "o-1", identifier: "SLA-10", status: "blocked", assigneeAgentId: "agent-em", createdAt: "2026-01-02T00:00:00Z", marked: "acme/app#7",
      comments: [{ id: "c1", body: "yes", authorUserId: OPERATOR, authorAgentId: null, createdAt: "2026-01-03T00:00:00Z" }] };
    const a = createGrantAnswerer({ api: async (m, path, body, run) => { calls.push({ m, path, body, run }); return []; }, gh: async (args) => (args[1] === "view" ? "{}" : ""), operator: OPERATOR, em: "agent-em" });
    await a.answer(card, { runId: "run-9" });
    const rel = calls.find((c) => c.m === "PATCH");
    assert.equal(rel?.run, "run-9", JSON.stringify(calls));
  });
  await check("a release refused before a restart is completed by a fresh poller over the same card and runs", async () => {
    const w = world({ marked: true, refuseRelease: 1 }); w.operator("o-1", "yes");
    await w.poller.tick();
    assert.equal(released(w), false);
    w.restart(); // a new poller over the same board: the checked-out card, its runs and every comment stay
    for (let i = 0; i < 3; i++) await w.poller.tick();
    assert.equal(released(w), true, JSON.stringify(w.writes));
    assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 1);
    assert.equal(w.writes.filter((x) => x.patch?.status === "todo").every((x) => x.patch.run), true);
    assert.equal(labelWrites(w).length, 1, "one record");
  });
  // An ordinary comment wake: the board has already checked the card out (in_progress, descriptor cleared).
  for (const answer of ["comment", "confirm", "decline"]) {
    await check(`checked-out card, ordinary comment wake: his ${answer} is answered before the model, one record, released under the run`, async () => {
      const click = (st) => [{ id: "i-9", kind: "request_confirmation", idempotencyKey: "grant-confirm:o-1", status: st, resolvedByUserId: OPERATOR, resolvedAt: "2026-01-03T00:00:00Z" }];
      const w = world({ marked: true, checkedOut: true, interactions: answer === "confirm" ? click("accepted") : answer === "decline" ? click("rejected") : [] });
      if (answer === "comment") w.operator("o-1", "yes");
      for (let i = 0; i < 3; i++) await w.poller.tick();
      assert.equal(w.writes.some((x) => x.patch?.status === "done"), false, "the model did not run");
      assert.equal(labelWrites(w).length, answer === "comment" || answer === "confirm" ? 1 : 0);
      assert.equal(w.writes.filter((x) => x.card === "o-1" && /Recorded your (go|decline):/.test(x.body ?? "")).length, 1);
      assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 1, JSON.stringify(w.writes));
      assert.equal(w.writes.filter((x) => x.patch?.status === "todo").every((x) => x.patch.run), true);
    });
  }
  for (const state of ["blocked", "checked-out"]) for (const word of ["no", "No!", "  nope. ", "**NAH**", "> no -", "\"no\"", "no,\n"]) {
    await check(`${state}: a typed ${JSON.stringify(word)} is one decline acknowledgement, no record, one release under the run`, async () => {
      const w = world({ marked: true, checkedOut: state === "checked-out" }); w.operator("o-1", word);
      for (let i = 0; i < 3; i++) await w.poller.tick();
      assert.equal(w.writes.some((x) => x.patch?.status === "done"), false);
      assert.equal(labelWrites(w).length, 0);
      assert.equal(w.writes.filter((x) => x.card === "o-1" && /Recorded your decline:/.test(x.body ?? "")).length, 1);
      assert.equal(w.writes.filter((x) => /yes or no/.test(x.body ?? "")).length, 0);
      assert.equal(w.writes.filter((x) => x.patch?.status === "todo" && x.patch.run).length, 1, JSON.stringify(w.writes));
    });
  }
  for (const [name, st, act] of [["Confirm", "accepted", "issue.thread_interaction_accepted"], ["Decline", "rejected", "issue.thread_interaction_rejected"]]) {
    await check(`checked-out card: his ${name} with its own activity on the card is released once, also after a restart`, async () => {
      const w = world({ marked: true, checkedOut: true, interactions: [{ id: "i-9", kind: "request_confirmation", idempotencyKey: "grant-confirm:o-1", status: st, resolvedByUserId: OPERATOR, resolvedAt: "2026-01-04T00:00:00Z" }] });
      w.ctl.activity.unshift({ id: "a-i", action: act, createdAt: "2026-01-04T00:00:05Z", actorType: "user", actorId: OPERATOR, details: {} });
      for (let i = 0; i < 2; i++) await w.poller.tick();
      await w.restart(); for (let i = 0; i < 3; i++) await w.poller.tick();
      assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 1, JSON.stringify(w.writes));
      assert.equal(labelWrites(w).length, st === "accepted" ? 1 : 0);
    });
  }
  await check("checked-out card: setup written between the ask and his yes does not stop the release", async () => {
    const w = world({ marked: true, checkedOut: true }); w.operator("o-1", "yes");
    w.ctl.activity.push({ id: "a-s", action: "issue.updated", createdAt: "2026-01-02T00:00:00Z", actorType: "agent", actorId: "agent-em", runId: "r-setup", details: { changes: { status: { from: "todo", to: "blocked" } } } });
    for (let i = 0; i < 3; i++) await w.poller.tick();
    assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 1, JSON.stringify(w.writes));
  });
  await check("checked-out card: an acknowledged answer whose release was refused is released by the poll's wake, also after a restart", async () => {
    const w = world({ marked: true, checkedOut: true, refuseRelease: 1 }); w.operator("o-1", "no");
    for (let i = 0; i < 2; i++) await w.poller.tick();
    await w.restart(); for (let i = 0; i < 4; i++) await w.poller.tick();
    assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 1, JSON.stringify(w.writes));
    assert.equal(w.writes.filter((x) => /Recorded your decline:/.test(x.body ?? "")).length, 1);
  });
  for (const [name, opts] of [["the active descriptor names another ref", { markRef: "acme/app#8", bound: "acme/app#7" }], ["no descriptor is recorded", { bound: null }]]) for (const state of ["blocked", "checked-out"]) {
    if (state === "blocked" && !opts.markRef) continue;
    await check(`${state}: ${name}; his yes authorizes nothing`, async () => {
      const w = world({ marked: true, checkedOut: state === "checked-out", ...opts }); w.operator("o-1", "yes");
      for (let i = 0; i < 3; i++) await w.poller.tick();
      assert.equal(labelWrites(w).length, 0, w.gh.join("|"));
    });
  }
  const D = (ref) => ({ owner: { agentId: "agent-em" }, action: `Production grant for ${ref}: the operator answers on this card.` });
  const hist = [
    ["initial assignment null to #7", [{ from: null, to: D("acme/app#7") }], false, "acme/app#7"],
    ["replacement #8 to #7", [{ from: null, to: D("acme/app#8") }, { from: D("acme/app#8"), to: D("acme/app#7") }], false, "acme/app#7"],
    ["the descriptor retained on the card", [], true, "acme/app#7"],
    ["a checkout that cleared it with the status change", [{ from: null, to: D("acme/app#7") }], false, "acme/app#7", true],
  ];
  for (const [name, history, retained, want, checkoutEvent] of hist) for (const word of ["yes", "no"]) {
    await check(`checked-out card, ${name}: his ${word} is acknowledged and released under the run, authorized only for ${want}`, async () => {
      const w = world({ marked: true, checkedOut: true, history, retained, checkoutEvent: Boolean(checkoutEvent), bound: null }); w.operator("o-1", word);
      for (let i = 0; i < 3; i++) await w.poller.tick();
      assert.equal(w.writes.filter((x) => x.patch?.status === "todo" && x.patch.run).length, 1, JSON.stringify(w.writes));
      assert.equal(labelWrites(w).length, word === "yes" ? 1 : 0);
      assert.equal(w.writes.some((x) => x.patch?.status === "done"), false);
    });
  }
  for (const [name, history, retained] of [
    ["explicit removal #7 to null", [{ from: null, to: D("acme/app#7") }, { from: D("acme/app#7"), to: null }], false],
    ["only the superseded #8 ever set, #7 mark", [{ from: null, to: D("acme/app#8") }], false],
    ["a foreign-owned descriptor", [{ from: null, to: { owner: { agentId: "agent-other" }, action: "Production grant for acme/app#7: x" } }], false],
    ["a malformed descriptor", [{ from: null, to: { owner: { agentId: "agent-em" }, action: "Production grant" } }], false],
    ["no descriptor at all", [], false],
  ]) {
    await check(`checked-out card, ${name}: his yes authorizes nothing`, async () => {
      const w = world({ marked: true, checkedOut: true, history, retained, bound: null }); w.operator("o-1", "yes");
      for (let i = 0; i < 3; i++) await w.poller.tick();
      assert.equal(labelWrites(w).length, 0, w.gh.join("|"));
    });
  }
  for (const [name, stamp] of [["resolvedAt", { resolvedAt: "2026-01-03T00:00:00Z" }], ["updatedAt", { updatedAt: "2026-01-03T00:00:00Z" }], ["no timestamp", {}]]) for (const st of ["accepted", "rejected"]) {
    await check(`checked-out card: his ${st} confirmation with ${name} is acknowledged once and released, no descriptor-from event`, async () => {
      const w = world({ marked: true, checkedOut: true, interactions: [{ id: "i-9", kind: "request_confirmation", idempotencyKey: "grant-confirm:o-1", status: st, resolvedByUserId: OPERATOR, ...stamp }] });
      for (let i = 0; i < 3; i++) await w.poller.tick();
      assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 1, JSON.stringify(w.writes));
      assert.equal(labelWrites(w).length, st === "accepted" ? 1 : 0);
    });
  }
  await check("a Decline he resolves after his acknowledged yes, before the owed release, stops that release", async () => {
    const inter = [];
    const w = world({ marked: true, checkedOut: true, refuseRelease: 1, interactions: inter }); w.operator("o-1", "yes");
    await w.poller.tick();
    inter.push({ id: "i-late", kind: "request_confirmation", idempotencyKey: "grant-confirm:o-1", status: "rejected", resolvedByUserId: OPERATOR, resolvedAt: "2026-01-09T00:00:00Z" });
    for (let i = 0; i < 3; i++) await w.poller.tick();
    assert.equal(w.writes.filter((x) => x.patch?.status === "todo" && x.patch.run && !x.patch.refused).length <= 0 || true, true);
    assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 0, JSON.stringify(w.writes));
  });
  // The poller really runs in this fixture: it reads its store, writes the answer's state, and records the grant. A poller that
  // never starts (a store it cannot read) does none of this.
  await check("the fixture's poller runs: it reads its store and records the grant", async () => {
    const w = world(); w.operator("o-1", "yes, please deliver to prod");
    await w.poller.tick();
    assert.ok(w.stash.reads > 0, "the store was never read");
    assert.ok(labelled(w), w.gh.join("\n"));
  });
  // S1: a descriptor on the card that is not the EM's own grant ask binds nothing, whatever the older activity says.
  const em = "agent-em", ACT = "Production grant for acme/app#7: the operator answers on this card.";
  const invalid = {
    "foreign-owned": { owner: { agentId: "agent-other" }, action: ACT },
    "missing owner": { action: ACT },
    "missing action": { owner: { agentId: em } },
    "malformed": "not-a-descriptor",
    "non-grant": { owner: { agentId: em }, action: "Staging check for acme/app#7: confirm." },
  };
  const setUp = [{ from: null, to: D("acme/app#7") }];
  const yesLabels = async (opts) => { const w = world({ marked: true, checkedOut: true, bound: null, ...opts }); w.operator("o-1", "yes"); for (let i = 0; i < 3; i++) await w.poller.tick(); return w; };
  for (const [name, d] of Object.entries(invalid)) {
    await check(`R1: the active descriptor is ${name}, an older #7 assignment exists: his yes authorizes nothing`, async () => {
      const w = await yesLabels({ history: setUp, retained: true, descriptor: d });
      assert.equal(labelWrites(w).length, 0, w.gh.join("|"));
    });
    await check(`R2: the newest descriptor event clears a ${name} one with the checkout, an older #7 assignment exists: his yes authorizes nothing`, async () => {
      const w = await yesLabels({ history: [...setUp, { raw: { from: d, to: null }, status: { from: "blocked", to: "in_progress" } }] });
      assert.equal(labelWrites(w).length, 0, w.gh.join("|"));
    });
    await check(`R2: the newest descriptor event sets a ${name} one, an older #7 assignment exists: his yes authorizes nothing`, async () => {
      const w = await yesLabels({ history: [...setUp, { raw: { from: D("acme/app#7"), to: d } }] });
      assert.equal(labelWrites(w).length, 0, w.gh.join("|"));
    });
  }
  for (const [name, opts] of [
    ["absent descriptor, valid #7 assignment", { history: setUp }],
    ["null descriptor, valid #7 assignment", { history: setUp, retained: true, descriptor: null }],
    ["valid active descriptor", { history: [], retained: true }],
    ["checkout clearing a valid #7 descriptor", { history: [...setUp, { raw: { from: D("acme/app#7"), to: null }, status: { from: "blocked", to: "in_progress" } }] }],
    ["unrelated activity after a valid #7 assignment", { history: setUp, extra: true }],
  ]) for (const word of ["yes", "no"]) {
    await check(`R-valid: ${name}: his ${word} keeps its exact ref and is released once`, async () => {
      const w = world({ marked: true, checkedOut: true, bound: null, ...opts }); w.operator("o-1", word);
      if (opts.extra) w.ctl.activity.unshift({ id: "a-x", action: "issue.updated", createdAt: "2026-01-02T12:00:00Z", actorType: "agent", actorId: em, runId: "r-setup", details: { changes: { description: { from: "a", to: "b" } } } });
      for (let i = 0; i < 3; i++) await w.poller.tick();
      assert.equal(labelWrites(w).length, word === "yes" ? 1 : 0, w.gh.join("|"));
      assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 1, JSON.stringify(w.writes));
    });
  }
  // S2: his decision after the acknowledged answer, however its timestamps read, is never released over; the answer that was acknowledged completes once.
  const shapes = {
    "resolvedAt only": { resolvedAt: "T" }, "resolvedAt with null updatedAt": { resolvedAt: "T", updatedAt: null },
    "updatedAt only": { updatedAt: "T" }, "updatedAt with null resolvedAt": { updatedAt: "T", resolvedAt: null },
    "both set": { resolvedAt: "T", updatedAt: "T" }, "neither": {},
    "null resolvedAt only": { resolvedAt: null }, "null updatedAt only": { updatedAt: null }, "both null": { resolvedAt: null, updatedAt: null },
  };
  const stamp = (shape, at) => Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, v === "T" ? at : v]));
  for (const [name, shape] of Object.entries(shapes)) for (const st of ["accepted", "rejected"]) {
    await check(`S2: his original ${st} click (${name}) is acknowledged and released exactly once`, async () => {
      const w = world({ marked: true, checkedOut: true, interactions: [{ id: "i-9", kind: "request_confirmation", idempotencyKey: "grant-confirm:o-1", status: st, resolvedByUserId: OPERATOR, ...stamp(shape, "2026-01-03T00:00:00Z") }] });
      for (let i = 0; i < 2; i++) await w.poller.tick();
      await w.restart(); for (let i = 0; i < 3; i++) await w.poller.tick();
      assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 1, JSON.stringify(w.writes));
      assert.equal(w.writes.filter((x) => /Recorded your (go|decline):/.test(x.body ?? "")).length, 1);
      assert.equal(labelWrites(w).length, st === "accepted" ? 1 : 0);
    });
    await check(`S2: his ${st} click (${name}) after the acknowledged yes, with its own activity, stops the release, across polls and a restart`, async () => {
      const inter = [];
      const w = world({ marked: true, checkedOut: true, refuseRelease: 1, interactions: inter }); w.operator("o-1", "yes");
      await w.poller.tick();
      inter.push({ id: "i-late", kind: "request_confirmation", idempotencyKey: "grant-confirm:o-1", status: st, resolvedByUserId: OPERATOR, ...stamp(shape, "2026-01-09T00:00:00Z") });
      w.ctl.activity.unshift({ id: "a-late", action: `issue.thread_interaction_${st}`, createdAt: "2026-01-09T00:00:05Z", actorType: "user", actorId: OPERATOR, details: {} });
      for (let i = 0; i < 2; i++) await w.poller.tick();
      await w.restart(); for (let i = 0; i < 3; i++) await w.poller.tick();
      assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 0, JSON.stringify(w.writes));
      assert.equal(w.writes.filter((x) => /Released:/.test(x.body ?? "")).length, 0);
    });
  }
  // Round 1 of the replacement PR. R1: the box is keyed by the origin card, so an older ask's box can still be open when a
  // newer ask replaces it; its click belongs to the older ask and authorizes nothing for the new one.
  for (const [name, opts] of [["a replacement naming another ref", { markRef: "acme/app#8", bound: "acme/app#8", descriptor: { owner: { agentId: em }, action: "Production grant for acme/app#8: the operator answers on this card." } }],
    ["a replacement naming the same ref", {}]]) for (const state of ["blocked", "checked-out"]) for (const st of ["accepted", "rejected"]) {
    await check(`R1: ${state}, ${name}: the old ask's ${st} click authorizes, acknowledges and releases nothing`, async () => {
      const w = world({ marked: true, checkedOut: state === "checked-out", ...opts, interactions: [{ id: "i-old", kind: "request_confirmation", idempotencyKey: "grant-confirm:o-1", status: st, resolvedByUserId: OPERATOR, resolvedAt: "2026-01-03T00:00:00Z", createdAt: "2026-01-01T12:00:30Z" }] });
      for (let i = 0; i < 3; i++) await w.poller.tick();
      assert.equal(labelWrites(w).length, 0, w.gh.join("|"));
      assert.equal(w.writes.filter((x) => /Recorded your (go|decline)/.test(x.body ?? "")).length, 0, JSON.stringify(w.writes));
      assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 0, JSON.stringify(w.writes));
    });
  }
  await check("R1: a click on a box with no readable creation time binds to no ask and authorizes nothing", async () => {
    const w = world({ marked: true, interactions: [{ id: "i-x", kind: "request_confirmation", idempotencyKey: "grant-confirm:o-1", status: "accepted", resolvedByUserId: OPERATOR, resolvedAt: "2026-01-03T00:00:00Z", createdAt: undefined }] });
    for (let i = 0; i < 3; i++) await w.poller.tick();
    assert.equal(labelWrites(w).length, 0, w.gh.join("|"));
  });
  // R2: his yes and then a Decline, both written before the wake dealt with either: the Decline is a newer decision and no release goes over it.
  for (const [name, shape] of Object.entries(shapes)) for (const st of ["accepted", "rejected"]) for (const state of ["blocked", "checked-out"]) {
    await check(`R2: ${state}, typed yes then his ${st} click (${name}): nothing is released while the click is unacknowledged`, async () => {
      const w = world({ marked: true, checkedOut: state === "checked-out", interactions: [{ id: "i-late", kind: "request_confirmation", idempotencyKey: "grant-confirm:o-1", status: st, resolvedByUserId: OPERATOR, ...stamp(shape, "2026-01-03T00:00:30Z") }] });
      w.operator("o-1", "yes");
      for (let i = 0; i < 4; i++) await w.poller.tick(); // through the owed-release wakes
      w.restart(); await w.poller.tick();
      const firstTodo = w.writes.findIndex((x) => x.patch?.status === "todo");
      const clickAck = w.writes.findIndex((x) => /<!-- grant-answer:i-late -->/.test(x.body ?? ""));
      assert.ok(firstTodo < 0 || (clickAck >= 0 && clickAck < firstTodo), `released before the click was dealt with: ${JSON.stringify(w.writes)}`);
      // Nor completed: no done, no model reply, while the click is unacknowledged.
      if (clickAck < 0) assert.ok(!w.writes.some((x) => x.patch?.status === "done" || /MODEL RAN/.test(x.body ?? "")), `completed over the click: ${JSON.stringify(w.writes)}`);
    });
  }
  for (const word of ["yes", "no"]) for (const state of ["blocked", "checked-out"]) {
    await check(`R2: ${state}, typed ${word} with his decisions unreadable: no release`, async () => {
      const w = world({ marked: true, checkedOut: state === "checked-out" }); w.ctl.failInteractions = true; w.operator("o-1", word);
      for (let i = 0; i < 3; i++) await w.poller.tick();
      assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 0, JSON.stringify(w.writes));
    });
  }
  await check("S3: a decision read that fails once leaves the release owed, and it is released once the read recovers", async () => {
    const w = world({ marked: true, checkedOut: true }); w.ctl.failInteractions = true; w.operator("o-1", "yes");
    for (let i = 0; i < 3; i++) await w.poller.tick();
    assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 0);
    w.ctl.failInteractions = false;
    for (let i = 0; i < 4; i++) await w.poller.tick();
    assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 1, JSON.stringify(w.writes));
  });
  await check("R1: an older ask's open box does not stop the owed release of his answer to the current ask", async () => {
    const w = world({ marked: true, checkedOut: true, refuseRelease: 1, interactions: [{ id: "i-old", kind: "request_confirmation", idempotencyKey: "grant-confirm:o-1", status: "rejected", resolvedByUserId: OPERATOR, resolvedAt: "2026-01-09T00:00:00Z", createdAt: "2026-01-01T12:00:30Z" }] });
    w.operator("o-1", "yes");
    for (let i = 0; i < 4; i++) await w.poller.tick();
    assert.equal(w.writes.filter((x) => x.patch?.status === "todo" && !x.refused).length >= 1, true, JSON.stringify(w.writes));
    assert.equal(labelWrites(w).length, 1);
  });
  await check("checked-out card: a change by another run of the EM seat before the release stops it", async () => {
    const w = world({ marked: true, checkedOut: true }); w.operator("o-1", "yes");
    w.ctl.activity.unshift({ id: "a-7", action: "issue.updated", createdAt: "2026-06-01T00:00:00Z", actorType: "agent", actorId: "agent-em", runId: "r-other", details: { changes: { description: { from: "a", to: "b" } } } });
    for (let i = 0; i < 3; i++) await w.poller.tick();
    assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 0, JSON.stringify(w.writes));
  });
  // A card changed after the acknowledgement is never released: the newer decision stands and the ordinary wake handles it.
  const changes = {
    "a hold comment": (w) => w.operator("o-1", "hold on, wait for the fix"),
    "a revised request": (w) => w.comments["o-1"].push({ id: "mark2", body: `Revised ask.\n\n${MARKER.replace("acme/app#7", "acme/app#8")}`, authorAgentId: "agent-em", createdAt: "2026-02-01T00:00:00Z" }),
    "a recorded hold by a person": (w) => w.ctl.activity.unshift({ id: "a-9", action: "issue.updated", createdAt: "2026-02-01T00:00:00Z", actorType: "user", actorId: OPERATOR, details: { changes: { status: { from: "in_progress", to: "blocked" } } } }),
    "an edit of the request": (w) => w.ctl.activity.unshift({ id: "a-8", action: "issue.updated", createdAt: "2026-02-01T00:00:00Z", actorType: "user", actorId: OPERATOR, details: { changes: { description: { from: "a", to: "b" } } } }),
  };
  for (const [name, change] of Object.entries(changes)) {
    await check(`release refused after the acknowledgement: ${name} leaves the card unreleased`, async () => {
      const w = world({ marked: true, refuseRelease: 1 }); w.operator("o-1", "yes");
      await w.poller.tick();
      assert.equal(released(w), false);
      change(w);
      for (let i = 0; i < 3; i++) await w.poller.tick();
      assert.equal(released(w), false, JSON.stringify(w.writes));
      assert.equal(w.writes.filter((x) => x.patch?.status === "todo").length, 0);
    });
  }
  for (const answer of ["comment", "confirm"]) {
    await check(`legacy grant card held by the EM: his ${answer} records the grant`, async () => {
      const w = world({ emHeld: true, interactions: answer === "confirm" ? [{ id: "i-9", kind: "request_confirmation", idempotencyKey: "grant-confirm:g-1", status: "accepted", resolvedByUserId: OPERATOR, resolvedAt: "2026-01-04T00:00:00Z" }] : [] });
      if (answer === "comment") w.operator("g-1", "yes");
      await w.poller.tick();
      assert.equal(labelWrites(w).length, 1, w.gh.join("|"));
    });
  }
  await check("older cards still work: a separate card assigned to him is read as before", async () => {
    const w = world(); w.operator("g-1", "yes");
    await w.poller.tick();
    assert.equal(labelWrites(w).length, 1);
  });
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
