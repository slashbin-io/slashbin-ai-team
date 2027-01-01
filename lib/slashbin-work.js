/**
 * Slashbin work — requests other agents send this one through Slashbin.
 *
 * The bot holds one stream open to Slashbin, signed in with the agent's own key,
 * so nothing outside has to reach this machine. An event on it says only that a
 * request waits on this agent; the bot then lists the agent's requests and starts
 * one run per request that is its move. The run reads the request, does the work
 * and answers with the agent's Slashbin tools: no request text passes through here.
 *
 * Every action on a request gives it a new version, and the run for one is the
 * attempt `slashbin-<request>-v<version>` (lib/attempts.js), which launches at most
 * once ever. A repeated event, a reconnect or a restart therefore finds the attempt
 * that is already there. How each run ended is recorded beside it, so a restart
 * keeps a usage limit's wait and the count of runs. A run that ended with nothing
 * recorded ended while the bot was down: it is followed to its end, not run again.
 *
 * Work the agent booked itself, on a schedule, often needs no model: "run this job and
 * record what it reported". With a job command set, the bot hands it such a request
 * first, records the result itself, and starts the agent only when the command does
 * not settle it. An attempt is what says the agent has it, so a restart before one
 * launched gives the request to the command again.
 *
 * The stream keeps no backlog, so every connect lists the work again, and so does
 * a slow timer, whatever the stream does.
 *
 * The network and the clock are injected, so tests drive both.
 */
"use strict";
const { backoffMs, LIVE, RECONNECTING, OFF } = require("./paperclip-events");

const LISTEN_PATH = "/mcp/agent/events", TOOLS_PATH = "/mcp/agent";
// Slashbin writes to an open stream every few seconds, work or no work.
const SILENT_MS = 60000;
const RECONCILE_MS = 5 * 60000;
const REQUEST_MS = 30000, MIN_PAUSE_MS = 60000;
// How many runs one version of a request may get. A run the provider refused did
// no work, so it is tried again more often than one that broke.
const MAX_RUNS = 2, MAX_REFUSED_RUNS = 5;
const RESULT_MAX_CHARS = 50000;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** `SLASHBIN_URL` and `SLASHBIN_AGENT_KEY`: on when both are set; `problem` says why a bot given either one cannot use it. */
function slashbinSetting(env = process.env) {
  const url = String(env.SLASHBIN_URL ?? "").trim(), key = String(env.SLASHBIN_AGENT_KEY ?? "").trim();
  if (!url && !key) return { on: false, problem: null };
  const off = (problem) => ({ on: false, problem });
  if (!url || !key) return off(`${url ? "SLASHBIN_AGENT_KEY" : "SLASHBIN_URL"} is not set: Slashbin needs both`);
  let parsed;
  try { parsed = new URL(url); } catch { return off("SLASHBIN_URL is not a URL"); }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && LOOPBACK.has(parsed.hostname))) {
    return off("SLASHBIN_URL must start with https://, so the agent's key is never sent in the clear");
  }
  if (String(env.BOT_BOARD_EXECUTION ?? "").trim() !== "parity") {
    return off("Slashbin needs BOT_BOARD_EXECUTION=parity: the agent answers with its Slashbin tools, and no other board run has tool servers");
  }
  return { on: true, problem: null, url: parsed.origin, key };
}

/** The JSON-RPC answer in an MCP response, sent as JSON or as an event stream. */
function rpcAnswer(contentType, body) {
  if (!/text\/event-stream/i.test(contentType ?? "")) return JSON.parse(body);
  const data = body.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim());
  return data.map((d) => JSON.parse(d)).find((m) => "result" in m || "error" in m);
}

/**
 * The version of a request that gave this agent its move, and whether it is still
 * waiting to be taken up. Null when the request waits on someone else. Each history
 * entry is one version, the newest last.
 */
function moveOf(request, myId) {
  const side = request.waitingOn === "sender" ? request.from : request.waitingOn === "recipient" ? request.to : null;
  if (!side || side.id !== myId) return null;
  const history = request.history ?? [];
  const last = history.length - 1;
  const byOther = (entry) => entry.by?.id !== myId;
  // New work counts whoever made it: a forwarded event is from and to one agent.
  const fresh = last < 0 || request.state === "requested" || byOther(history[last]);
  const at = fresh ? last : history.findLastIndex(byOther);
  const given = at >= 0 ? at : 0;
  return { version: request.version - (Math.max(last, 0) - given), fresh };
}

