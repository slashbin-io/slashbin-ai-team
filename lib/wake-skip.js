/**
 * A wake on a mirrored card that another system already dispatches the same
 * step for starts no model run. The mirror names its source on a
 * `source: owner/repo#N` line of the card's description; the source repo's
 * lane, read from a registry MCP's `lane_for_repo` tool, says whether that
 * system is the dispatcher (PAPERCLIP_WAKE_SKIP_LANE). Cards with no source
 * line, or a source in another lane, wake as they always did.
 *
 * One step the dispatcher hands over and never runs itself: a `blocked` hold,
 * mirrored as `Next: <seat> — clear the hold on …` (the Foreman's `blocked`
 * handoff, slashbin-ai-foreman src/paperclip/handoff.ts). Its unstick never
 * clears a block (src/phases/unstick.ts), so a skipped wake on that card drops
 * the step: SLA-7059, 2026-12-10, three answers to the EM's hold quiet-closed
 * unread for five hours. That wake always runs. Steps the dispatcher does run
 * (the release gate, via `em unstick`) stay skipped.
 */

const SOURCE_LINE = /^source:\s*([^\s#]+\/[^\s#]+)#\d+\s*$/m;
const CACHE_MS = 60_000;
const escape = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** True when the card's mirrored handoff label (`Next:`, `**Next:**` or `**Next**:`) hands `seat` a hold to clear. */
function holdIsSeats(description, seat) {
  if (!seat) return false;
  return new RegExp(`^\\**Next\\**:\\**\\s*${escape(seat)}\\s*[—-]+\\s*clear the hold\\b`, "mi").test(String(description ?? ""));
}

/**
 * @param {{ env?: object, client: Function, log?: object, clock?: () => number }} o
 *   `client({ url, bearer })` is a process-escalate style MCP client with `.call(tool, args)`.
 * @returns {((issue: object) => Promise<{ skip: boolean, source?: string, reason?: string }>) | null}
 *   null unless the URL, its bearer and the lane are all set.
 */
function createWakeSkip({ env = process.env, client, log = null, clock = () => Date.now() }) {
  const url = env.PAPERCLIP_WAKE_SKIP_URL;
  const lane = env.PAPERCLIP_WAKE_SKIP_LANE;
  const bearer = env.PAPERCLIP_WAKE_SKIP_BEARER_ENV ? env[env.PAPERCLIP_WAKE_SKIP_BEARER_ENV] : undefined;
  if (!url || !lane || !bearer) return null;
  const mcp = client({ url, bearer });
  const cache = new Map(); // repo -> { lane, at }; only answered lookups are kept
  async function laneOf(repo) {
    const hit = cache.get(repo);
    if (hit && clock() - hit.at < CACHE_MS) return hit.lane;
    const out = await mcp.call("lane_for_repo", { repo });
    if (typeof out?.lane !== "string") throw new Error("lane_for_repo answered no lane");
    cache.set(repo, { lane: out.lane, at: clock() });
    return out.lane;
  }
  return async function wakeSkip(issue, { seat = null } = {}) {
    const repo = SOURCE_LINE.exec(String(issue?.description ?? ""))?.[1];
    if (!repo) return { skip: false };
    if (holdIsSeats(issue?.description, seat)) return { skip: false, source: repo, reason: `the card hands ${seat} a hold to clear` };
    try {
      const got = await laneOf(repo);
      return got === lane ? { skip: true, source: repo, reason: `source repo lane is ${lane}` } : { skip: false, source: repo };
    } catch (err) {
      // Fail open: with the registry unreachable the wake runs, as it did before
      // this check existed. A duplicate step is recoverable; a dropped one is not.
      log?.warn?.({ source: repo, err: err.message }, "Paperclip wake skip: lane lookup failed — the wake runs");
      return { skip: false, source: repo };
    }
  };
}

module.exports = { createWakeSkip, SOURCE_LINE, holdIsSeats };
