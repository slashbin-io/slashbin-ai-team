// A Claude board run's seat key and run id for the shared escalate action
// (process MCP, `x-paperclip-agent-key` / `x-paperclip-run-id`), as a file its
// MCP `headersHelper` prints (slashbin-ai-team#106, EM#626).
//
// Claude Code runs a server's headersHelper itself, on each connection, and
// merges the JSON object it prints into that server's request headers:
// https://code.claude.com/docs/en/mcp#use-dynamic-headers-for-custom-authentication
// The key never enters the run's environment, which the Bash tool inherits
// (https://code.claude.com/docs/en/sandboxing, "Environment variables:
// Inherited from Claude Code"). The file is the only copy, and the run's
// sandbox denies its folder to every shell command (`sandbox.filesystem.denyRead`,
// same page), so it is written only for a run whose settings carry that deny.
//
// Layout: <root>/tmp is the run's own temp folder (TMPDIR, the sandbox's
// writable scratch); <root>/keys holds headers.json, mode 0600 in a 0700
// folder. Removing <root> removes both, so the worker that outlives the bot
// (lib/worker-run.js ownTmp) leaves no key behind when it ends.
"use strict";
const { chmodSync, mkdirSync, mkdtempSync, writeFileSync } = require("fs");
const { join } = require("path");

/** The variable naming the headers file; a path, never the key. */
const RUN_HEADERS_ENV = "PAPERCLIP_RUN_HEADERS_FILE";

/** The headersHelper a process server names in the bot's MCP config. */
const HEADERS_HELPER = `cat "$${RUN_HEADERS_ENV}"`;

/** A run's root folder: { root, tmp, keys }. `tmp` exists; `keys` does not until writeRunHeaders. */
function makeRunRoot(parent, prefix) {
  const root = mkdtempSync(join(parent, prefix));
  const tmp = join(root, "tmp");
  mkdirSync(tmp, { mode: 0o700 });
  return { root, tmp, keys: join(root, "keys") };
}

/** Write the headers file under `keys`; returns its path. Refuses an empty key or run id. */
function writeRunHeaders(keys, { agentKey, runId }) {
  if (!agentKey || !runId) throw new Error("a run's headers need both the seat key and the run id");
  mkdirSync(keys, { mode: 0o700, recursive: true });
  chmodSync(keys, 0o700);
  const file = join(keys, "headers.json");
  writeFileSync(file, JSON.stringify({ "x-paperclip-agent-key": agentKey, "x-paperclip-run-id": runId }), { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

module.exports = { RUN_HEADERS_ENV, HEADERS_HELPER, makeRunRoot, writeRunHeaders };
