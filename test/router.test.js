import assert from "node:assert/strict";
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
