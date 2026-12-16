import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fakeFetch, jsonResponse, useTestHome, writeJson } from "../test-support/fixtures.js";

const home = useTestHome();
const { createServer } = await import("../gateway/mcpServer.js");
const server = createServer();
const client = new Client({ name: "test-client", version: "1.0.0" });
const requestOptions = { timeout: 3000 };
const provider = { name: "demo-serp", api: "serpapi", engine: "serp", priority: 1, monthlyQuota: 2 };
const disabled = { name: "demo-maps", api: "hasdata", engine: "maps", priority: 2, enabled: false };

before(async () => {
  process.env.SERPAPI_API_KEY = "dummy-mcp";
  writeJson(join(home, "config.json"), { providers: [provider, disabled], cache: { ttlSeconds: 120 } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport, requestOptions);
});

after(async () => {
  await client.close();
  await server.close();
});

function call(name, args = {}) {
  return client.callTool({ name, arguments: args }, undefined, requestOptions);
}

test("MCP advertises both tools and lists public provider fields", async () => {
  const { tools } = await client.listTools({}, requestOptions);
  const list = await call("scrapehub_list_providers");
  // The documented tools expose the configured providers and their enablement without quota settings or keys.
  assert.deepEqual(tools.map(({ name }) => name).sort(), ["scrapehub_list_providers", "scrapehub_search"]);
  assert.equal(list.isError, undefined);
  assert.equal(list.content[0].type, "text");
  assert.deepEqual(JSON.parse(list.content[0].text), [
    { name: "demo-serp", engine: "serp", api: "serpapi", enabled: true, priority: 1 },
    { name: "demo-maps", engine: "maps", api: "hasdata", enabled: false, priority: 2 },
  ]);
});

test("MCP search translates tool arguments and defaults to cached results", async (t) => {
  const hit = { title: "Demo result", link: "https://example.test/mcp", snippet: "Fixture" };
  const requests = fakeFetch(t, () => jsonResponse({ organic_results: [hit] }));
  const args = { engine: "serp", q: "demo", location: "Demo City" };
  const first = await call("scrapehub_search", args);
  const next = await call("scrapehub_search", args);
  const expected = { provider: "demo-serp", results: [{ title: "Demo result", url: "https://example.test/mcp", snippet: "Fixture", extra: hit }] };

  // One query and location produce one outbound search. The second tool call uses the stored result.
  assert.equal(first.content[0].type, "text");
  assert.deepEqual(JSON.parse(first.content[0].text), { ...expected, cached: false });
  assert.deepEqual(JSON.parse(next.content[0].text), { ...expected, cached: true });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.searchParams.get("q"), "demo Demo City");
});

test("MCP marks invalid arguments and routing errors as tool errors", async (t) => {
  const requests = fakeFetch(t, () => assert.fail("Neither input can reach an upstream adapter"));
  const invalid = await call("scrapehub_search", { engine: "unknown" });
  const unavailable = await call("scrapehub_search", { engine: "maps", q: "demo" });
  // MCP's tool result represents an execution error with isError=true.
  // https://modelcontextprotocol.io/specification/2025-11-25/server/tools
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /engine/i);
  assert.equal(unavailable.isError, true);
  assert.equal(unavailable.content[0].text, "Erro: nenhum provider ativo para engine 'maps'");
  assert.equal(requests.length, 0);
});

test("MCP reports how to repair invalid configuration and reloads the repaired file", async (t) => {
  const path = join(home, "config.json");
  t.after(() => writeJson(path, { providers: [provider, disabled], cache: { ttlSeconds: 120 } }));
  writeFileSync(path, '{"providers": [fixture');
  const requests = fakeFetch(t, () => assert.fail("Invalid configuration must stop routing"));
  // A tool execution error uses isError and exposes a useful text result.
  // https://modelcontextprotocol.io/specification/2025-11-25/server/tools
  for (const result of [
    await call("scrapehub_list_providers"),
    await call("scrapehub_search", { engine: "serp", q: "example" }),
  ]) {
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [{
      type: "text",
      text: "Erro: config.json contem JSON invalido. Corrija o arquivo no diretorio do ScrapeHub.",
    }]);
  }
  assert.equal(requests.length, 0);
  writeJson(path, { providers: [] });
  const repaired = await call("scrapehub_list_providers");
  assert.equal(repaired.isError, undefined);
  assert.deepEqual(JSON.parse(repaired.content[0].text), []);
});

test("MCP cancellation reaches an in-flight provider", { timeout: 3000 }, async (t) => {
  const controller = new AbortController();
  let started;
  let stopped;
  const providerStarted = new Promise((resolve) => { started = resolve; });
  const providerStopped = new Promise((resolve) => { stopped = resolve; });
  fakeFetch(t, ({ signal }) => new Response(new ReadableStream({
    start(stream) {
      signal.addEventListener("abort", () => {
        stream.error(signal.reason);
        stopped();
      }, { once: true });
      started();
    },
  })));
  const request = client.callTool({
    name: "scrapehub_search", arguments: { engine: "serp", q: "cancel fixture", useCache: false },
  }, undefined, { ...requestOptions, signal: controller.signal });
  const cancelled = assert.rejects(request);
  await providerStarted;
  // MCP cancellation requests tell the receiver to stop work for the matching request ID.
  // https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation
  controller.abort();
  await cancelled;
  await providerStopped;
});
