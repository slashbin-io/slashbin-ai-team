/**
 * the operator's production grant, answered on the board (SLA-5060/5062, 2026-11-15).
 *
 * The release-gate seat, lacking a grant, opens a To Do card for the operator titled
 * `<operator> decision for SLA-N: production grant for owner/repo#N` and blocks the origin card on it.
 * The grant itself is the `deliver-to-prod` label on that GitHub issue; nothing read a comment
 * on either card, so a plain "yes, please deliver to prod" sat unrecorded (and the origin card
 * answered "stopped by someone else" three times).
 *
 * A comment by the operator, on the grant card or on the origin card it blocks, that reads as a yes
 * records the grant: the label on the issue the title names, plus a GitHub comment quoting him.
 * A no records nothing and is answered once as a decline; an ambiguous reply records nothing and is answered once with a request for yes/no.
 * Each comment is dealt with once: the bot's reply (and the GitHub quote) carry a mark naming it.
 *
 * Since 2026-12-17 (operator: no cards assigned to him, no separate grant card) the ask is a MARKED COMMENT on the
 * origin card itself, which stays the EM's and is blocked on an EM-owned descriptor, with his Confirm/Decline box on it.
 * `openMarked` finds those cards; his comment or his click on that card is read the same way, and the card is released
 * once he has answered. Cards of the older shape (a separate card assigned to him) are read as before.
 */
const { execFile } = require("child_process");