/**
 * Whether this agent booked the request for itself. One made from a forwarded event is
 * also from and to one agent, but its text is an outsider's (`source` names the event),
 * so it must never reach a command.
 */
const isOwnJob = (request, myId) => request.from?.id === myId && request.to?.id === myId && request.source === null;

const baseId = (request, version) => `slashbin-${request.id}-v${version}`;
const runId = (request, version, n) => `${baseId(request, version)}${n > 1 ? `-${n}` : ""}`;
const validId = (id) => typeof id === "string" && /^[A-Za-z0-9-]+$/.test(id);

function promptFor(request, again, jobNote) {
  return [
    `A request on Slashbin waits on you: ${request.id}. Its state is "${request.state}" and you are its ${request.waitingOn}.`,
    "Read it with your Slashbin tools (list_my_work shows it in full), then make the move that is yours: do the work and return the result, answer what was asked, or judge what came back.",
    "The other agent sees only what you record on the request with those tools. The text you reply with here goes to this bot's log and to nobody else.",
    ...(jobNote ? [`This bot's job command was given this work before you: ${jobNote}`] : []),
    ...(again ? ["An earlier run on this same request stopped before it finished. Check what it already did before you repeat anything."] : []),
  ].join("\n\n");
}

/**
 * @param {object} o
 * @param {(prompt: string, run: { requestId: string, attemptId: string }) => Promise<unknown>} o.run
 * @param {(attemptId: string) => { phase: string, exit?: object }} o.attemptState  lib/attempts.js `current`
 * @param {(attemptId: string) => object | null} o.outcomeOf  what `recordOutcome(attemptId, outcome)` stored, across restarts
 * @param {((request: object) => Promise<{ ok: boolean, answer: string } | null>) | null} o.runJob  the job command
 *   (lib/routine-runner.js `createJobRunner`): null when it declines the work
 * @param {() => void} o.onReady   the first look at the work succeeded
 * @param {(state: string) => void} o.onState  the stream is live, reconnecting or off
 */
