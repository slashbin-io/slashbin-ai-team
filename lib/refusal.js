// A runner that refused work, told apart from one that failed at it.
//
// An agent CLI out of tokens, over its usage limit or rate-limited has not
// failed on the merits: the same work succeeds once the limit lifts. Posting
// that run's "could not answer" as the card's answer turned it into a decision
// for the owner (SLA-3693, 2026-11-04: the EM seat ran out of tokens, and its
// second look put the fallback to the owner as an ask).
//
// What a refusal LOOKS like belongs to the runner, so the patterns are settings
// with Claude's as the defaults — the same signals as the Foreman's
// src/refusal.ts. A Codex or any other CLI is a settings change, never a code
// change.

/** Claude's account limits: HTTP 429 and the "You've hit your … limit" banner. These pause every task until the limit lifts. */
const CLAUDE_REFUSAL_PATTERNS = Object.freeze([
  String.raw`"api_error_status"\s*:\s*429\b`,
  String.raw`\bYou(?:'|’)ve hit your\b[^\n]*\blimit`,
]);

/**
 * Claude's policy blocks: the model declined this request's content. Not a failure, and retrying the same request only
 * draws another block (2026-12: a harness that kept retrying blocked requests got a customer's model rate-limited for
 * an hour). Classified apart from account limits: one holds only the card that hit it (kind "policy_block"); a burst
 * escalates to the shared pause (createPolicyBlockCounter). The tail read is 8,000 characters, so quoted JSON in a tool
 * result can match: that costs one card, not the runner, and the risk is accepted.
 */
const CLAUDE_POLICY_BLOCK_PATTERNS = Object.freeze([
  // https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/handle-streaming-refusals
  // https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback
  String.raw`"stop_reason"\s*:\s*"refusal"`,
  String.raw`"stop_details"\s*:\s*\{\s*"type"\s*:\s*"refusal"`,
  // The CLI's own rendering of a refusal (string read from the installed 2.1.335 binary, not from a docs page).
  String.raw`(?:'|’)s safeguards flagged this message\.`,
]);

/** Claude's stated reset: `resets 12:10pm (America/Chicago)`. Named groups hour, minute, ampm, zone. */
const CLAUDE_RESET_PATTERN = String.raw`resets\s+(?<hour>\d{1,2})(?::(?<minute>\d{2}))?\s*(?<ampm>am|pm)\s*\((?<zone>[^)]+)\)`;

/** A burst of policy blocks (3 within 15 minutes, across cards) escalates to the shared pause. */
const DEFAULT_POLICY_BLOCK_THRESHOLD = 3;
const DEFAULT_POLICY_BLOCK_WINDOW_MINUTES = 15;

/** How long the board waits on a refusal that states no reset. */
const DEFAULT_BACKOFF_MINUTES = 15;

/** How much of each stream is read: a refusal is the run's last word, never buried mid-transcript. */
const TAIL = 8000;

function compiles(p, label) {
  try { new RegExp(p, "mi"); } catch (err) { throw new Error(`${label}: ${JSON.stringify(p)} is not a valid regular expression (${err.message})`); }
  return p;
}

/**
 * The runner's refusal rules from the environment. Throws on a malformed
 * value: a bad pattern fails at load, never silently when a refusal needs
 * recognising.
 *
 *   RUNNER_REFUSAL_PATTERNS     JSON array of case-insensitive regexes; default Claude's
 *   RUNNER_REFUSAL_EXIT_CODES   comma list of exit codes that mean a refusal; default none
 *   RUNNER_RESET_PATTERN        regex naming when the limit lifts (groups iso, or hour/minute/ampm/zone); default Claude's
 *   RUNNER_REFUSAL_BACKOFF_MINUTES  the wait when a refusal states no reset; default 15
 *   RUNNER_POLICY_BLOCK_PATTERNS    JSON array of regexes for a policy block (holds one card); default Claude's
 *   RUNNER_POLICY_BLOCK_THRESHOLD   policy blocks within the window that escalate to the shared pause; default 3
 *   RUNNER_POLICY_BLOCK_WINDOW_MINUTES  that window; default 15
 */
