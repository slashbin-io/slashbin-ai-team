// A Claude board run's seat key reaches the process server through a
// headersHelper file its shell cannot read (slashbin-ai-team#106, EM#626).
// Run: node test/run-headers.test.js
"use strict";
const assert = require("assert");
const { spawnSync } = require("child_process");
const { existsSync, rmSync, statSync, readFileSync } = require("fs");
const { tmpdir } = require("os");
const { boardSettings } = require("../lib/permission-mode");
const { RUN_HEADERS_ENV, HEADERS_HELPER, makeRunRoot, writeRunHeaders } = require("../lib/run-headers");

let failures = 0;
const check = (label, fn) => { try { fn(); console.log(`ok - ${label}`); } catch (e) { failures++; console.log(`FAIL - ${label}\n  ${e.message}`); } };
const under = (dir, p) => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

const run = makeRunRoot(tmpdir(), "run-headers-test-");
const file = writeRunHeaders(run.keys, { agentKey: "seat-key-fixture", runId: "run-1" });

check("the temp folder and the key folder are siblings under one root", () => {
  assert.ok(existsSync(run.tmp));
  assert.strictEqual(file, `${run.keys}/headers.json`);
  assert.ok(under(run.root, run.tmp) && under(run.root, run.keys) && !under(run.tmp, run.keys));
});
check("the key file is the owner's alone, in a folder only the owner opens", () => {
  assert.strictEqual(statSync(file).mode & 0o777, 0o600);
  assert.strictEqual(statSync(run.keys).mode & 0o777, 0o700);
});
check("the helper prints exactly the two headers, as a JSON object of strings", () => {
  const out = spawnSync("sh", ["-c", HEADERS_HELPER], { env: { ...process.env, [RUN_HEADERS_ENV]: file }, encoding: "utf8" });
  assert.strictEqual(out.status, 0);
  assert.deepStrictEqual(JSON.parse(out.stdout), { "x-paperclip-agent-key": "seat-key-fixture", "x-paperclip-run-id": "run-1" });
});
check("an empty key or run id is refused, never written", () => {
  assert.throws(() => writeRunHeaders(run.keys, { agentKey: "", runId: "run-1" }));
  assert.throws(() => writeRunHeaders(run.keys, { agentKey: "k", runId: null }));
  assert.ok(readFileSync(file, "utf8").includes("run-1"));
});
for (const execution of ["engineering", "readonly"]) {
  check(`a ${execution} board run's sandbox denies the key folder and re-allows nothing over it`, () => {
    const s = boardSettings({}, [run.keys], "/srv/bot-cwd", { execution, tmpDir: execution === "engineering" ? run.tmp : null, readPaths: [], writePaths: [], secretFiles: [] });
    const fs = s.sandbox.filesystem;
    assert.strictEqual(s.sandbox.enabled, true);
    assert.strictEqual(s.sandbox.allowUnsandboxedCommands, false);
    assert.ok(fs.denyRead.includes(run.keys));
    for (const a of [...(fs.allowRead || []), ...(fs.allowWrite || [])]) assert.ok(!under(a, run.keys), `${a} re-opens the key folder`);
  });
}
check("removing the root removes the key", () => {
  rmSync(run.root, { recursive: true, force: true });
  assert.ok(!existsSync(file));
});

if (failures) { console.log(`${failures} failed`); process.exit(1); }
console.log("all passed");
