import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { GatewayStore } from "../gateway/store.js";
import { fakeFetch, jsonResponse, useTestHome, writeJson } from "../test-support/fixtures.js";

const home = useTestHome();
writeFileSync(join(home, ".env"), "# Synthetic fixture\n");
const { app, listenDashboard } = await import("../server.js");
const { dashboardPort } = await import("../gateway/dashboardPort.js");
app.set("env", "test");
const server = createServer(app);
const configPath = join(home, "config.json");
const storePath = join(home, "data", "store.json");
mkdirSync(join(home, "data"));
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

function call(path, method = "GET", body, extraHeaders = {}, raw = false) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined || raw ? body : JSON.stringify(body);
    const req = request({
      hostname: "127.0.0.1",
      port: server.address().port,
      path,
      method,
      agent: false,
      headers: {
        ...(payload === undefined ? {} : {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        }),
        ...extraHeaders,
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

test("invalid JSON and oversized request bodies get specific REST errors", async () => {
  // RFC 9110 §§15.5.1, 15.5.14 distinguish malformed requests from oversized contents.
  assert.deepEqual(await call("/api/search", "POST", '{"q":"fixture",}', {}, true), {
    status: 400, body: { error: "corpo da requisicao precisa conter JSON valido" },
  });
  const body = { q: "x".repeat(100 * 1024) };
  assert.deepEqual(await call("/api/search", "POST", body), {
    status: 413, body: { error: "corpo da requisicao excede o limite de 100 KiB" },
  });
  assert.deepEqual(await call("/api/config"), { status: 200, body: config });
});

test("REST identifies an invalid on-disk config and accepts a repair", async (t) => {
  const requests = fakeFetch(t, () => assert.fail("A corrupt configuration cannot select a provider"));
  // Both JSON syntax and the top-level provider list must be valid for routing.
  for (const [source, message] of [
    ['{"providers": [fixture', "config.json contem JSON invalido"],
    ['{"providers":[null]}', "config.json precisa de uma lista 'providers' com objetos"],
  ]) {
    writeFileSync(configPath, source);
    const error = message + ". Corrija o arquivo no diretorio do ScrapeHub.";
    for (const reply of [
      await call("/api/config"),
      await call("/api/status"),
      await call("/api/search", "POST", { engine: "serp", q: "demo" }),
    ]) assert.deepEqual(reply, { status: 500, body: { error } });
    assert.equal(readFileSync(configPath, "utf8"), source);
  }
  assert.equal(requests.length, 0);
  assert.deepEqual(await call("/api/config", "PUT", config), { status: 200, body: { ok: true } });
  assert.deepEqual(await call("/api/config"), { status: 200, body: config });
});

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

test("dashboard listener accepts numeric ports and binds to loopback", async (t) => {
  const previous = process.env.DASHBOARD_PORT;
  process.env.DASHBOARD_PORT = "0";
  t.after(() => {
    if (previous === undefined) delete process.env.DASHBOARD_PORT;
    else process.env.DASHBOARD_PORT = previous;
  });
  // IANA port numbers are 16-bit. Port 0 asks Node to allocate a port.
  assert.equal(dashboardPort("4545"), 4545);
  for (const value of ["legacy-socket-name", "4550.invalid", "1e3", "-1", "65536"]) {
    assert.throws(() => dashboardPort(value), /DASHBOARD_PORT/);
  }
  const listening = listenDashboard();
  t.after(() => listening.close());
  await once(listening, "listening", { signal: AbortSignal.timeout(3000) });
  assert.equal(listening.address().address, "127.0.0.1");
  assert.ok(listening.address().port > 0);
});

test("foreign origins and Host values cannot read or mutate the local dashboard", async () => {
  const authority = `127.0.0.1:${server.address().port}`;
  const path = "/api/providers/primary/toggle";
  // Fetch Metadata distinguishes same-origin from same-site (including other local ports).
  // https://www.w3.org/TR/fetch-metadata/#sec-fetch-site-header
  for (const headers of [
    { Origin: "https://foreign.example.test" },
    { Origin: "null" },
    { "Sec-Fetch-Site": "cross-site" },
    { "Sec-Fetch-Site": "same-site" },
    { Host: `foreign.example.test:${server.address().port}` },
  ]) {
    assert.equal((await call(path, "POST", undefined, headers)).status, 403);
    assert.equal((await call("/api/keys", "GET", undefined, headers)).status, 403);
  }
  assert.equal((await call("/api/config")).body.providers[0].enabled, true);
  assert.equal((await call(path, "POST", undefined, {
    Host: authority, Origin: `http://${authority}`, "Sec-Fetch-Site": "same-origin",
  })).status, 200);
  assert.equal((await call("/api/config")).body.providers[0].enabled, false);
});

test("key input cannot add dotenv lines and short keys remain fully masked", async () => {
  const path = join(home, ".env");
  const envVar = "SCRAPINGBEE_API_KEY";
  const original = readFileSync(path, "utf8");
  // A key is a single entry in a comma-separated dotenv value.
  for (const value of ["one\nSYNTHETIC_FIELD=two", "one\rSYNTHETIC_FIELD=two", "one\u0000two", "one,two"]) {
    assert.equal((await call("/api/keys", "POST", { envVar, value })).status, 400);
  }
  assert.equal(readFileSync(path, "utf8"), original);
  assert.equal((await call("/api/keys", "POST", { envVar, value: "xy" })).status, 200);
  const keys = await call("/api/keys");
  assert.deepEqual(keys.body.find(({ api }) => api === "scrapingbee").fields[0].keys, [{ index: 0, masked: "••••" }]);
});

test("invalid config changes do not poison later dashboard requests", async () => {
  // Router and dashboard both need provider objects and numerical priority/quota values.
  for (const body of [
    { providers: [null] },
    { providers: [{ ...primary, priority: "first" }] },
    { providers: [{ ...primary, monthlyQuota: -1 }] },
    { providers: [primary, primary] },
    { ...config, cache: { ttlSeconds: "tomorrow" } },
  ]) assert.equal((await call("/api/config", "PUT", body)).status, 400);
  assert.equal((await call("/api/providers/primary/toggle", "POST", { enabled: "false" })).status, 400);
  assert.equal((await call("/api/engines/serp/order", "PUT", { order: ["primary", "primary"] })).status, 400);
  assert.deepEqual((await call("/api/config")).body, config);

  const { enabled, ...withoutEnabled } = primary;
  const legacy = { providers: [withoutEnabled], cache: {} };
  assert.equal((await call("/api/config", "PUT", legacy)).status, 200);
  assert.equal((await call("/api/status")).body.providers[0].enabled, true);
  assert.equal((await call("/api/providers/primary/toggle", "POST")).body.enabled, false);
});

test("malformed searches fail before any provider access", async (t) => {
  const requests = fakeFetch(t, () => assert.fail("Invalid input did not stop at the boundary"));
  process.env.SERPAPI_API_KEY = "dummy-test-boundary";
  // Search text and cache policy have documented types. URL targets use HTTP or HTTPS.
  for (const input of [
    { engine: [], q: "doc" }, { engine: "serp", q: " " }, { engine: "serp", q: [] },
    { engine: "serp", q: "x".repeat(8193) }, { engine: "serp", q: "doc", useCache: "false" },
    { engine: "fetch", url: "data:text/plain,example" },
    { engine: "fetch", url: "https://fixture:pass@example.test/" },
    { engine: "youtube", q: "doc", mode: "other" }, { engine: "amazon", asin: "B00DEMO123", domain: "example.test/path" },
  ]) assert.equal((await call("/api/search", "POST", input)).status, 400);
  assert.equal(requests.length, 0);
  assert.deepEqual((await call("/api/logs?limit=0")).body, []);
  assert.equal((await call("/api/logs?limit=-1")).status, 400);
});

test("upstream diagnostics and old history responses redact configured credentials", async (t) => {
  const key = "synthetic search " + "credential+with#markers";
  process.env.SERPAPI_API_KEY = key;
  delete process.env.BRAVE_API_KEY;
  fakeFetch(t, () => new Response(`upstream echoed ${key} and ${encodeURIComponent(key)}`, { status: 503 }));
  // An upstream may echo the request URL or a decoded credential. Neither belongs in errors or history.
  const reply = await call("/api/search", "POST", { engine: "serp", q: key });
  assert.equal(reply.status, 502);
  assert.match(reply.body.error, /upstream echoed \[redacted\] and \[redacted\]/);
  const file = readFileSync(storePath, "utf8");
  assert.equal(file.includes(key), false);
  assert.equal(file.includes(encodeURIComponent(key)), false);
  new GatewayStore(storePath).logRequest({ engine: "serp", query: key, error: encodeURIComponent(key) });
  const [{ query, error }] = (await call("/api/logs?limit=1")).body;
  assert.deepEqual({ query, error }, { query: "[redacted]", error: "[redacted]" });
});

test("stats count legacy engine names that collide with object properties", async () => {
  new GatewayStore(storePath).logRequest({ engine: "__proto__", ok: true, cached: false });
  const response = await call("/api/stats");
  // Every engine string occupies its own bucket, including inherited Object names.
  assert.equal(Object.hasOwn(response.body.byEngine, "__proto__"), true);
  assert.deepEqual(response.body.byEngine["__proto__"], { total: 1, ok: 1, cached: 0 });
});

test("invalid key deletes preserve runtime credentials from the environment", async () => {
  const envVar = "BING_API_KEY";
  const synthetic = "dummy-" + "environment-only-bing";
  process.env[envVar] = synthetic;
  // Environment-only credentials have no editable slot in the dotenv file.
  assert.deepEqual(await call(`/api/keys/${envVar}/0`, "DELETE"), { status: 200, body: { ok: true, count: 0 } });
  assert.equal(process.env[envVar], synthetic);
  const bing = (await call("/api/keys")).body.find(({ api }) => api === "bing");
  assert.equal(bing.configured, true);
  assert.deepEqual(bing.fields[0].keys, []);
});

test("closing the REST client aborts the pending upstream request", { timeout: 4000 }, async (t) => {
  process.env.SERPAPI_API_KEY = "dummy-" + "http-cancel";
  let notifyStarted;
  let notifyStopped;
  const started = new Promise((resolve) => { notifyStarted = resolve; });
  const stopped = new Promise((resolve) => { notifyStopped = resolve; });
  const requests = fakeFetch(t, ({ signal }) => new Response(new ReadableStream({
    start(stream) {
      signal.addEventListener("abort", () => {
        stream.error(signal.reason);
        notifyStopped();
      }, { once: true });
      notifyStarted();
    },
  })));
  const payload = JSON.stringify({ engine: "serp", q: "disconnect", useCache: false });
  const client = request({
    hostname: "127.0.0.1", port: server.address().port, path: "/api/search", method: "POST", agent: false,
    headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
    signal: AbortSignal.timeout(3000),
  });
  client.on("error", () => {});
  t.after(() => client.destroy());
  client.end(payload);
  await started;
  client.destroy();
  // Once the HTTP connection is gone, fallback cannot deliver a result to that caller.
  await stopped;
  await new Promise(setImmediate);
  assert.equal(requests.length, 1);
  assert.deepEqual(new GatewayStore(storePath).getLogs(), []);
});