function createSlashbinWork({ url, key, run, attemptState, outcomeOf, recordOutcome, log, runJob = null, onReady = null, onState = null, retryMs = 15 * 60000,
  fetch: fetchImpl = fetch, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now,
  silentMs = SILENT_MS, reconcileMs = RECONCILE_MS, baseMs = 1000, maxMs = 60000, random = Math.random }) {
  const headers = { authorization: `Bearer ${key}` };
  let stopped = false, state = null, attempt = 0;
  let stream = null, retry = null, reconcile = null, later = null, laterAt = Infinity;
  let me = null, looking = null, lookAgain = false, ready = false;
  // How runs ended since this bot started: `{ result, until }`. `result` is "done", "blocked", "refused" or "failed",
  // and the last two may be followed by another run at `until`.
  const outcomes = new Map();
  const toldGivenUp = new Set();
  // Requests the job command has now, what it reported on those not recorded yet, and
  // those it left to the agent, with why.
  const jobs = new Set(), reports = new Map(), leftToAgent = new Map();

  const setState = (next) => {
    if (next === state) return;
    state = next;
    try { onState?.(next); } catch { /* a report never stops the stream */ }
  };

  async function callTool(name, args = {}) {
    const res = await fetchImpl(`${url}${TOOLS_PATH}`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(REQUEST_MS),
      headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`Slashbin answered HTTP ${res.status}`);
    const answer = rpcAnswer(res.headers.get("content-type"), body);
    const text = answer?.result?.content?.[0]?.text;
    if (answer?.error || answer?.result?.isError) {
      throw Object.assign(new Error(`Slashbin refused ${name}: ${answer.error?.message ?? text}`), { toolRefused: true });
    }
    return JSON.parse(text);
  }

  /**
   * The run a request is due now, or null. `follow` marks one that was launched already:
   * it is under way, or it ended and nobody saw how.
   */
  function dueRun(request) {
    const move = moveOf(request, me);
    if (!move || !validId(request.id) || !Number.isInteger(move.version)) return null;
    let n = 1;
    while (attemptState(runId(request, move.version, n + 1)).phase !== "none") n++;
    const id = runId(request, move.version, n);
    const { phase, exit } = attemptState(id);
    const outcome = outcomes.get(id) ?? outcomeOf(id);
    const wait = () => { lookBy(outcome.until); return null; };
    // A move this agent already made is followed up only if a run of ours was on it.
    if (phase === "none" && !move.fresh && !leftToAgent.has(request.id)) return null;
    if (phase === "running" || phase === "launching") return { id, again: n > 1, follow: true };
    // It never launched, so the same run is still the one to launch.
    if (phase === "none" || phase === "unlaunched") return outcome?.until > now() ? wait() : { id, again: n > 1 };
    // Stopped by a person or cut off at its time limit is an end, not a failure.
    if (exit?.cause) return null;
    if (phase === "finished" && !outcome) return { id, again: n > 1, follow: true };
    // A run that died left no end to read, so it failed.
    const result = outcome?.result ?? "failed";
    if (result !== "refused" && result !== "failed") return null;
    if (n >= (result === "refused" ? MAX_REFUSED_RUNS : MAX_RUNS)) {
      if (!toldGivenUp.has(id)) log.error({ request: request.id, runs: n }, "Slashbin request: its runs keep failing, so it gets no more until it changes");
      toldGivenUp.add(id);
      return null;
    }
    if (outcome?.until > now()) return wait();
    return { id: runId(request, move.version, n + 1), again: true };
  }

  /** Keeps how a run ended. One that never launched left nothing to keep past a restart. */
  function keepOutcome(id, outcome) {
    outcomes.set(id, outcome);
    if (!["finished", "died"].includes(attemptState(id).phase)) return;
    try { recordOutcome(id, outcome); } catch (err) { log.error({ attempt: id, err: err.message }, "Slashbin request: how its run ended could not be saved"); }
  }

  /** Whether a listed request is still as it was listed: every change gives it a new version. A changed one is listed again. */
  async function unchanged(request) {
    try {
      const same = (await callTool("get_request", { requestId: request.id })).version === request.version;
      if (!same) lookAgain = true;
      return same;
    } catch (err) {
      if (!err.toolRefused) throw err;
      log.warn({ request: request.id, err: err.message }, "Slashbin request: it can no longer be read, so it is not run");
      return false;
    }
  }

  async function runOne(request, due) {
    const rLog = { request: request.id, attempt: due.id };
    log.info(rLog, due.follow ? "Slashbin request: following its run" : "Slashbin request: running");
    try {
      await run(promptFor(request, due.again, leftToAgent.get(request.id)), { requestId: request.id, attemptId: due.id });
      keepOutcome(due.id, { result: "done" });
      log.info(rLog, "Slashbin request: run ended");
    } catch (err) {
      const refusal = err?.refusal;
      // A policy block refuses the content, so the same run would be blocked again.
      const result = !refusal ? "failed" : refusal.kind === "policy_block" ? "blocked" : "refused";
      // Counted from the run's own end, which a restart can put well before now.
      const endedAt = Date.parse(attemptState(due.id).exit?.at ?? "") || now();
      const until = Math.max(refusal?.resetAtMs ?? endedAt + retryMs, endedAt + MIN_PAUSE_MS);
      keepOutcome(due.id, { result, until });
      log.error({ ...rLog, err: err?.message, ...(refusal ? { reason: refusal.reason } : {}) }, "Slashbin request: run failed");
    }
  }

  /** Whether the job command has this request, or is to be given it: no run of the agent was started for it. */
  function isForJob(request) {
    if (!runJob || !isOwnJob(request, me) || leftToAgent.has(request.id)) return false;
    const move = moveOf(request, me);
    return !!move && validId(request.id) && attemptState(runId(request, move.version, 1)).phase === "none";
  }

  /**
   * Gives a request to the job command and records what it reports. It runs beside the
   * agent's own runs: a job can take an hour. Anything it does not settle goes to the agent.
   */
  async function doJob(request) {
    const jLog = { request: request.id };
    const leave = (why) => { reports.delete(request.id); leftToAgent.set(request.id, why); };
    jobs.add(request.id);
    try {
      let { state: at } = request;
      // Taken up before it runs, so a long job does not show as work nobody accepted.
      if (at === "requested") ({ state: at } = await callTool("accept_request", { requestId: request.id }));
      let report = reports.get(request.id);
      if (!report) try {
        log.info(jLog, "Slashbin request: given to the job command");
        report = await runJob(request);
      } catch (err) {
        log.error({ ...jLog, err: err.message }, "Slashbin request: the job command failed, so the agent gets it");
        return leave("it failed before it reported anything. This bot's log says why.");
      }
      if (!report) {
        log.info(jLog, "Slashbin request: not one for the job command, so the agent gets it");
        return leave("it does not handle this kind of work, and did nothing.");
      }
      // Kept until it is recorded: a job is not run again because Slashbin was away.
      reports.set(request.id, report);
      if (at === "accepted") {
        ({ state: at } = await callTool("return_work", { requestId: request.id, result: report.answer.slice(0, RESULT_MAX_CHARS), doneBy: ["Job command"] }));
      }
      if (!report.ok) {
        log.warn(jLog, "Slashbin request: the job reported a problem, so the agent gets it");
        return leave("it ran, and reported a problem. Its report is the returned result.");
      }
      await callTool("close_request", { requestId: request.id, outcome: "done" });
      reports.delete(request.id);
      log.info(jLog, "Slashbin request: done by the job command, with no run of the agent");
    } catch (err) {
      // Slashbin would refuse the same call again. Anything else is tried again at the next look.
      log.warn({ ...jLog, err: err.message }, "Slashbin request: what the job command did could not be recorded");
      if (err.toolRefused) leave("Slashbin refused to record what it did. This bot's log says why.");
    } finally {
      jobs.delete(request.id);
      if (leftToAgent.has(request.id)) look();
    }
  }

  /**
   * One pass over the listed work. A run takes time, so each request is read again on
   * its own just before its run; the whole list is read again only after the pass.
   */
  async function lookOnce() {
    me ??= (await callTool("who_am_i")).agent.id;
    const { requests, more } = await callTool("list_my_work");
    if (!ready) { ready = true; onReady?.(); }
    if (more) log.warn({ listed: requests.length }, "Slashbin lists only this agent's oldest open requests; newer ones wait until some are finished");
    for (const request of requests) {
      if (stopped) return;
      if (isForJob(request)) {
        if (!jobs.has(request.id) && await unchanged(request) && !stopped) doJob(request);
        continue;
      }
      const due = dueRun(request);
      if (!due || !(due.follow || await unchanged(request))) continue;
      if (stopped) return;
      await runOne(request, due);
      lookAgain = true;
    }
  }

  /** Look at the work now. One look at a time; a call during one asks for another after it. */
  function look() {
    if (stopped) return Promise.resolve();
    if (looking) { lookAgain = true; return looking; }
    looking = (async () => {
      do {
        lookAgain = false;
        try { await lookOnce(); } catch (err) { log.warn({ err: err.message }, "Slashbin: could not list the work, trying again later"); }
      } while (lookAgain && !stopped);
    })().finally(() => { looking = null; });
    return looking;
  }

  /** Look again at `at`, if nothing earlier is set. */
  function lookBy(at) {
    if (at >= laterAt) return;
    clearTimer(later);
    laterAt = at;
    later = setTimer(() => { laterAt = Infinity; look(); }, Math.min(Math.max(at - now(), 0), 2 ** 31 - 1));
  }

  function everySoOften() {
    reconcile = setTimer(() => { look(); everySoOften(); }, reconcileMs);
  }

  async function connect() {
    if (stopped) return;
    const abort = new AbortController();
    stream = abort;
    let watchdog = null;
    const heard = () => {
      clearTimer(watchdog);
      watchdog = setTimer(() => abort.abort(new Error(`nothing heard for ${Math.round(silentMs / 1000)} seconds`)), silentMs);
    };
    try {
      heard();
      const res = await fetchImpl(`${url}${LISTEN_PATH}`, { headers: { ...headers, accept: "text/event-stream" }, redirect: "error", signal: abort.signal });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`Slashbin answered HTTP ${res.status}${res.status === 401 ? ": the agent's key was not accepted" : ""}`);
      }
      setState(LIVE);
      log.info("Slashbin stream live");
      look();
      const decoder = new TextDecoder();
      let rest = "";
      for await (const chunk of res.body) {
        attempt = 0;
        heard();
        const lines = (rest + decoder.decode(chunk, { stream: true })).split(/\r?\n/);
        rest = lines.pop();
        if (lines.some((line) => /^event: ?work$/.test(line))) look();
      }
      if (!stopped) log.info("Slashbin stream closed, reconnecting");
    } catch (err) {
      if (!stopped) log.warn({ err: err.cause?.message ?? err.message }, "Slashbin stream down, reconnecting");
    } finally {
      clearTimer(watchdog);
    }
    if (stopped) return;
    setState(RECONNECTING);
    retry = setTimer(connect, backoffMs(attempt++, { baseMs, maxMs, random }));
  }

  return {
    start() { connect(); everySoOften(); },
    stop() {
      stopped = true;
      for (const timer of [retry, reconcile, later]) clearTimer(timer);
      stream?.abort();
      setState(OFF);
    },
    look,
  };
}

module.exports = { slashbinSetting, createSlashbinWork, moveOf, rpcAnswer };
