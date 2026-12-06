import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { ALL_ENV_VARS } from "../gateway/keyMap.js";
import { fakeFetch, jsonResponse, tempDir, useTestHome, writeJson } from "../test-support/fixtures.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => readFileSync(join(root, file), "utf8");
const manifest = JSON.parse(read("package.json"));
const readme = read("README.md");
const examples = new Map(
  [...readme.matchAll(/^## (.+)\r?\n(?:(?!^## )[\s\S])*?^`{3}\w+\r?\n([\s\S]*?)^`{3}$/gm)]
    .map(([, heading, source]) => [heading, source.trimEnd()]),
);

const loopbackFetch = globalThis.fetch;
const home = useTestHome();
const providers = ["maps", "serp", "web"].map((engine) => ({
  name: `demo-${engine}`, engine, api: "serpapi",
}));
const hit = { title: "Pizzaria de teste", website: "https://example.test/pizza", address: "Rua de teste" };
const organic = { title: "Guia de teste", link: "https://example.test/guide", snippet: "Fixture" };
// The Maps and organic fixtures contain one row each. A search picks the only enabled provider for its engine.
const mapsResult = {
  provider: "demo-maps", cached: false,
  results: [{ title: "Pizzaria de teste", url: "https://example.test/pizza", snippet: "Rua de teste", extra: hit }],
};
writeJson(join(home, "config.json"), { providers });
process.env.SERPAPI_API_KEY = "dummy-docs";

const preload = `
  import childProcess from "node:child_process";
  import { syncBuiltinESMExports } from "node:module";
  childProcess.spawn = () => { throw Error("Unexpected browser launch"); };
  syncBuiltinESMExports();
  globalThis.fetch = async (url) => {
    const request = new URL(url);
    const engine = request.searchParams.get("engine");
    const query = request.searchParams.get("q");
    if (request.origin !== "https://serpapi.com") throw Error("Unexpected provider");
    if (engine === "google_maps" && query === "pizzaria Sao Paulo, BR") {
      return new Response(${JSON.stringify(JSON.stringify({ local_results: [hit] }))});
    }
    if (engine === "google" && ["melhores agencias de marketing SP", "python asyncio tutorial"].includes(query)) {
      return new Response(${JSON.stringify(JSON.stringify({ organic_results: [organic] }))});
    }
    throw Error("Unexpected query");
  };
`;

function runNode(args, options = {}) {
  const { NODE_OPTIONS: _nodeOptions, ...env } = process.env;
  const result = spawnSync(process.execPath, [
    "--import", "data:text/javascript," + encodeURIComponent(preload), ...args,
  ], {
    cwd: root, env, timeout: 5000, maxBuffer: 16 * 1024, windowsHide: true, encoding: "utf8", ...options,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return result.stdout.trim();
}

test("README documents the shipped launchers, env fields and default provider order", () => {
  const defaults = JSON.parse(read("config.default.json"));
  const providerNames = {
    hasdata: "HasData", serpapi: "SerpApi", outscraper: "Outscraper", brave: "Brave",
    scraperapi: "ScraperAPI", scrapingbee: "ScrapingBee", bing: "Bing", google_cse: "Google CSE",
  };
  const documented = Object.fromEntries([...readme.matchAll(/^\| (\w+) \| ([^|]+) \|/gm)]
    .filter(([, engine]) => engine !== "Engine")
    .map(([, engine, chain]) => [engine, chain.trim().split(" → ")]));
  const configured = new Map();
  for (const provider of defaults.providers) {
    if (!configured.has(provider.engine)) configured.set(provider.engine, []);
    configured.get(provider.engine).push(provider);
  }
  // Template providers run in ascending priority. The README table and the shipped template must agree.
  assert.deepEqual(documented, Object.fromEntries(Array.from(configured, ([engine, group]) => [
    engine, group.sort((a, b) => a.priority - b.priority).map(({ api }) => providerNames[api]),
  ])));
  const envLines = read(".env.example").trim().split(/\r?\n/).filter(Boolean);
  assert.deepEqual(new Set(envLines), new Set([...Array.from(ALL_ENV_VARS, (key) => `${key}=`), "DASHBOARD_PORT=4545"]));
  assert.match(readme, /\b21600\b/);
  assert.equal(defaults.cache.ttlSeconds, 21600);
  assert.equal(manifest.scripts.dashboard, "node bin/scrapehub.js");
  assert.equal(manifest.bin.scrapehub, "bin/scrapehub.js");
});

test("README MCP configuration starts the documented command over stdio", () => {
  const { mcpServers } = JSON.parse(examples.get("MCP por stdio"));
  const { command, args = [] } = mcpServers.scrapehub;
  // Resolve the npm-installed bin through the manifest to exercise the same program locally.
  // The MCP stdio transport accepts newline-delimited JSON-RPC messages.
  // https://modelcontextprotocol.io/specification/2025-11-25/basic/transports
  assert.equal(command, "scrapehub-mcp");
  assert.ok(Object.hasOwn(manifest.bin, command));
  const input = JSON.stringify({
    jsonrpc: "2.0", id: 42, method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "docs-test", version: "1.0.0" } },
  }) + "\n";
  const response = JSON.parse(runNode([manifest.bin[command], ...args], { input }));
  assert.equal(response.id, 42);
  assert.equal(response.result.serverInfo.name, "scrapehub");
});

test("README HTTP example posts to the dashboard and handles an error response", { timeout: 6000 }, async (t) => {
  const { app } = await import("../server.js");
  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening", { signal: AbortSignal.timeout(3000) });
  const requests = fakeFetch(t, () => jsonResponse({ local_results: [hit] }));
  const output = [];
  const globals = {
    fetch: (url, options) => {
      assert.equal(url, "http://127.0.0.1:4545/api/search");
      assert.deepEqual(JSON.parse(options.body), { engine: "maps", q: "pizzaria", location: "Sao Paulo, BR" });
      return loopbackFetch(`http://127.0.0.1:${server.address().port}/api/search`, {
        ...options, signal: AbortSignal.timeout(3000),
      });
    },
    console: { log: (data) => output.push(data) },
  };
  const run = () => runInNewContext(`(async () => { ${examples.get("API HTTP")} })()`, globals, { timeout: 1000 });
  await run();
  assert.deepEqual(output, [mapsResult]);
  assert.equal(requests[0].url.searchParams.get("q"), "pizzaria Sao Paulo, BR");
  writeJson(join(home, "config.json"), { providers: [] });
  try {
    await assert.rejects(run(), { message: "nenhum provider ativo para engine 'maps'" });
    assert.deepEqual(output, [mapsResult]);
  } finally {
    writeJson(join(home, "config.json"), { providers });
  }
});

test("README CLI examples execute their exact queries and honor the cache flag", () => {
  const lines = examples.get("CLI de busca").split(/\r?\n/);
  for (const [index, engine] of ["maps", "serp", "web"].entries()) {
    // These lines use only bare tokens and double-quoted strings. Pass them as argv without starting a shell.
    const [node, entry, ...args] = [...lines[index].matchAll(/"([^"]*)"|([^\s"]+)/g)]
      .map(([, quoted, bare]) => quoted ?? bare);
    assert.equal(node, "node");
    assert.equal(entry, "main.js");
    const cliHome = tempDir();
    writeJson(join(cliHome, "config.json"), { providers, cache: { ttlSeconds: 60 } });
    const options = { env: { ...process.env, NODE_OPTIONS: "", SCRAPEHUB_HOME: cliHome } };
    const expected = engine === "maps" ? mapsResult : {
      provider: `demo-${engine}`, cached: false,
      results: [{ title: "Guia de teste", url: "https://example.test/guide", snippet: "Fixture", extra: organic }],
    };
    assert.deepEqual(JSON.parse(runNode([entry, ...args], options)), expected);
    // The second query should be a cache hit unless the documented --no-cache flag is present.
    assert.deepEqual(JSON.parse(runNode([entry, ...args], options)), { ...expected, cached: engine !== "serp" });
  }
  assert.equal(lines.length, 3);
});

test("README JavaScript client example prints the title and URL of the Maps fixture", () => {
  const output = runNode(["--input-type=module", "--eval", examples.get("Client JavaScript")]);
  assert.equal(output, "Pizzaria de teste https://example.test/pizza");
});
