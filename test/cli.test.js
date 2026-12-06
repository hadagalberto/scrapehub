import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { useTestHome, writeJson } from "../test-support/fixtures.js";

const home = useTestHome();
const root = fileURLToPath(new URL("../", import.meta.url));
writeJson(join(home, "config.json"), { providers: [] });

function run(entry, args, input) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  return spawnSync(process.execPath, [join(root, entry), ...args], {
    cwd: root, env, input, timeout: 3000, maxBuffer: 16 * 1024, encoding: "utf8", windowsHide: true,
  });
}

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
    // RFC 8259 §8.1 allows parsers to ignore a leading UTF-8 BOM.
    writeFileSync(configPath, '\uFEFF{"providers":[]}');
    const repaired = run("main.js", ["web", "demo"]);
    assert.ifError(repaired.error);
    assert.match(repaired.stderr, /nenhum provider ativo/);
  } finally {
    writeJson(configPath, { providers: [] });
  }
});
