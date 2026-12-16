import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const script = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

function renderer(fetch) {
  const elements = new Map();
  const listeners = new Map();
  const getElementById = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        dataset: {},
        appendChild() {},
        addEventListener(event, callback) { listeners.set(`${id}:${event}`, callback); },
      });
    }
    return elements.get(id);
  };
  const context = createContext({
    fetch,
    document: { createElement: () => ({ dataset: {} }), getElementById, querySelector: getElementById, querySelectorAll: () => [] },
    location: { hash: "#/overview" },
    window: { addEventListener() {} },
    setInterval() {},
  });
  // Keep the renderer functions and wiring. Explicitly drive refreshes in each test.
  runInContext(script.slice(0, script.indexOf("// ---- boot ----")), context);
  return { context, getElementById, dispatch: (id, event, payload) => listeners.get(`${id}:${event}`)(payload) };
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
  assert.equal(getElementById("cache-info").textContent, "Falha ao carregar dados do dashboard: fixture");
  unavailable = false;
  await runInContext('loadPage("overview")', context);
  assert.equal(getElementById("cache-info").textContent, "Cache: 0 entradas · TTL 120s");
});

test("failed key saves keep the input retryable and show the server or network error", async () => {
  const paths = [];
  let attempt = 0;
  const { getElementById, dispatch } = renderer(async (path, options) => {
    paths.push(path);
    if (path === "/api/keys" && options?.method === "POST") {
      assert.deepEqual(JSON.parse(options.body), { envVar: "HASDATA_API_KEY", value: "dummy-fixture" });
      if (++attempt === 1) return new Response('{"error":"valor recusado"}', { status: 400 });
      if (attempt === 2) throw new Error("conexao interrompida");
      return new Response('{"ok":true,"count":1}');
    }
    assert.ok(attempt >= 3, "Only a successful save should refresh state");
    const bodies = {
      "/api/status": { cache: { entries: 0, ttlSeconds: 120 }, providers: [] },
      "/api/keys": [], "/api/stats": { availableEngines: [] }, "/api/logs?limit=300": [],
    };
    return new Response(JSON.stringify(bodies[path]));
  });
  const input = getElementById('input[data-envvar="HASDATA_API_KEY"]');
  input.value = "dummy-fixture";
  const button = { dataset: { add: "HASDATA_API_KEY" }, disabled: false, textContent: "+ Adicionar" };

  // A failed POST cannot save the key. Keep the draft and re-enable the same button for a retry.
  for (const detail of ["valor recusado", "conexao interrompida"]) {
    await dispatch("keys-grid", "click", { target: button });
    assert.equal(getElementById("action-error").textContent, `Falha ao atualizar o dashboard: ${detail}`);
    assert.equal(button.disabled, false);
    assert.equal(button.textContent, "+ Adicionar");
    assert.equal(input.value, "dummy-fixture");
  }
  await dispatch("keys-grid", "click", { target: button });
  assert.equal(getElementById("action-error").textContent, "");
  assert.deepEqual(paths, ["/api/keys", "/api/keys", "/api/keys", "/api/status", "/api/keys", "/api/stats", "/api/logs?limit=300"]);
});

test("dashboard encodes provider identifiers in actions and surfaces non-JSON HTTP failures", async () => {
  const { getElementById, dispatch } = renderer(async (path, options) => {
    // RFC 3986 §2.2 requires path separators and fragment delimiters in a name to be escaped.
    assert.equal(path, "/api/providers/first%2Fbackup%23demo/toggle");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { enabled: false });
    return new Response("unavailable", { status: 503 });
  });
  const toggle = { dataset: { name: "first/backup#demo" }, classList: { contains: () => true } };
  await dispatch("providers-body", "click", { target: { closest: () => toggle } });
  assert.equal(getElementById("action-error").textContent, "Falha ao atualizar o dashboard: HTTP 503");
});

test("playground reports a structured search error and renders the next successful result", async () => {
  let query;
  const result = { provider: "fixture", cached: false, results: [] };
  const { getElementById, dispatch } = renderer(async (path, options) => {
    assert.equal(path, "/api/search");
    const body = JSON.parse(options.body);
    assert.deepEqual(body, { engine: "fetch", url: query, useCache: false });
    return query.startsWith("https:")
      ? new Response(JSON.stringify(result))
      : new Response('{"error":"params.url invalido"}', { status: 400 });
  });
  getElementById("pg-engine").value = "fetch";
  getElementById("pg-nocache").checked = true;
  for (query of ["not an HTTP URL", "https://example.test/"]) {
    getElementById("pg-query").value = query;
    await dispatch("playground-form", "submit", { preventDefault() {} });
    assert.equal(getElementById("pg-result").textContent, query.startsWith("https:")
      ? JSON.stringify(result, null, 2) : "Erro: params.url invalido");
  }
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

test("the fallback renderer keeps a legacy engine name and sorts its providers", () => {
  const { context, getElementById } = renderer();
  const cards = [];
  getElementById("fallback-grid").appendChild = (card) => cards.push(card);
  // A name inherited from Object.prototype is still a valid grouping key in an existing config.
  // Lower numerical priority is displayed first.
  runInContext(`
    cachedKeys = [];
    cachedStatus = { providers: [
      { engine: "constructor", name: "later", priority: 2, enabled: true },
      { engine: "constructor", name: "first", priority: 1, enabled: true },
    ] };
    renderFallbackCards();
  `, context);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].dataset.engine, "constructor");
  assert.deepEqual([...cards[0].innerHTML.matchAll(/data-name="(\w+)"/g)].map(([, name]) => name), ["first", "later"]);
});
