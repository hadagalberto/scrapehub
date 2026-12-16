import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { fakeFetch, jsonResponse, useTestHome, writeJson } from "../test-support/fixtures.js";

const home = useTestHome();
const { Router } = await import("../gateway/router.js");

const primary = { name: "primary", engine: "serp", api: "serpapi", priority: 1, monthlyQuota: 5 };
const backup = { name: "backup", engine: "serp", api: "brave", priority: 2, monthlyQuota: 5 };
const hit = { title: "Synthetic result", link: "https://example.test/result", snippet: "Synthetic summary" };
const result = { title: "Synthetic result", url: "https://example.test/result", snippet: "Synthetic summary", extra: hit };

function configure(providers, ttlSeconds = 0) {
  writeJson(join(home, "config.json"), { providers, cache: { ttlSeconds } });
}

beforeEach(() => {
  const { store } = new Router();
  writeJson(store.filePath, { usage: {}, cache: {}, logs: [] });
  process.env.SERPAPI_API_KEY = "dummy-search";
  process.env.BRAVE_API_KEY = "dummy-backup";
});

test("a rate-limited first key rotates within the same provider before fallback", async (t) => {
  configure([backup, primary]);
  process.env.SERPAPI_API_KEY = "dummy-limited,dummy-available";
  const requests = fakeFetch(t, ({ url }) => url.searchParams.get("api_key") === "dummy-limited"
    ? new Response("rate limited", { status: 429 })
    : jsonResponse({ organic_results: [hit] }));

  // HTTP 429 is a rate limit (RFC 6585 §4). Only the successful outbound search consumes local quota.
  const router = new Router();
  assert.deepEqual(await router.search("serp", { q: "demo" }), { provider: "primary", cached: false, results: [result] });
  assert.deepEqual(requests.map(({ url }) => [url.hostname, url.searchParams.get("api_key")]), [
    ["serpapi.com", "dummy-limited"],
    ["serpapi.com", "dummy-available"],
  ]);
  assert.equal(router.store.getUsage("serpapi", "monthly"), 1);
  assert.equal(router.store.getUsage("brave", "monthly"), 0);
});

test("an ordinary provider failure falls back without retrying other keys", async (t) => {
  configure([backup, { ...backup, name: "disabled", priority: 0, enabled: false }, primary]);
  process.env.SERPAPI_API_KEY = "dummy-first,dummy-second";
  const fallback = { title: "Backup result", url: "https://example.test/backup", description: "Backup summary" };
  const requests = fakeFetch(t, ({ url }) => url.hostname === "serpapi.com"
    ? new Response("upstream unavailable", { status: 503 })
    : jsonResponse({ web: { results: [fallback] } }));

  // A 503 describes the service, so a second credential would hit the same unavailable service.
  const router = new Router();
  assert.deepEqual(await router.search("serp", { q: "demo" }), {
    provider: "backup", cached: false,
    results: [{ title: "Backup result", url: "https://example.test/backup", snippet: "Backup summary", extra: fallback }],
  });
  assert.deepEqual(requests.map(({ url }) => url.hostname), ["serpapi.com", "api.search.brave.com"]);
  assert.equal(router.store.getUsage("serpapi", "monthly"), 0);
  assert.equal(router.store.getUsage("brave", "monthly"), 1);
});

test("quota is shared across engines, with cached results still available after exhaustion", async (t) => {
  configure([{ ...primary, monthlyQuota: 1 }, { ...primary, name: "web-primary", engine: "web", monthlyQuota: 1 }], 120);
  const requests = fakeFetch(t, () => jsonResponse({ organic_results: [hit] }));
  assert.deepEqual(await new Router().search("serp", { q: "demo" }), { provider: "primary", cached: false, results: [result] });

  // One shared monthly request can fund a cache hit but cannot fund a different outbound search.
  const reopened = new Router();
  assert.deepEqual(await reopened.search("serp", { q: "demo" }), { provider: "primary", cached: true, results: [result] });
  await assert.rejects(reopened.search("web", { q: "demo" }), /web-primary: quota esgotada \(1\/1\)/);
  await assert.rejects(reopened.search("serp", { q: "demo", useCache: false }), /primary: quota esgotada \(1\/1\)/);
  assert.equal(requests.length, 1);
  assert.deepEqual(reopened.store.getLogs().map(({ engine, cached, ok }) => ({ engine, cached, ok })), [
    { engine: "serp", cached: false, ok: false },
    { engine: "web", cached: false, ok: false },
    { engine: "serp", cached: true, ok: true },
    { engine: "serp", cached: false, ok: true },
  ]);
});

