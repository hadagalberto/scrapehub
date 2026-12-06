import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir, useTestHome, writeJson } from "../test-support/fixtures.js";

const home = useTestHome();
const root = fileURLToPath(new URL("../", import.meta.url));
writeJson(join(home, "config.json"), { providers: [] });

function run(entry, args = [], input, overrides) {
  const env = { ...process.env, ...overrides };
  delete env.NODE_OPTIONS;
  const headless = `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    childProcess.spawn = () => { throw new Error("Unexpected browser launch"); };
    syncBuiltinESMExports();
  `;
  return spawnSync(process.execPath, [
    "--import", "data:text/javascript," + encodeURIComponent(headless), join(root, entry), ...args,
  ], {
    cwd: root, env, input, timeout: 3000, maxBuffer: 16 * 1024, encoding: "utf8", windowsHide: true,
  });
}

test("CLI reports a missing query and mistyped flags before routing", () => {
  // The usage requires a positional query. An unknown flag cannot silently change the command's intent.
  for (const [args, message] of [
    [[], /Uso: node main.js/],
    [["web", "--no-cache"], /Uso: node main.js/],
    [["web", "demo", "--no-cahce"], /argumento inesperado "--no-cahce"/],
    [["web", "demo", "extra\nargument"], /argumento inesperado "extra\\nargument"/],
  ]) {
    const result = run("main.js", args, undefined, { SCRAPEHUB_HOME: join(home, "unused") });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, message);
    assert.equal(result.stderr.trim().split(/\r?\n/).length, 1);
    assert.equal(existsSync(join(home, "unused")), false);
  }
});

test("CLI --location requires its own value and does not swallow another flag", () => {
  // A value-less flag must fail during parsing before routing. Every subprocess uses an empty provider config.
  for (const flags of [["--location"], ["--location", "--no-cache"]]) {
    const result = run("main.js", ["web", "demo", ...flags]);
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--location precisa de um valor/);
  }
  const withValue = run("main.js", ["web", "demo", "--location", "Demo City", "--no-cache"]);
  assert.ifError(withValue.error);
  assert.match(withValue.stderr, /nenhum provider ativo/);
});

test("both MCP binaries reply over stdio without dashboard output", () => {
  // MCP stdio uses newline-delimited UTF-8 JSON-RPC. https://modelcontextprotocol.io/specification/2025-11-25/basic/transports
  const request = JSON.stringify({
    jsonrpc: "2.0", id: 21, method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fixture", version: "1.0.0" } },
  }) + "\n";
  for (const [entry, args] of [["bin/mcp.js", []], ["bin/scrapehub.js", ["mcp"]]]) {
    const result = run(entry, args, request);
    assert.ifError(result.error);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    const response = JSON.parse(result.stdout.trim());
    assert.equal(response.id, 21);
    assert.equal(response.result.serverInfo.name, "scrapehub");
  }
});

test("startup failures on a blocked data directory are brief and leave the file intact", () => {
  const blocked = join(home, "blocked");
  writeFileSync(blocked, "fixture");
  // A regular file cannot serve as the parent directory for the config or JSON store.
  for (const [entry, args, prefix] of [
    ["main.js", ["web", "demo"], "Erro:"],
    ["bin/mcp.js", [], "Erro ao iniciar MCP:"],
    ["bin/scrapehub.js", ["mcp"], "Erro ao iniciar MCP:"],
    ["bin/scrapehub.js", [], "Erro ao iniciar dashboard:"],
    ["server.js", [], "Erro ao iniciar dashboard:"],
  ]) {
    const result = run(entry, args, undefined, { SCRAPEHUB_HOME: blocked, DASHBOARD_PORT: "0" });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.startsWith(prefix));
    assert.match(result.stderr, /blocked|SCRAPEHUB_HOME/);
    assert.equal(result.stderr.trim().split(/\r?\n/).length, 1);
    assert.equal(readFileSync(blocked, "utf8"), "fixture");
  }
});