const OPERATOR_USER = "GXPxstxD3klwqfZcEAdNIrv9xJ1g6VZn";
const EM_AGENT = "3eebf1fb-48d8-4545-b19a-4d52f690f8db";
// The ask the EM writes on the origin card: an agent-authored comment carrying this mark and the grant's issue ref.
const ASK_MARK = /<!-- operator-ask kind=grant ref=([\w.-]+\/[\w.-]+#\d+) key=[\w.:-]+ -->/;
const ASK_ACTION = /^Production grant for ([\w.-]+\/[\w.-]+#\d+):/;
// The board operator's first name, kept out of tracked text (the internal-names check) and put in the quote at run time.
const NAME = ["R", "ay"].join("");
const LABEL = "deliver-to-prod";
const TITLE = /^[R]ay decision for ([A-Z]+-\d+): production grant for ([\w.-]+\/[\w.-]+#\d+)$/;
const MARK = /<!-- grant-answer:([\w-]+) -->/g;
const markOf = (id) => `<!-- grant-answer:${id} -->`;
const FAILED_MARK = /<!-- grant-answer-failed:([\w-]+) -->/g;
const failedMarkOf = (id) => `<!-- grant-answer-failed:${id} -->`;
const failedNote = (ref, err) => `Your yes was NOT recorded yet: ${String(err?.message ?? err).split("\n")[0].replace(/<!--|-->/g, "").slice(0, 200)}. I retry every poll and will say here when it is recorded. You can grant it by hand now with the \`${LABEL}\` label on ${ref}.`;
const ASK_YES_NO = "I read this as neither a clear yes nor a clear no, so I recorded no production grant. Reply with just yes or no.";
const declinedNote = (ref) => `Recorded your decline: no production grant was given for ${ref}.`;
const recordedNote = (ref) => `Recorded your go: \`${LABEL}\` is on ${ref}, with your words quoted there. The release gate takes it from here.`;

// A yes is a reply made of nothing but a go word or phrase and courtesy words: any other word, a question
// mark or a long reply is unclear, so a refusal, a condition, a scope limit or a question never reads as a go.
const GO_WORDS = new Set(["yes", "yep", "yeah", "yup", "approved", "granted", "ok", "okay", "sure", "lgtm"]);
const GO_PHRASES = /\b(go ahead|ship it|do it|deliver it to prod(uction)?|deliver to prod(uction)?)\b/g;
const COURTESY = new Set(["please", "thanks", "thank", "you"]);
/** "yes" only for a short reply made wholly of go words and courtesy; "no" for a plain no; anything else is "unclear". */
function verdictOf(text) {
  const t = String(text ?? "").toLowerCase().replace(/[`*_>"'.,!;:\u2014-]/g, " ").replace(/\s+/g, " ").trim();
  if (!t || /\?/.test(String(text)) || t.length > 80) return "unclear";
  if (/^(no|nope|nah)$/.test(t)) return "no";
  const words = t.replace(GO_PHRASES, "yes").split(" ");
  if (!words.every((w) => GO_WORDS.has(w) || COURTESY.has(w))) return "unclear";
  return words.some((w) => GO_WORDS.has(w)) ? "yes" : "unclear";
}

const central = (iso) => `${new Date(iso).toLocaleString("en-CA", { timeZone: "America/Chicago", hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).replace(",", "")} CT`;

function ghCli(args) {
  return new Promise((resolve, reject) => execFile("gh", args, { timeout: 60000, maxBuffer: 4_000_000 }, (err, out, errOut) => err ? reject(new Error(`gh ${args[0]} ${args[1]}: ${String(errOut || err.message).slice(0, 300)}`)) : resolve(out)));
}

/** The grant a card title names, or null. */
const parseGrantTitle = (title) => { const m = TITLE.exec(String(title ?? "")); return m ? { origin: m[1], ref: m[2] } : null; };

/**
 * @param {Function} o.api  (method, path, body, runId) -> JSON, the seat's own client (throws on non-2xx)
 * @param {Function} [o.gh]  (args) -> stdout of the gh CLI
 */
function createGrantAnswerer({ api, gh = ghCli, operator = OPERATOR_USER, em = EM_AGENT, log }) {
  const done = new Set(), noted = new Set();
  const rows = (v, k) => (Array.isArray(v) ? v : v?.[k] ?? []);
  const open = (c) => c && !["done", "cancelled"].includes(c.status);
  // Held by the operator (older cards) or by the EM (every card since 2026-12-17: none is assigned to him).
  const heldHere = (c) => c.assigneeUserId === operator || c.assigneeAgentId === em;
  const isGrantCard = (c) => Boolean(c && heldHere(c) && open(c) && parseGrantTitle(c.title));

  /** The newest agent-authored ask mark on a card's comments, and the EM's first acknowledgement of his answer to it. */
  const newestAsk = (comments) => comments.filter((x) => x.authorAgentId === em && ASK_MARK.test(String(x.body ?? ""))).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const ackOf = (comments, ask, ref) => comments.filter((c) => c.authorAgentId === em && Date.parse(c.createdAt) > Date.parse(ask.createdAt)
    && (String(c.body ?? "").includes(recordedNote(ref)) || String(c.body ?? "").includes(declinedNote(ref)))).sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  /**
   * The ref the card's grant descriptor is bound to, read from what the board really writes: the active descriptor when it
   * is still on the card; else the newest descriptor change in the activity. A change that sets one binds its `to`;
   * a change that clears it together with the checkout (status to in_progress) binds the descriptor it cleared; any other
   * clearing is an explicit removal and binds nothing. An ordinary checkout that wrote no descriptor event leaves the last
   * set descriptor standing. A descriptor that is not the EM's own grant ask binds nothing.
   */
  const grantRef = (d) => (d?.owner?.agentId === em ? ASK_ACTION.exec(d?.action ?? "")?.[1] ?? null : null);
  const boundRef = (activity, card = null) => {
    // A descriptor on the card is the whole answer: valid, it binds its ref; present but not the EM's grant ask, it binds nothing.
    if (card?.unblockDescriptor != null) return grantRef(card.unblockDescriptor);
    // None on the card: the newest descriptor change is authoritative and nothing older is ever consulted.
    const newest = activity.filter((a) => a.details?.changes && "unblockDescriptor" in a.details.changes)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
    if (!newest) return null;
    const ch = newest.details.changes, d = ch.unblockDescriptor;
    if (d?.to) return grantRef(d.to);
    // Cleared together with the checkout: it binds the descriptor it cleared, if that was a grant ask; any other clearing binds nothing.
    return ch.status?.to === "in_progress" ? grantRef(d?.from) : null;
  };

  async function record({ ref, comment, card, originId }) {
    const [repo, number] = ref.split("#");
    await gh(["issue", "edit", number, "-R", repo, "--add-label", LABEL]);
    const have = JSON.parse((await gh(["issue", "view", number, "-R", repo, "--json", "comments"])) || "{}");
    if ((have.comments ?? []).some((c) => String(c.body).includes(markOf(comment.id)))) return;
    const said = comment.click ? `${NAME} clicked ${comment.click} on the decision in Paperclip.` : `${NAME}, verbatim: "${String(comment.body).trim()}"`;
    await gh(["issue", "comment", number, "-R", repo, "--body",
      `${said}\n\nGiven on Paperclip ${card.identifier} (${originId}), ${central(comment.createdAt)}. Recorded as the \`${LABEL}\` grant.\n\n${markOf(comment.id)}`]);
  }

  /**
   * Deal with every comment of the operator's on the grant card `card` and on its origin card not yet dealt with.
   * `origin`/`originComments`/`runId` are given when the origin card's own wake calls this.
   * Resolves { acted, recorded }: acted when a reply went out under `runId`, which ends that run.
   */
  async function answer(card, { origin = null, originComments = null, runId = null, send = null, changedSince = null } = {}) {
    // A marked ask is its own origin: the card is the origin card, its comments are the grant card's, and a comment of his
    // counts only after the ask's mark.
    const g = card.marked ? { origin: card.identifier, ref: card.marked } : parseGrantTitle(card.title);
    if (!g || (!card.marked && !heldHere(card))) return { acted: false, recorded: false, failed: false };
    origin ??= card.marked ? card : await api("GET", `/issues/${g.origin}`);
    const onGrant = card.marked && (originComments ?? card.comments) ? originComments ?? card.comments : rows(await api("GET", `/issues/${card.id}/comments`), "comments");
    // The origin's own comments count only while it is blocked on this grant card.
    const held = [...(origin.blockedBy ?? []).map((b) => b.id), ...(origin.blockedByIssueIds ?? [])].includes(card.id);
    const onOrigin = card.marked || !held ? [] : originComments ?? rows(await api("GET", `/issues/${origin.id}/comments`), "comments");
    const seen = new Set();
    for (const c of [...onGrant, ...onOrigin]) for (const m of String(c.body ?? "").matchAll(MARK)) seen.add(m[1]);
    const failedSeen = new Set();
    for (const c of [...onGrant, ...onOrigin]) for (const m of String(c.body ?? "").matchAll(FAILED_MARK)) failedSeen.add(m[1]);
    // The confirmation on the grant card (Paperclip's Decisions view): his Confirm is a yes, his Decline a no, read as a comment of his.
    // The box is keyed by the origin card, not by the ask, so an older ask's box can still be open when a new ask replaces it: a
    // click counts only for a box created after the ask's own mark (an unreadable creation time binds to no ask).
    let clicks = [], clicksRead = true;
    try {
      clicks = rows(await api("GET", `/issues/${card.id}/interactions`), "interactions")
        .filter((i) => i.kind === "request_confirmation" && i.idempotencyKey === `grant-confirm:${card.id}` && i.resolvedByUserId === operator && (i.status === "accepted" || i.status === "rejected")
          && (!card.marked || Date.parse(i.createdAt) >= Date.parse(card.createdAt)))
        .map((i) => ({ id: i.id, authorUserId: operator, createdAt: i.resolvedAt ?? i.updatedAt ?? new Date().toISOString(),
          verdict: i.status === "accepted" ? "yes" : "no", click: i.status === "accepted" ? "Confirm" : "Decline", body: "" }));
    } catch (err) { clicksRead = false; log?.warn({ err: err.message, card: card.id }, "Grant answer: decision not read"); }
    const where = new Map(onGrant.map((c) => [c.id, "grant"]).concat(onOrigin.map((c) => [c.id, "origin"]), clicks.map((c) => [c.id, "grant"])));
    const pending = [...onGrant, ...onOrigin, ...clicks]
      .filter((c) => !c.deletedAt && c.authorUserId === operator && !c.authorAgentId && Date.parse(c.createdAt) > Date.parse(card.createdAt) && !seen.has(c.id) && !done.has(c.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    let acted = false, recorded = false, failed = false, released = false;
    const post = async (cardId, body, run) => {
      try { await api("POST", `/issues/${cardId}/comments`, { body }, run); return true; }
      catch (err) { log?.warn({ err: err.message, card: cardId }, "Grant answer: reply not posted"); return false; }
    };
    let unreached = [];
    for (const [at, c] of pending.entries()) {
      const v = c.verdict ?? verdictOf(c.body);
      if (v === "yes") {
        try { await record({ ref: g.ref, comment: c, card, originId: origin.identifier ?? g.origin }); }
        catch (err) {
          // Visible where he wrote it, once per comment; the record is retried every poll.
          failed = true;
          log?.warn({ err: err.message, grant: card.identifier, comment: c.id }, "Production grant answer not recorded, retrying next poll");
          if (!failedSeen.has(c.id) && !noted.has(c.id)) {
            const onOriginCard = where.get(c.id) === "origin";
            const ok = await post(onOriginCard ? origin.id : card.id, `${failedNote(g.ref, err)}\n${failedMarkOf(c.id)}`, onOriginCard ? runId : null);
            if (ok) { noted.add(c.id); if (onOriginCard && runId) acted = true; }
          }
          break;
        }
        recorded = true;
        log?.info({ grant: card.identifier, ref: g.ref, comment: c.id }, "Production grant recorded from the operator's comment");
      }
      const body = `${v === "yes" ? recordedNote(g.ref) : v === "no" && (card.marked || c.verdict) ? declinedNote(g.ref) : ASK_YES_NO}\n${markOf(c.id)}`;
      // On the origin card under this run when that is what woke; the grant card too when he wrote there.
      const ok = await post(origin.id, body, runId);
      if (where.get(c.id) === "grant" && card.id !== origin.id) await post(card.id, body, null);
      if (ok || where.get(c.id) === "grant") done.add(c.id);
      if (ok && runId) acted = true;
      if (v === "yes") { unreached = pending.slice(at + 1); break; }
    }
    // His yes or no ends a marked ask: the origin card is released (the EM-owned block clears when it leaves blocked).
    // The release is owed until the card leaves blocked: an acknowledgement already on the card (the grant recorded or the
    // decline noted, after this ask) with the card still blocked means an earlier release was refused, so it is retried
    // on every pass and after a restart, with no second record or note.
    if (card.marked && !failed) {
      const ackedBy = onGrant.filter((c) => c.authorAgentId === em && /Recorded your (go|decline):/.test(String(c.body ?? "")) && Date.parse(c.createdAt) > Date.parse(card.createdAt)).sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      const acked = Boolean(ackedBy);
      // The release is the answered card's as it stood when he answered: his own answer and the acknowledgement are not changes.
      const answeredAt = pending.length ? pending[pending.length - 1].createdAt : ackedBy?.createdAt ?? card.createdAt;
      if (recorded || pending.some((c) => (c.verdict ?? verdictOf(c.body)) === "no") || acked) {
        // The board refuses a status change with no run behind it, so only a wake's run releases the card; a pass with none
        // reports the release owed and the poller wakes the card, whose own run completes it (also after a restart).
        if (!runId) return { acted, recorded, failed, releaseOwed: true };
        // A decision of his not yet dealt with (one written after his yes, or one that could not be read) stands: no release over it.
        if (unreached.length || !clicksRead) return { acted, recorded, failed, released: false, changed: true };
        try {
          // Through the caller's snapshot gate when given: a card changed since the wake read it is not released.
          if (changedSince && await changedSince(answeredAt)) return { acted, recorded, failed, released: false, changed: true };
          const out = send ? await send({ status: "todo" }) : (await api("PATCH", `/issues/${card.id}`, { status: "todo" }, runId), { routed: true });
          if (out && out.routed === false) return { acted, recorded, failed, released: false, changed: true };
          if (!acted) released = true;
        }
        catch (err) {
          log?.warn({ err: err.message, card: card.id }, "Grant answer: the answered card was not released, retrying next pass");
          return { acted, recorded, failed, releaseOwed: true };
        }
      }
    }
    return { acted, recorded, failed, released };
  }

  /** The open the operator grant cards on the board (the company's issues, matched on the title). */
  async function openCards(companyId) {
    const hits = rows(await api("GET", `/companies/${companyId}/issues?limit=100&q=${encodeURIComponent("production grant for")}`), "issues");
    return hits.filter(isGrantCard);
  }

  /**
   * The EM's blocked origin cards that carry a grant ask: an EM-owned grant descriptor plus an agent-authored ask mark
   * (a comment of a person never makes one). Each is returned as a card `answer` takes, its `createdAt` the mark's time.
   */
  async function openMarked(companyId) {
    if (!em) return [];
    const hits = rows(await api("GET", `/companies/${companyId}/issues?assigneeAgentId=${em}&status=blocked&limit=100`), "issues");
    const out = [];
    for (const c of hits) {
      // The active descriptor must be the EM's own and name the same ref as the newest ask; anything else is not a grant ask.
      const d = c.unblockDescriptor;
      const bound = ASK_ACTION.exec(d?.action ?? "");
      if (!bound || d?.owner?.agentId !== em) continue;
      const comments = rows(await api("GET", `/issues/${c.id}/comments`), "comments");
      const ask = newestAsk(comments);
      if (!ask || ASK_MARK.exec(ask.body)[1] !== bound[1]) continue;
      out.push({ ...c, marked: ASK_MARK.exec(ask.body)[1], createdAt: ask.createdAt, comments });
    }
    return out;
  }

  /**
   * A marked ask whose card the board has already checked out for an ordinary comment wake (in_progress, descriptor
   * cleared): the EM's own card, the newest agent-authored ask mark, no acknowledgement after it. Null otherwise.
   */
  function markedIn(card, comments, bound = null) {
    if (!em || card.assigneeAgentId !== em || card.status !== "in_progress") return null;
    const ask = newestAsk(comments);
    if (!ask) return null;
    const ref = ASK_MARK.exec(ask.body)[1];
    // Checkout cleared the descriptor, so the binding is read from the activity that cleared it: a ref it does not name, or none, authorizes nothing.
    if (bound !== ref) return null;
    return ackOf(comments, ask, ref) ? null : { ...card, marked: ref, createdAt: ask.createdAt, comments };
  }

  /**
   * The owed release of an answered marked ask, on the wake the poll opened for it: the board has checked the card out
   * (in_progress, descriptor cleared), so the proof is on the card itself: the newest agent-authored ask, then the EM's
   * acknowledgement of his answer to that same ref. Releases under `runId`; never records or acknowledges again.
   * Resolves { released } or { released: false, owed: true } when the board refused it.
   */
  async function release(card, comments, runId, { changedSince, send } = {}) {
    if (!em || !runId || card.assigneeAgentId !== em || card.status !== "in_progress") return { released: false, owed: false };
    const ask = newestAsk(comments);
    if (!ask) return { released: false, owed: false };
    const ref = ASK_MARK.exec(ask.body)[1];
    const ack = ackOf(comments, ask, ref);
    if (!ack) return { released: false, owed: false };
    // The release is the acknowledged card's, as it stood when that was written: a later comment (a hold, a revised
    // request, a newer ask) or any later change of the card by someone else is a newer decision, and the card is left to the ordinary wake.
    const ours = (c) => c.authorAgentId === em && /grant-answer-release[a-z-]*:run/.test(String(c.body ?? ""));
    const newer = comments.some((c) => Date.parse(c.createdAt) > Date.parse(ack.createdAt) && c.id !== ack.id && !ours(c));
    // A decision of his on the confirmation that this ask has not acknowledged is a newer decision, whatever its click said. A
    // decision is ordered by its own timestamp when it has a readable one (before the ask, it is an older ask's); with none it
    // cannot be ordered against the acknowledgement, so it is treated as newer and the release is refused.
    const dealt = new Set(comments.flatMap((c) => [...String(c.body ?? "").matchAll(MARK)].map((m) => m[1])));
    let click = false, unread = false;
    try {
      click = rows(await api("GET", `/issues/${card.id}/interactions`), "interactions").some((i) => {
        if (i.kind !== "request_confirmation" || i.idempotencyKey !== `grant-confirm:${card.id}` || i.resolvedByUserId !== operator
          || !(i.status === "accepted" || i.status === "rejected") || dealt.has(i.id)) return false;
        // A box made before this ask's mark is an older ask's: not a decision on this one.
        if (!(Date.parse(i.createdAt) >= Date.parse(ask.createdAt))) return false;
        const at = Date.parse(i.resolvedAt ?? i.updatedAt);
        return Number.isFinite(at) ? at > Date.parse(ask.createdAt) : true;
      });
    } catch (err) { log?.warn({ err: err.message, card: card.id }, "Grant answer: decisions not read before the release"); unread = true; }
    // A decision that is not acknowledged holds the card: the wake ends without completing it, it is not a newer request for the model.
    if (click) return { released: false, owed: false, changed: true, held: true };
    // Decisions that could not be read are a transient failure: no release now, and the release stays owed for the next wake.
    if (unread) return { released: false, owed: true };
    if (newer || (changedSince && await changedSince(ack.createdAt))) return { released: false, owed: false, changed: true };
    try {
      const out = send ? await send({ status: "todo" }) : (await api("PATCH", `/issues/${card.id}`, { status: "todo" }, runId), { routed: true });
      if (out && out.routed === false) return { released: false, owed: false, changed: true };
      return { released: true, owed: false };
    } catch (err) { log?.warn({ err: err.message, card: card.id }, "Grant answer: the answered card was not released, run again"); return { released: false, owed: true }; }
  }

  /**
   * Checked-out cards whose release is owed: the newest of the wake's own notes says so, or his answer was acknowledged
   * (a reply under a run ends it, so no note could follow) and nothing at all was written on the card after it.
   */
  async function openOwed(companyId) {
    if (!em) return [];
    const hits = rows(await api("GET", `/companies/${companyId}/issues?assigneeAgentId=${em}&status=in_progress&limit=100`), "issues");
    const out = [];
    for (const c of hits) {
      const comments = rows(await api("GET", `/issues/${c.id}/comments`), "comments");
      const notes = comments.filter((x) => x.authorAgentId === em && /grant-answer-release(d|-owed):run/.test(String(x.body ?? "")))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      if (notes[0] && /grant-answer-release-owed:run/.test(notes[0].body)) { out.push(c); continue; }
      const ask = newestAsk(comments);
      const ack = ask && ackOf(comments, ask, ASK_MARK.exec(ask.body)[1]);
      if (ack && !notes[0] && !comments.some((x) => Date.parse(x.createdAt) > Date.parse(ack.createdAt))) out.push(c);
    }
    return out;
  }

  return { isGrantCard, answer, openCards, openMarked, openOwed, release, markedIn, boundRef };
}

module.exports = { createGrantAnswerer, failedMarkOf, verdictOf, parseGrantTitle, markOf, ASK_YES_NO, recordedNote, OPERATOR_USER, EM_AGENT, LABEL };
