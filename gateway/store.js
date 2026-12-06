// Quota tracking e cache persistidos em JSON. Sem sqlite/native deps —
// volume pessoal nao precisa de mais que isso.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { writeAtomically } from "./atomicFile.js";

export function periodKey(period) {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  if (period === "daily") {
    const dd = String(now.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }
  return `${yyyy}-${mm}`;
}

const lockWait = new Int32Array(new SharedArrayBuffer(4));
const CACHE_BUDGET_BYTES = 16 * 1024 * 1024;

function processIsAlive(pid) {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

export class GatewayStore {
  constructor(filePath) {
    this.filePath = filePath;
    mkdirSync(dirname(filePath), { recursive: true });
    if (!existsSync(filePath)) {
      this._withLock(() => {
        if (!existsSync(filePath)) this._write({ usage: {}, cache: {}, logs: [] });
      });
    }
  }

  _read() {
    return JSON.parse(readFileSync(this.filePath, "utf-8"));
  }

  _write(data) {
    writeAtomically(this.filePath, JSON.stringify(data, null, 2));
  }

  _withLock(action) {
    const path = `${this.filePath}.lock`;
    let fd;
    for (let attempt = 0; ; attempt++) {
      try {
        fd = openSync(path, "wx", 0o600);
        break;
      } catch (error) {
        if (error.code !== "EEXIST" || attempt >= 50) throw error;
        Atomics.wait(lockWait, 0, 0, 10);
      }
    }
    try {
      return action();
    } finally {
      closeSync(fd);
      unlinkSync(path);
    }
  }

  _update(update) {
    this._withLock(() => {
      const data = this._read();
      update(data);
      this._write(data);
    });
  }

  // ---- quota ----

  getUsage(provider, period, date = periodKey(period)) {
    const data = this._read();
    const key = `${provider}:${date}`;
    return data.usage[key] || 0;
  }

  _readPending() {
    const path = `${this.filePath}.pending`;
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
  }

  _writePending(entries) {
    const path = `${this.filePath}.pending`;
    if (entries.length) writeAtomically(path, JSON.stringify(entries));
    else rmSync(path, { force: true });
  }

  reserveUsage(provider, period, quota) {
    return this._withLock(() => {
      const date = periodKey(period);
      const key = `${provider}:${date}`;
      const pending = this._readPending().filter(({ pid }) => processIsAlive(pid));
      const used = this.getUsage(provider, period, date) + pending.filter((entry) => entry.key === key).length;
      if (used >= quota) {
        this._writePending(pending);
        return { used, reservation: null };
      }
      const reservation = { key, id: randomUUID(), pid: process.pid };
      this._writePending([...pending, reservation]);
      return { used, reservation };
    });
  }

  releaseUsage({ id }) {
    this._withLock(() => this._removeReservation(id));
  }

  _removeReservation(id) {
    this._writePending(this._readPending().filter((entry) => entry.id !== id));
  }

  incrementUsage(provider, period) {
    const key = `${provider}:${periodKey(period)}`;
    this._update((data) => { data.usage[key] = (data.usage[key] || 0) + 1; });
  }

  resetUsage(provider) {
    this._update((data) => {
      for (const key of Object.keys(data.usage)) {
        if (key.startsWith(`${provider}:`)) delete data.usage[key];
      }
    });
  }

  resetAllUsage() {
    this._update((data) => { data.usage = {}; });
  }

  // ---- cache ----

  // Serializacao estavel (chaves ordenadas em todos os niveis). A versao
  // anterior usava JSON.stringify com array de replacer, que so deixa passar
  // as chaves listadas — os params aninhados viravam {} e toda query do
  // mesmo engine+provider colidia na mesma entrada de cache.
  static cacheKey(engine, provider, params) {
    const stable = (v) => {
      if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
      if (v && typeof v === "object") {
        return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
      }
      return JSON.stringify(v);
    };
    const raw = stable({ engine, provider, params });
    return createHash("sha256").update(raw).digest("hex");
  }

  getCached(key, ttlSeconds) {
    const data = this._read();
    const entry = data.cache[key];
    if (!entry) return null;
    if ((Date.now() - entry.createdAt) / 1000 > ttlSeconds) return null;
    return entry.response;
  }

  setCached(key, provider, response) {
    this._update((data) => {
      data.cache[key] = { response, provider, createdAt: Date.now() };
    });
  }

  clearCache() {
    this._update((data) => { data.cache = {}; });
  }

  raw() {
    return this._read();
  }

  // ---- logs ----

  static MAX_LOGS = 300;

  logRequest(entry) {
    this._update((data) => this._addLog(data, entry));
  }

  _addLog(data, entry) {
    if (!data.logs) data.logs = [];
    data.logs.unshift({ ...entry, at: Date.now() });
    if (data.logs.length > GatewayStore.MAX_LOGS) data.logs.length = GatewayStore.MAX_LOGS;
  }

  recordSuccess(entry, reservation, cache) {
    this._withLock(() => {
      const data = this._read();
      data.usage[reservation.key] = (data.usage[reservation.key] || 0) + 1;
      if (cache) {
        const now = Date.now();
        data.cache[cache.key] = { response: cache.results, provider: entry.provider, createdAt: now };
        let bytes = 0;
        const newestFirst = Object.entries(data.cache).sort(([, a], [, b]) => b.createdAt - a.createdAt);
        for (const [key, value] of newestFirst) {
          if (now - value.createdAt > cache.ttl * 1000) {
            delete data.cache[key];
            continue;
          }
          const size = Buffer.byteLength(JSON.stringify({ [key]: value }, null, 2));
          if (bytes + size > CACHE_BUDGET_BYTES) delete data.cache[key];
          else bytes += size;
        }
      }
      this._addLog(data, entry);
      this._write(data);
      this._removeReservation(reservation.id);
    });
  }

  getLogs(limit = 50) {
    const data = this._read();
    return (data.logs || []).slice(0, limit);
  }
}