test("cache bypass performs a new search without replacing the cached response", async (t) => {
  configure([primary], 120);
  const router = new Router();
  const replacement = { title: "Alternate", link: "https://example.test/alternate", snippet: "Fresh result" };
  let payload = hit;
  const requests = fakeFetch(t, () => jsonResponse({ organic_results: [payload] }));

  await router.search("serp", { q: "demo" });
  payload = replacement;
  assert.deepEqual(await router.search("serp", { q: "demo", useCache: false }), {
    provider: "primary", cached: false,
    results: [{ title: "Alternate", url: "https://example.test/alternate", snippet: "Fresh result", extra: replacement }],
  });
  // A bypass skips cache reads and writes, while both outbound successes count.
  assert.deepEqual(await router.search("serp", { q: "demo" }), { provider: "primary", cached: true, results: [result] });
  assert.equal(requests.length, 2);
  assert.equal(router.store.getUsage("serpapi", "monthly"), 2);
});

test("programmatic routing rejects invalid objects and engine types before trying providers", async (t) => {
  configure([primary]);
  const requests = fakeFetch(t, () => assert.fail("Invalid client inputs must not reach the provider"));
  // The client accepts an engine name and an options object.
  const router = new Router();
  await assert.rejects(router.search("serp", null), { status: 400 });
  await assert.rejects(router.search(Symbol("serp"), { q: "demo" }), { status: 400 });
  assert.equal(requests.length, 0);
});

test("search rejects malformed adapter parameters before forwarding valid values", async (t) => {
  configure([{ name: "demo", engine: "web", api: "google_cse" }]);
  process.env.GOOGLE_CSE_API_KEY = "dummy-router";
  process.env.GOOGLE_CSE_CX = "dummy-search-id";
  const requests = fakeFetch(t, () => jsonResponse({ items: [] }));
  const router = new Router();
  // Unsupported objects, non-finite numbers and oversized arrays cannot represent accepted parameters.
  for (const fields of [{ a: 1 }, Infinity, [false, { a: 1 }], Array(101).fill("a")]) {
    await assert.rejects(router.search("web", { q: "fixture", fields }), { status: 400, message: "params.fields invalido" });
  }
  assert.equal(requests.length, 0);
  // URLSearchParams converts the list to its string representation, preserving order.
  // https://url.spec.whatwg.org/#dom-urlsearchparams-set
  assert.deepEqual(await router.search("web", { q: "fixture", fields: ["queries", "items"] }), {
    provider: "demo", cached: false, results: [],
  });
  assert.equal(requests[0].url.searchParams.get("fields"), "queries,items");
});

test("failed routing reports missing keys and quota exhaustion without a network request", async (t) => {
  configure([{ ...primary, monthlyQuota: 0 }, backup]);
  delete process.env.BRAVE_API_KEY;
  const requests = fakeFetch(t, () => assert.fail("No outbound request should be possible"));
  const router = new Router();
  const error = "todos os providers falharam para engine 'serp': primary: quota esgotada (0/0) | backup: BRAVE_API_KEY nao configurada no .env";
  // Both causes are retained in priority order, so callers can diagnose why fallback stopped.
  await assert.rejects(router.search("serp", { q: "demo" }), { message: error });
  const [{ at, ...log }] = router.store.getLogs();
  assert.ok(Number.isFinite(at));
  assert.deepEqual(log, { engine: "serp", provider: null, cached: false, ok: false, query: "demo", error });
  assert.equal(requests.length, 0);
});

