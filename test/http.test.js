import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { GatewayStore } from "../gateway/store.js";
import { fakeFetch, jsonResponse, useTestHome, writeJson } from "../test-support/fixtures.js";

const home = useTestHome();
writeFileSync(join(home, ".env"), "# Synthetic fixture\n");
const { app } = await import("../server.js");
app.set("env", "test");
const server = createServer(app);
const configPath = join(home, "config.json");
const storePath = join(home, "data", "store.json");
const primary = { name: "primary", api: "serpapi", engine: "serp", priority: 1, monthlyQuota: 4, enabled: true };
const backup = { name: "backup", api: "brave", engine: "serp", priority: 2, monthlyQuota: 6, enabled: true };
const web = { ...primary, name: "web", engine: "web" };
const config = { providers: [primary, backup, web], cache: { ttlSeconds: 120 } };

before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal: AbortSignal.timeout(3000) });
});

after(async () => {
  if (server.listening) await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections?.();
  });
});

beforeEach(() => {
  writeJson(configPath, config);
  writeJson(storePath, { usage: {}, cache: {}, logs: [] });
});

function call(path, method = "GET", body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      hostname: "127.0.0.1",
      port: server.address().port,
      path,
      method,
      agent: false,
      headers: payload === undefined ? undefined : {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      },
      signal: AbortSignal.timeout(3000),
    }, (res) => {
      const chunks = [];
      let received = 0;
      res.on("error", reject);
      res.on("data", (chunk) => {
        received += chunk.length;
        if (received > 64 * 1024) {
          req.destroy(new Error("Unexpectedly large HTTP fixture response"));
        } else {
          chunks.push(chunk);
        }
      });
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          const body = res.headers["content-type"]?.startsWith("application/json") ? JSON.parse(text) : text;
          resolve({ status: res.statusCode, body });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

test("REST search validates the engine and reports cache and quota usage", async (t) => {
  process.env.SERPAPI_API_KEY = "dummy-dashboard";
  const hit = { title: "Demo", link: "https://example.test/item", snippet: "Fixture" };
  const expected = { provider: "primary", results: [{ title: "Demo", url: "https://example.test/item", snippet: "Fixture", extra: hit }] };
  const requests = fakeFetch(t, () => jsonResponse({ organic_results: [hit] }));
  assert.deepEqual(await call("/api/search", "POST", { q: "demo" }), { status: 400, body: { error: "informe 'engine' no body" } });
  assert.deepEqual(await call("/api/search", "POST", { engine: "serp", q: "demo" }), {
    status: 200, body: { ...expected, cached: false },
  });
  assert.deepEqual(await call("/api/search", "POST", { engine: "serp", q: "demo" }), {
    status: 200, body: { ...expected, cached: true },
  });
  assert.equal(requests.length, 1);

  // A synthetic old log is outside the 24-hour stats window, even though it stays in history.
  const raw = new GatewayStore(storePath).raw();
  raw.logs.push({ engine: "old", at: Date.now() - 25 * 60 * 60 * 1000, ok: false, cached: false });
  writeJson(storePath, raw);
  const stats = await call("/api/stats");
  assert.equal(stats.status, 200);
  assert.deepEqual(stats.body.byEngine, { serp: { total: 2, ok: 2, cached: 1 } });
  assert.equal(stats.body.total24h, 2);
  assert.equal(stats.body.cacheHitRate, 50);
  assert.equal(stats.body.failed24h, 0);
  assert.deepEqual(stats.body.availableEngines, ["serp", "web"]);

  const status = await call("/api/status");
  assert.equal(status.status, 200);
  // Both SerpApi rows share one of four monthly requests. The Brave row has used none.
  assert.deepEqual(status.body.providers.map(({ used, remaining, percent }) => [used, remaining, percent]), [[1, 3, 25], [0, 6, 0], [1, 3, 25]]);
  assert.deepEqual(status.body.cache, { ttlSeconds: 120, entries: 1 });
  assert.deepEqual(await call("/api/providers/web/reset-usage", "POST"), { status: 200, body: { ok: true } });
  const afterReset = await call("/api/status");
  assert.deepEqual(afterReset.body.providers.map(({ used }) => used), [0, 0, 0]);
  assert.equal(afterReset.body.cache.entries, 1);
  assert.deepEqual(await call("/api/cache/clear", "POST"), { status: 200, body: { ok: true } });
  assert.equal((await call("/api/status")).body.cache.entries, 0);
});

test("REST search returns a gateway error and records an unsuccessful request", async (t) => {
  process.env.SERPAPI_API_KEY = "dummy-dashboard";
  process.env.BRAVE_API_KEY = "dummy-backup";
  const requests = fakeFetch(t, () => new Response("fixture unavailable", { status: 503 }));
  const response = await call("/api/search", "POST", { engine: "serp", q: "broken" });

  // Both configured upstreams failed, so the gateway returns 502 and counts one failed incoming request.
  assert.equal(response.status, 502);
  assert.match(response.body.error, /primary: http 503: fixture unavailable \| backup: http 503: fixture unavailable/);
  assert.equal(requests.length, 2);
  const logs = await call("/api/logs?limit=1");
  assert.equal(logs.status, 200);
  assert.equal(logs.body.length, 1);
  assert.deepEqual({ query: logs.body[0].query, ok: logs.body[0].ok }, { query: "broken", ok: false });
  const stats = await call("/api/stats");
  assert.equal(stats.body.failed24h, 1);
});

test("REST config persists fallback order per engine and rejects an invalid config envelope", async () => {
  const invalid = await call("/api/config", "PUT", { providers: null });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await call("/api/config"), { status: 200, body: config });
  assert.deepEqual(await call("/api/engines/serp/order", "PUT", { order: ["backup", "primary"] }), { status: 200, body: { ok: true } });

  // The new order swaps the two SERP entries. A web entry is outside that order.
  assert.deepEqual(await call("/api/config"), {
    status: 200, body: { ...config, providers: [{ ...primary, priority: 2 }, { ...backup, priority: 1 }, web] },
  });
});

