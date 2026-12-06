import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { GatewayStore } from "../gateway/store.js";
import { writeAtomically } from "../gateway/atomicFile.js";
import { tempDir, writeJson } from "../test-support/fixtures.js";

test("quota persists across instances, separates periods and resets by API", () => {
  const path = join(tempDir(), "data", "store.json");
  const store = new GatewayStore(path);
  // Historical periods stay on disk but never count toward today's or this month's quota.
  writeJson(path, { usage: { "alpha:1999-01": 6, "alpha:1999-01-01": 8 }, cache: {}, logs: [] });
  assert.equal(store.getUsage("alpha", "daily"), 0);
  assert.equal(store.getUsage("alpha", "monthly"), 0);
  store.incrementUsage("alpha", "daily");
  store.incrementUsage("alpha", "daily");
  store.incrementUsage("alpha", "monthly");
  store.incrementUsage("alpha-other", "daily");

  const reopened = new GatewayStore(path);
  assert.equal(reopened.getUsage("alpha", "daily"), 2);
  assert.equal(reopened.getUsage("alpha", "monthly"), 1);
  assert.equal(reopened.raw().usage["alpha:1999-01"], 6);
  reopened.resetUsage("alpha");
  assert.equal(reopened.getUsage("alpha", "daily"), 0);
  assert.equal(reopened.getUsage("alpha", "monthly"), 0);
  assert.equal(reopened.raw().usage["alpha:1999-01"], undefined);
  assert.equal(reopened.getUsage("alpha-other", "daily"), 1);
  reopened.resetAllUsage();
  assert.deepEqual(store.raw().usage, {});
});

test("cache key ignores nested object insertion order but distinguishes values and array order", () => {
  // Spell out the alphabetized JSON independently. Arrays preserve their original order.
  const canonical = '{"engine":"web","params":{"filters":[{"a":1,"b":2},"all"],"q":"demo"},"provider":"alpha"}';
  const expected = createHash("sha256").update(canonical).digest("hex");
  assert.equal(GatewayStore.cacheKey("web", "alpha", { q: "demo", filters: [{ b: 2, a: 1 }, "all"] }), expected);
  assert.equal(GatewayStore.cacheKey("web", "alpha", { filters: [{ a: 1, b: 2 }, "all"], q: "demo" }), expected);
  assert.notEqual(GatewayStore.cacheKey("web", "alpha", { q: "demo", filters: [{ a: 1, b: 3 }, "all"] }), expected);
  assert.notEqual(GatewayStore.cacheKey("web", "alpha", { q: "demo", filters: ["all", { a: 1, b: 2 }] }), expected);
  assert.notEqual(GatewayStore.cacheKey("web", "beta", { q: "demo", filters: [{ a: 1, b: 2 }, "all"] }), expected);
});

test("cache distinguishes an empty result from a miss and expires by TTL", (t) => {
  let now = 100_000;
  const realNow = Date.now;
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  const path = join(tempDir(), "store.json");
  const store = new GatewayStore(path);
  assert.equal(store.getCached("missing", 10), null);
  store.setCached("empty-results", "alpha", []);
  const reopened = new GatewayStore(path);

  // The saved value is still fresh at nine seconds and stale after eleven.
  now = 109_000;
  assert.deepEqual(reopened.getCached("empty-results", 10), []);
  now = 111_000;
  assert.equal(reopened.getCached("empty-results", 10), null);
  assert.deepEqual(reopened.getCached("empty-results", 12), []);
  reopened.clearCache();
  assert.equal(store.getCached("empty-results", 12), null);
});