test("the same router sees provider changes on disk", async (t) => {
  configure([{ ...primary, enabled: false }]);
  const requests = fakeFetch(t, () => jsonResponse({ organic_results: [] }));
  const router = new Router();
  // A disabled provider cannot handle a search until dashboard configuration enables it.
  await assert.rejects(router.search("serp", { q: "demo" }), /nenhum provider ativo para engine 'serp'/);
  assert.equal(requests.length, 0);
  configure([primary]);
  assert.deepEqual(await router.search("serp", { q: "demo" }), { provider: "primary", cached: false, results: [] });
  assert.equal(requests.length, 1);
});

test("overlapping searches cannot both spend the last shared quota slot", { timeout: 3000 }, async (t) => {
  configure([{ ...primary, monthlyQuota: 1 }, { ...primary, name: "web-primary", engine: "web", monthlyQuota: 1 }, backup]);
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  const requests = fakeFetch(t, ({ url }) => url.hostname === "serpapi.com" ? pending : jsonResponse({ web: { results: [] } }));
  const first = new Router().search("web", { q: "first" });
  try {
    // The first outbound request already reserved the only SerpApi slot, so SERP must fall back to Brave.
    assert.deepEqual(await new Router().search("serp", { q: "second" }), { provider: "backup", cached: false, results: [] });
    assert.deepEqual(requests.map(({ url }) => url.hostname), ["serpapi.com", "api.search.brave.com"]);
  } finally {
    finish(jsonResponse({ organic_results: [] }));
    await first;
  }
  assert.equal(new Router().store.getUsage("serpapi", "monthly"), 1);
});

test("concurrent rate-limit retries use distinct keys per search", { timeout: 3000 }, async (t) => {
  configure([primary]);
  process.env.SERPAPI_API_KEY = "dummy-rotate-one,dummy-rotate-two";
  let resolveFirst;
  let resolveSecond;
  const firstResponse = new Promise((resolve) => { resolveFirst = resolve; });
  const secondResponse = new Promise((resolve) => { resolveSecond = resolve; });
  const requests = fakeFetch(t, ({ url }) => {
    const q = url.searchParams.get("q");
    const matches = requests.filter(({ url: requestUrl }) => requestUrl.searchParams.get("q") === q);
    if (matches.length === 1) return q === "one" ? firstResponse : secondResponse;
    if (matches[0].url.searchParams.get("api_key") === url.searchParams.get("api_key")) {
      return new Response("rate limited", { status: 429 });
    }
    return jsonResponse({ organic_results: [] });
  });
  const router = new Router();
  const searches = Promise.all([router.search("serp", { q: "one" }), router.search("serp", { q: "two" })]);
  // A 429 (RFC 6585 §4) for each first attempt must send each search to its other key.
  resolveFirst(new Response("rate limited", { status: 429 }));
  resolveSecond(new Response("rate limited", { status: 429 }));
  await searches;
  for (const query of ["one", "two"]) {
    assert.deepEqual(new Set(requests.filter(({ url }) => url.searchParams.get("q") === query)
      .map(({ url }) => url.searchParams.get("api_key"))), new Set(["dummy-rotate-one", "dummy-rotate-two"]));
  }
});

test("cancellation stops fallback and releases quota for the next request", { timeout: 3000 }, async (t) => {
  configure([{ ...primary, monthlyQuota: 1 }, backup]);
  const controller = new AbortController();
  const requests = fakeFetch(t, ({ url, signal }) => {
    if (url.searchParams.get("q") !== "cancel") return jsonResponse({ organic_results: [] });
    return new Response(new ReadableStream({
      start(stream) {
        signal.addEventListener("abort", () => stream.error(signal.reason), { once: true });
      },
    }));
  });
  const router = new Router();
  const attempt = router.search("serp", { q: "cancel" }, controller.signal);
  controller.abort();
  // Cancelled work should neither turn into another upstream call nor count as a completed search.
  await assert.rejects(attempt, /busca cancelada/);
  assert.equal(requests.length, 1);
  assert.deepEqual(router.store.getLogs(), []);
  assert.deepEqual(await router.search("serp", { q: "try again" }), { provider: "primary", cached: false, results: [] });
});

