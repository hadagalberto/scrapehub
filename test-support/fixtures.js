import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after } from "node:test";
import { ALL_ENV_VARS } from "../gateway/keyMap.js";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

export function tempDir() {
  const dir = mkdtempSync(join(repoRoot, ".scrapehub-test-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function useTestHome() {
  const dir = tempDir();
  process.env.SCRAPEHUB_HOME = dir;
  for (const key of ALL_ENV_VARS) delete process.env[key];
  globalThis.fetch = async () => { throw new Error("Unexpected provider request without a fixture"); };
  return dir;
}

export function writeJson(path, data) {
  writeFileSync(path, JSON.stringify(data));
}

export function fakeFetch(t, respond) {
  const requests = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const request = {
      url: new URL(url),
      headers: new Headers(options?.headers),
      signal: options?.signal,
      redirect: options?.redirect,
    };
    requests.push(request);
    return respond(request);
  };
  t.after(() => { globalThis.fetch = original; });
  return requests;
}

export function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