test("REST toggle works without a body and supports an explicit enabled value", async () => {
  // Omitting enabled should invert the persisted value. False is an explicit setting, not an omission.
  assert.deepEqual(await call("/api/providers/primary/toggle", "POST"), { status: 200, body: { ok: true, enabled: false } });
  assert.deepEqual(await call("/api/providers/primary/toggle", "POST", { enabled: false }), { status: 200, body: { ok: true, enabled: false } });
  assert.equal((await call("/api/config")).body.providers[0].enabled, false);
  assert.deepEqual(await call("/api/providers/unknown/toggle", "POST"), { status: 404, body: { error: "provider nao encontrado" } });
});

test("REST keys reject non-text values and save only trimmed, masked keys", async () => {
  const envVar = "HASDATA_API_KEY";
  const envPath = join(home, ".env");
  const empty = readFileSync(envPath, "utf8");
  // JSON arrays and numbers are invalid credential text. They must not change storage or cause a 500.
  for (const value of [42, ["dummy-key"], "   "]) {
    assert.equal((await call("/api/keys", "POST", { envVar, value })).status, 400);
  }
  assert.equal((await call("/api/keys", "POST", { envVar: "NOT_A_PROVIDER_KEY", value: "dummy-value" })).status, 400);
  assert.equal(readFileSync(envPath, "utf8"), empty);
  assert.deepEqual(await call("/api/keys", "POST", { envVar, value: "  dummy-long-value  " }), { status: 200, body: { ok: true, count: 1 } });
  const response = await call("/api/keys");
  assert.equal(response.status, 200);
  const { configured, fields } = response.body.find(({ api }) => api === "hasdata");
  assert.equal(configured, true);
  assert.deepEqual(fields[0].keys, [{ index: 0, masked: "dumm••••alue" }]);
  assert.match(readFileSync(envPath, "utf8"), /^HASDATA_API_KEY=dummy-long-value$/m);
});

test("REST key deletion ignores invalid indexes and removes the indexed key", async () => {
  const envVar = "BRAVE_API_KEY";
  const envPath = join(home, ".env");
  for (const value of ["dummy-first", "dummy-second"]) {
    assert.equal((await call("/api/keys", "POST", { envVar, value })).status, 200);
  }

  // A path containing blank, fractional or non-decimal text does not identify a slot in the key list.
  for (const invalid of ["wrong", "0.5", "%20", "0x0", "-1", "7"]) {
    assert.deepEqual(await call(`/api/keys/${envVar}/${invalid}`, "DELETE"), { status: 200, body: { ok: true, count: 2 } }, invalid);
    assert.match(readFileSync(envPath, "utf8"), /^BRAVE_API_KEY=dummy-first,dummy-second$/m);
  }
  assert.deepEqual(await call(`/api/keys/${envVar}/1`, "DELETE"), { status: 200, body: { ok: true, count: 1 } });
  assert.match(readFileSync(envPath, "utf8"), /^BRAVE_API_KEY=dummy-first$/m);
});
