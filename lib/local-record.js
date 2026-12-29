/**
 * The bot's keyed state kept on this machine, for an install that has no company
 * record. Same contract as the record client in lib/schedule-store.js:
 *
 *   get(key)                 {value, version}, or null when the key is absent; throws when it cannot be read
 *   set(key, value, version) {ok:true,row} | {ok:false,currentVersion}; throws when it cannot be written
 *
 * One JSON file per key under `<state root>/local-record`. A save goes to a
 * temporary file that is renamed over the old one, so a crash leaves either the old
 * value or the new one, never half of it. The compare and the write happen under a
 * lock file, because the bot and `summarize.js` are two processes that share the
 * checkpoints; a lock older than LOCK_STALE_MS belongs to a process that died.
 */
const { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } = require("fs");
const { join } = require("path");

const DIR_NAME = "local-record";
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 5_000;
const LOCK_RETRY_MS = 20;

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

class LocalRecord {
  constructor({ stateDir, lockWaitMs = LOCK_WAIT_MS, lockStaleMs = LOCK_STALE_MS }) {
    this.dir = join(stateDir, DIR_NAME); this.lockWaitMs = lockWaitMs; this.lockStaleMs = lockStaleMs;
  }

  _file(key) { return join(this.dir, `${encodeURIComponent(key)}.json`); }

  _read(key) {
    let text;
    try { text = readFileSync(this._file(key), "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
    let row = null;
    try { row = JSON.parse(text); } catch { /* refused below */ }
    // A damaged file is never read as empty: that would write an empty list over whatever it held.
    if (!row || !Number.isInteger(row.version) || row.version < 1 || !("value" in row)) throw new Error(`unreadable file ${this._file(key)}`);
    return { value: row.value, version: row.version };
  }

  async get(key) { return this._read(key); }

  async set(key, value, expectedVersion) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const lock = `${this._file(key)}.lock`;
    await this._lock(lock);
    try { // synchronous from here to the release, so the lock is held for one read and one write
      const current = this._read(key)?.version ?? 0;
      if (current !== expectedVersion) return { ok: false, currentVersion: current };
      const row = { version: current + 1, value };
      const tmp = `${this._file(key)}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(row), { mode: 0o600 });
      renameSync(tmp, this._file(key));
      return { ok: true, row: { value, version: row.version } };
    } finally { rmSync(lock, { force: true }); }
  }

  async _lock(lock) {
    const until = Date.now() + this.lockWaitMs;
    for (;;) {
      try { closeSync(openSync(lock, "wx", 0o600)); return; } catch (e) { if (e.code !== "EEXIST") throw e; }
      try {
        if (Date.now() - statSync(lock).mtimeMs > this.lockStaleMs) { rmSync(lock, { force: true }); continue; }
      } catch (e) { if (e.code !== "ENOENT") throw e; continue; }
      if (Date.now() >= until) throw new Error(`locked: ${lock}`);
      await sleep(LOCK_RETRY_MS);
    }
  }
}

/**
 * The schedules kept here for one bot, for `doctor`: its own list and every channel
 * folder's. Null when this bot keeps none here. A damaged file is reported in `error`.
 */
function keptSchedules(stateDir, bot) {
  const dir = join(stateDir, DIR_NAME);
  const own = encodeURIComponent(`schedules/${String(bot).replace(/[^A-Za-z0-9._-]/g, "_")}`);
  let names;
  try { names = readdirSync(dir); } catch { return null; }
  const files = names.filter((n) => n.endsWith(".json") && (n === `${own}.json` || n.startsWith(`${own}%2F`))).sort().map((n) => join(dir, n));
  if (!files.length) return null;
  const jobs = [];
  for (const file of files) {
    try { jobs.push(...(JSON.parse(readFileSync(file, "utf8")).value?.jobs ?? [])); } catch (e) { return { file, jobs, error: e.message }; }
  }
  return { file: files.length === 1 ? files[0] : dir, jobs };
}

module.exports = { LocalRecord, DIR_NAME, keptSchedules };
