/**
 * A wake on a mirrored card that another system already dispatches the same
 * step for starts no model run. The mirror names its source on a
 * `source: owner/repo#N` line of the card's description; the source repo's
 * lane, read from a registry MCP's `lane_for_repo` tool, says whether that
 * system is the dispatcher (PAPERCLIP_WAKE_SKIP_LANE). Cards with no source
 * line, or a source in another lane, wake as they always did.
 */

const SOURCE_LINE = /^source:\s*([^\s#]+\/[^\s#]+)#\d+\s*$/m;
const CACHE_MS = 60_000;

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
  return async function wakeSkip(issue) {
    const repo = SOURCE_LINE.exec(String(issue?.description ?? ""))?.[1];
    if (!repo) return { skip: false };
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

module.exports = { createWakeSkip, SOURCE_LINE };