test("dashboard startup reports an invalid or occupied port with a nonzero exit", { timeout: 10000 }, async (t) => {
  const occupyingServer = createServer();
  occupyingServer.listen(0, "127.0.0.1");
  t.after(() => occupyingServer.close());
  await once(occupyingServer, "listening", { signal: AbortSignal.timeout(3000) });
  const port = occupyingServer.address().port;
  // Invalid TCP port syntax and an already-held loopback port cannot open a listener.
  for (const entry of ["server.js", "bin/scrapehub.js"]) {
    for (const [value, message] of [
      ["not-a-port", /DASHBOARD_PORT precisa ser um inteiro/],
      [String(port), new RegExp(`porta ${port} em uso.*DASHBOARD_PORT`)],
    ]) {
      const result = run(entry, [], undefined, { DASHBOARD_PORT: value });
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.match(result.stderr, message);
      assert.equal(result.stderr.trim().split(/\r?\n/).length, 1);
      assert.equal(result.stdout, "");
    }
  }
});

test("the dashboard launcher bootstraps a new home and passes its bound URL to the opener", () => {
  const cleanHome = tempDir();
  // Stub the OS command before importing the entry point. Exercise a real loopback bind and its callback.
  const preload = `
    import childProcess from "node:child_process";
    import { EventEmitter } from "node:events";
    import { syncBuiltinESMExports } from "node:module";
    import { Server } from "node:net";
    const listen = Server.prototype.listen;
    let server;
    Server.prototype.listen = function (...args) {
      server = this;
      return listen.apply(this, args);
    };
    childProcess.spawn = (_command, args) => {
      process.stdout.write("OPEN " + args.at(-1) + "\\n");
      server.close();
      return Object.assign(new EventEmitter(), { unref() {} });
    };
    syncBuiltinESMExports();
  `;
  const launched = spawnSync(process.execPath, [
    "--import", "data:text/javascript," + encodeURIComponent(preload),
    join(root, "bin/scrapehub.js"),
  ], {
    cwd: root, env: { ...process.env, NODE_OPTIONS: "", SCRAPEHUB_HOME: cleanHome, DASHBOARD_PORT: "0" },
    timeout: 3000, maxBuffer: 16 * 1024, encoding: "utf8", windowsHide: true,
  });
  assert.ifError(launched.error);
  assert.equal(launched.status, 0, launched.stderr);
  assert.equal(launched.stderr, "");
  const urls = launched.stdout.match(/http:\/\/127\.0\.0\.1:[1-9]\d*/g);
  assert.equal(urls.length, 2);
  assert.equal(urls[0], urls[1]);
  assert.match(launched.stdout, /Primeira vez rodando/);
  assert.equal(readFileSync(join(cleanHome, ".env"), "utf8"), readFileSync(join(root, ".env.example"), "utf8"));
  assert.equal(readFileSync(join(cleanHome, "config.json"), "utf8"), readFileSync(join(root, "config.default.json"), "utf8"));
});

test("startup preserves malformed config and accepts a UTF-8 BOM after repair", () => {
  const configPath = join(home, "config.json");
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const start = () => spawnSync(process.execPath, [
    "--input-type=module", "--eval",
    "await import('./server.js'); process.stdout.write('dashboard loaded')",
  ], { cwd: root, env, timeout: 3000, maxBuffer: 16 * 1024, encoding: "utf8", windowsHide: true });
  const malformed = '{ "providers": ';
  writeFileSync(configPath, malformed);
  try {
    const result = start();
    assert.ifError(result.error);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "dashboard loaded");
    assert.equal(readFileSync(configPath, "utf8"), malformed);
    const search = run("main.js", ["web", "demo"]);
    assert.ifError(search.error);
    assert.equal(search.status, 1);
    assert.equal(search.stdout, "");
    assert.equal(search.stderr.trim(), "Erro: config.json contem JSON invalido. Corrija o arquivo no diretorio do ScrapeHub.");
    // RFC 8259 §8.1 allows parsers to ignore a leading UTF-8 BOM.
    writeFileSync(configPath, '\uFEFF{"providers":[]}');
    const repaired = run("main.js", ["web", "demo"]);
    assert.ifError(repaired.error);
    assert.match(repaired.stderr, /nenhum provider ativo/);
  } finally {
    writeJson(configPath, { providers: [] });
  }
});