test("a request crossing midnight consumes quota in the period where it started", async (t) => {
  configure([{ ...primary, monthlyQuota: 1 }]);
  const RealDate = Date;
  let now = new RealDate(2026, 11, 31, 23, 59, 59).getTime();
  class FixtureDate extends RealDate {
    constructor() { super(now); }
    static now() { return now; }
  }
  globalThis.Date = FixtureDate;
  t.after(() => { globalThis.Date = RealDate; });
  fakeFetch(t, () => {
    now = new RealDate(2027, 0, 1, 0, 0, 1).getTime();
    return jsonResponse({ organic_results: [] });
  });
  const router = new Router();
  await router.search("serp", { q: "old period" });
  // The search was admitted against December's quota. January's full allowance is still available.
  assert.deepEqual(router.store.raw().usage, { "serpapi:2026-12": 1 });
  await router.search("serp", { q: "new period" });
  assert.deepEqual(router.store.raw().usage, { "serpapi:2026-12": 1, "serpapi:2027-01": 1 });
});

test("new cache writes reclaim expired entries without removing fresh legacy entries", async (t) => {
  configure([primary], 120);
  const router = new Router();
  const live = { response: [], createdAt: Date.now(), provider: "legacy" };
  writeJson(router.store.filePath, {
    usage: {},
    cache: { live, expired: { ...live, createdAt: live.createdAt - 121_000 } },
    logs: [],
  });
  fakeFetch(t, () => jsonResponse({ organic_results: [hit] }));
  await router.search("serp", { q: "new" });
  // The documented TTL is 120 s. A 121 s entry has expired and a new entry fits beside the live one.
  const { cache } = router.store.raw();
  assert.deepEqual(cache.live, live);
  assert.equal(Object.hasOwn(cache, "expired"), false);
  assert.equal(Object.keys(cache).length, 2);
});

test("a CLI process sees quota held by another process sharing the store", { timeout: 6000 }, async (t) => {
  configure([{ ...primary, monthlyQuota: 1 }]);
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  fakeFetch(t, () => pending);
  const router = new Router();
  const active = router.search("serp", { q: "first request" });
  try {
    const env = { ...process.env };
    delete env.SERPAPI_API_KEY;
    delete env.NODE_OPTIONS;
    const entry = fileURLToPath(new URL("../main.js", import.meta.url));
    const result = spawnSync(process.execPath, [entry, "serp", "second request"], {
      env, timeout: 3000, maxBuffer: 16 * 1024, encoding: "utf8", windowsHide: true,
    });
    // Sharing a store means the other process checks a pending reservation before looking for a key.
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /quota esgotada \(1\/1\)/);
  } finally {
    finish(jsonResponse({ organic_results: [] }));
    await active;
  }
  assert.equal(router.store.getUsage("serpapi", "monthly"), 1);
  assert.equal(existsSync(router.store.filePath + ".pending"), false);
  assert.equal(existsSync(router.store.filePath + ".lock"), false);
});

test("cache evicts the oldest entries when fresh data exceeds its byte budget", async (t) => {
  configure([primary], 120);
  const router = new Router();
  const now = Date.now();
  const oldPayload = ["x".repeat(6 * 1024 * 1024)];
  writeJson(router.store.filePath, {
    usage: {}, logs: [],
    cache: Object.fromEntries([["oldest", 3000], ["middle", 2000], ["newest", 1000]]
      .map(([key, age]) => [key, { createdAt: now - age, provider: "legacy", response: oldPayload }])),
  });
  fakeFetch(t, () => jsonResponse({ organic_results: [] }));
  await router.search("serp", { q: "cache budget" });
  const { cache } = router.store.raw();
  // Three 6 MiB entries exceed 16 MiB. Two recent legacy entries plus the small new result fit.
  assert.equal(Object.hasOwn(cache, "oldest"), false);
  assert.ok(Object.hasOwn(cache, "middle"));
  assert.ok(Object.hasOwn(cache, "newest"));
  assert.equal(Object.keys(cache).length, 3);
});
