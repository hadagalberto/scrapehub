import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const script = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

function renderer(fetch) {
  const elements = new Map();
  const getElementById = (id) => {
    if (!elements.has(id)) elements.set(id, { dataset: {}, addEventListener() {} });
    return elements.get(id);
  };
  const context = createContext({
    fetch,
    document: { createElement: () => ({}), getElementById, querySelectorAll: () => [] },
    location: { hash: "#/overview" },
    window: { addEventListener() {} },
    setInterval() {},
  });
  // Keep the renderer functions and wiring. Explicitly drive refreshes in each test.
  runInContext(script.slice(0, script.indexOf("// ---- boot ----")), context);
  return { context, getElementById };
}

test("dashboard markup treats history and settings data as text", () => {
  const { context } = renderer();
  // HTML entities keep both text and quoted attributes inert. https://html.spec.whatwg.org/multipage/parsing.html#tokenization
  const fixture = '<mark>Smith & Co.</mark>"';
  const escaped = "&lt;mark&gt;Smith &amp; Co.&lt;/mark&gt;&quot;";
  context.fixture = fixture;
  const history = runInContext("renderLogRow({ at: Date.now(), engine: 'web', provider: 'demo', query: fixture, error: fixture }).innerHTML", context);
  assert.ok(history.includes(`<td>${escaped}</td>`));
  assert.ok(history.includes(`title="${escaped}"`));
  assert.ok(!history.includes(fixture));
  const settings = runInContext("renderSettingsProviderRow({ name: fixture, engine: 'web', api: 'demo' }).innerHTML", context);
  assert.ok(settings.includes(`data-name="${escaped}"`));
  const keys = runInContext("renderKeyField({ envVar: 'KEY', label: 'Key', keys: [{ index: 0, masked: fixture }] })", context);
  assert.ok(keys.includes(`<span class="key-masked">${escaped}</span>`));
});

test("dashboard refresh reports an HTTP failure and recovers on the next refresh", async () => {
  let unavailable = true;
  const responses = {
    "/api/status": { cache: { entries: 0, ttlSeconds: 120 }, providers: [] },
    "/api/stats": { total24h: 0, cacheHitRate: 0, failed24h: 0, availableEngines: [] },
    "/api/keys": [],
    "/api/logs?limit=300": [],
  };
  const { context, getElementById } = renderer(async (path) => ({
    ok: !unavailable,
    status: unavailable ? 500 : 200,
    json: async () => unavailable ? { error: "fixture" } : responses[path],
  }));
  // An HTTP error payload has no status fields to render. A later 200 supplies them.
  await runInContext('loadPage("overview")', context);
  assert.equal(getElementById("cache-info").textContent, "Falha ao carregar dados do dashboard.");
  unavailable = false;
  await runInContext('loadPage("overview")', context);
  assert.equal(getElementById("cache-info").textContent, "Cache: 0 entradas · TTL 120s");
});

test("dashboard engine choices reflect changes to the loaded config", () => {
  const { context, getElementById } = renderer();
  getElementById("pg-query-label").childNodes = [{}];
  getElementById("pg-location-label").style = {};
  getElementById("pg-engine").value = "serp";
  getElementById("history-filter").value = "serp";
  // The latest config adds web while the active serp selection remains valid.
  runInContext('cachedStatus = {}; cachedLogs = []; cachedStats = { availableEngines: ["serp"] }; renderPlayground(); renderHistory()', context);
  runInContext('cachedStats = { availableEngines: ["serp", "web"] }; renderPlayground(); renderHistory()', context);
  for (const id of ["pg-engine", "history-filter"]) {
    const select = getElementById(id);
    assert.match(select.innerHTML, /<option value="web">web<\/option>/);
    assert.equal(select.value, "serp");
  }
});