function parseRunnerRefusal(env = process.env) {
  let refusalPatterns = [...CLAUDE_REFUSAL_PATTERNS];
  const raw = env.RUNNER_REFUSAL_PATTERNS;
  if (raw !== undefined && raw.trim() !== "") {
    let list;
    try { list = JSON.parse(raw); } catch { throw new Error(`RUNNER_REFUSAL_PATTERNS must be a JSON array of regular expressions, got ${JSON.stringify(raw)}`); }
    if (!Array.isArray(list) || !list.length || !list.every((p) => typeof p === "string" && p.length)) {
      throw new Error("RUNNER_REFUSAL_PATTERNS must be a non-empty JSON array of regular expressions");
    }
    refusalPatterns = list.map((p) => compiles(p, "RUNNER_REFUSAL_PATTERNS"));
  }
  let refusalExitCodes = [];
  const codes = env.RUNNER_REFUSAL_EXIT_CODES;
  if (codes !== undefined && codes.trim() !== "") {
    refusalExitCodes = codes.split(",").map((c) => c.trim()).filter(Boolean).map((c) => {
      if (!/^-?\d+$/.test(c)) throw new Error(`RUNNER_REFUSAL_EXIT_CODES must be a comma list of integers, got ${JSON.stringify(codes)}`);
      return Number(c);
    });
  }
  const resetPattern = env.RUNNER_RESET_PATTERN?.trim() ? compiles(env.RUNNER_RESET_PATTERN, "RUNNER_RESET_PATTERN") : CLAUDE_RESET_PATTERN;
  let backoffMinutes = DEFAULT_BACKOFF_MINUTES;
  const b = env.RUNNER_REFUSAL_BACKOFF_MINUTES;
  if (b !== undefined && b.trim() !== "") {
    backoffMinutes = Number(b);
    if (!Number.isFinite(backoffMinutes) || backoffMinutes <= 0) throw new Error(`RUNNER_REFUSAL_BACKOFF_MINUTES must be a positive number of minutes, got ${JSON.stringify(b)}`);
  }
  let policyBlockPatterns = [...CLAUDE_POLICY_BLOCK_PATTERNS];
  const pb = env.RUNNER_POLICY_BLOCK_PATTERNS;
  if (pb !== undefined && pb.trim() !== "") {
    let list;
    try { list = JSON.parse(pb); } catch { throw new Error(`RUNNER_POLICY_BLOCK_PATTERNS must be a JSON array of regular expressions, got ${JSON.stringify(pb)}`); }
    if (!Array.isArray(list) || !list.every((p) => typeof p === "string" && p.length)) throw new Error("RUNNER_POLICY_BLOCK_PATTERNS must be a JSON array of regular expressions");
    policyBlockPatterns = list.map((p) => compiles(p, "RUNNER_POLICY_BLOCK_PATTERNS"));
  }
  const positive = (name, v, dflt) => {
    if (v === undefined || v.trim() === "") return dflt;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number, got ${JSON.stringify(v)}`);
    return n;
  };
  const policyBlockThreshold = positive("RUNNER_POLICY_BLOCK_THRESHOLD", env.RUNNER_POLICY_BLOCK_THRESHOLD, DEFAULT_POLICY_BLOCK_THRESHOLD);
  const policyBlockWindowMinutes = positive("RUNNER_POLICY_BLOCK_WINDOW_MINUTES", env.RUNNER_POLICY_BLOCK_WINDOW_MINUTES, DEFAULT_POLICY_BLOCK_WINDOW_MINUTES);
  return Object.freeze({ refusalPatterns, policyBlockPatterns, policyBlockThreshold, policyBlockWindowMinutes, refusalExitCodes, resetPattern, backoffMinutes });
}

const DEFAULT_RULES = parseRunnerRefusal({});

/**
 * Whether a finished run was a refusal: `{ reason, resetAtMs? }`, else undefined.
 * `out`: `{ stdout, stderr?, exitCode? }`. Pure apart from the clock `now`.
 */
function detectRefusal(out, rules = DEFAULT_RULES, now = Date.now()) {
  const text = [String(out.stdout ?? "").slice(-TAIL), String(out.stderr ?? "").slice(-TAIL)].filter(Boolean).join("\n");
  let reason;
  for (const p of rules.refusalPatterns) {
    const m = new RegExp(p, "mi").exec(text);
    if (m) { reason = reasonOf(lineAt(text, m.index)); break; }
  }
  if (reason === undefined && out.exitCode !== undefined && out.exitCode !== null && rules.refusalExitCodes.includes(out.exitCode)) {
    reason = `exit ${out.exitCode}`;
  }
  if (reason === undefined) {
    // An account limit always wins above: only a run with none is read for a policy block.
    for (const p of rules.policyBlockPatterns ?? []) {
      const m = new RegExp(p, "mi").exec(text);
      if (m) return { kind: "policy_block", reason: reasonOf(lineAt(text, m.index)) };
    }
    return undefined;
  }
  return { reason, resetAtMs: parseReset(text, rules.resetPattern, now) };
}

/**
 * What a person is told when their message's run was refused. A bare "exited with code 1" reads as a crash, so people
 * retry and clear the session, and neither helps. The runner's own words stay in the log: they can name the operator's
 * account. `err`: the run's failure, `{ refusal, toolCalls? }`. Text is no evidence of work here: the refusal banner is
 * itself text. Pure.
 */
function refusalReply(err, { timeZone } = {}) {
  const { kind, resetAtMs } = err.refusal;
  const partial = err.toolCalls
    ? " This run had already started, so check what it finished before asking again."
    : "";
  if (kind === "policy_block") {
    return `The model declined this request, so I have no answer to it. Sending the same text again will be declined too; try rewording it.${partial}`;
  }
  const when = resetAtMs
    ? new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(resetAtMs)
    : null;
  return `I've reached my usage limit, so I can't answer right now. This is not a crash, and clearing the session won't help. ${when
    ? `The limit lifts ${when}. I won't pick this message up on my own, so please send it again after that.`
    : "I don't have a time for when it lifts. I won't pick this message up on my own, so please send it again later."}${partial}`;
}

/**
 * Counts policy blocks across cards. `record(now)` is true when this one is the `threshold`th within `windowMs`:
 * the burst, which the caller escalates to the shared pause (the count then starts over).
 */
function createPolicyBlockCounter({ threshold = DEFAULT_POLICY_BLOCK_THRESHOLD, windowMinutes = DEFAULT_POLICY_BLOCK_WINDOW_MINUTES } = {}) {
  let times = [];
  return {
    record(now = Date.now()) {
      times = [...times.filter((t) => now - t < windowMinutes * 60_000), now];
      if (times.length < threshold) return false;
      times = [];
      return true;
    },
  };
}

function lineAt(text, index) {
  const start = text.lastIndexOf("\n", index) + 1;
  const end = text.indexOf("\n", index);
  return text.slice(start, end < 0 ? undefined : end);
}

/** The refusal in the runner's own words: a JSON line's message field, else the line itself. */
function reasonOf(line) {
  try {
    const o = JSON.parse(line);
    for (const k of ["result", "message", "error"]) {
      const v = o?.[k];
      if (typeof v === "string" && v.trim()) return v.trim().slice(0, 300);
    }
  } catch {
    // a plain-text line
  }
  return line.trim().slice(0, 300) || "runner refused the run";
}

/**
 * The first future instant `pattern` names in `text`, as epoch ms; undefined
 * when it names none, or one already past. Wall-clock times resolve in their
 * zone, so DST is honoured. Pure apart from `now`.
 */
function parseReset(text, pattern, now = Date.now()) {
  let g;
  try { g = new RegExp(pattern, "i").exec(text)?.groups; } catch { return undefined; }
  if (!g) return undefined;
  if (g.iso) {
    const at = Date.parse(g.iso);
    return Number.isFinite(at) && at > now ? at : undefined;
  }
  if (g.hour === undefined) return undefined;
  let hour = Number(g.hour);
  const minute = g.minute ? Number(g.minute) : 0;
  if (g.ampm) {
    hour %= 12;
    if (g.ampm.toLowerCase() === "pm") hour += 12;
  }
  if (!Number.isInteger(hour) || hour > 23 || minute > 59) return undefined;
  const zone = g.zone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    const today = zonedParts(now, zone);
    for (let dayOffset = 0; dayOffset <= 1; dayOffset++) {
      const at = zonedWallToUtc(today.year, today.month, today.day + dayOffset, hour, minute, zone);
      if (at > now) return at;
    }
  } catch {
    // RangeError on an unknown time zone
  }
  return undefined;
}

function zonedParts(ms, zone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(ms);
  const get = (t) => Number(parts.find((p) => p.type === t)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

function zoneOffset(ms, zone) {
  const p = zonedParts(ms, zone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

function zonedWallToUtc(year, month, day, hour, minute, zone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = guess - zoneOffset(guess, zone);
  return guess - zoneOffset(first, zone);
}

module.exports = { CLAUDE_REFUSAL_PATTERNS, CLAUDE_POLICY_BLOCK_PATTERNS, DEFAULT_POLICY_BLOCK_THRESHOLD, DEFAULT_POLICY_BLOCK_WINDOW_MINUTES, createPolicyBlockCounter, CLAUDE_RESET_PATTERN, DEFAULT_BACKOFF_MINUTES, DEFAULT_RULES, parseRunnerRefusal, detectRefusal, refusalReply, parseReset };