test("request history reads legacy stores and keeps the newest 300 entries", () => {
  const path = join(tempDir(), "store.json");
  writeJson(path, { usage: {}, cache: {} });
  const store = new GatewayStore(path);
  assert.deepEqual(store.getLogs(), []);
  store.logRequest({ query: "first", ok: false });
  assert.equal(store.getLogs(1)[0].query, "first");

  writeJson(path, { usage: {}, cache: {}, logs: Array.from({ length: 300 }, (_, i) => ({ query: `older-${i}` })) });
  store.logRequest({ query: "latest", ok: true });
  // Inserting at the front evicts entry 299 and retains entries 0 through 298.
  const logs = new GatewayStore(path).getLogs(400);
  assert.equal(logs.length, 300);
  assert.deepEqual(logs.slice(0, 2).map(({ query }) => query), ["latest", "older-0"]);
  assert.equal(logs.at(-1).query, "older-298");
  assert.equal(store.getLogs().length, 50);
});

test("concurrent store writers retain both usage counters and keep the JSON readable", { timeout: 6000 }, async (t) => {
  const path = join(tempDir(), "store.json");
  const store = new GatewayStore(path);
  store.setCached("fixture", "fixture", ["x".repeat(64 * 1024)]);
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const moduleUrl = new URL("../gateway/store.js", import.meta.url).href;
  const writers = ["alpha", "beta"].map((name) => new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    (async () => {
      const { GatewayStore } = await import(workerData.moduleUrl);
      const store = new GatewayStore(workerData.path);
      parentPort.postMessage("ready");
      Atomics.wait(workerData.gate, 0, 0, 3000);
      for (let i = 0; i < 16; i++) store.incrementUsage(workerData.name, "monthly");
      parentPort.postMessage("done");
    })().catch((error) => { throw error; });
  `, { eval: true, workerData: { moduleUrl, path, gate, name } }));
  t.after(() => Promise.all(writers.map((writer) => writer.terminate())));
  await Promise.all(writers.map((writer) => once(writer, "message", { signal: AbortSignal.timeout(3000) })));
  const finished = Promise.all(writers.map((writer) => once(writer, "message", { signal: AbortSignal.timeout(3000) })));
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
  assert.deepEqual(await finished, [["done"], ["done"]]);
  // Each writer submits 16 independent increments. No write can discard another writer's updates.
  assert.equal(store.getUsage("alpha", "monthly"), 16);
  assert.equal(store.getUsage("beta", "monthly"), 16);
  assert.deepEqual(store.getCached("fixture", 120), ["x".repeat(64 * 1024)]);
});

test("a reservation from an exited process no longer blocks a quota slot", () => {
  const path = join(tempDir(), "store.json");
  const store = new GatewayStore(path);
  const { NODE_OPTIONS: _nodeOptions, ...env } = process.env;
  const child = spawnSync(process.execPath, [
    "--input-type=module", "--eval",
    'const { GatewayStore } = await import(process.argv[1]); new GatewayStore(process.argv[2]).reserveUsage("alpha", "monthly", 1);',
    new URL("../gateway/store.js", import.meta.url).href, path,
  ], { env, timeout: 3000, maxBuffer: 4096, windowsHide: true, encoding: "utf8" });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const pendingPath = path + ".pending";
  assert.equal(JSON.parse(readFileSync(pendingPath, "utf8"))[0].pid, child.pid);

  // The first process exited without using its reservation. The one available slot can be reassigned.
  const { used, reservation } = store.reserveUsage("alpha", "monthly", 1);
  assert.equal(used, 0);
  assert.equal(reservation.pid, process.pid);
  store.releaseUsage(reservation);
  assert.equal(existsSync(pendingPath), false);
  assert.deepEqual(store.raw(), { usage: {}, cache: {}, logs: [] });
});

test("a failed atomic replacement removes its temporary file and preserves the target", () => {
  const dir = tempDir();
  const blocked = join(dir, "store.json");
  mkdirSync(blocked);
  writeFileSync(join(blocked, "marker"), "preserve");
  // Renaming a regular file over a nonempty directory fails on both Windows and POSIX.
  assert.throws(() => writeAtomically(blocked, "{}"));
  assert.deepEqual(readdirSync(dir), ["store.json"]);
  assert.equal(readFileSync(join(blocked, "marker"), "utf8"), "preserve");
});
