import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));

// Floors are the first versions outside all affected ranges returned by npm audit.
// The GitHub Advisory Database IDs are recorded in docs/AUDIT-2026-12.md.
for (const [name, floor] of Object.entries({
  "@hono/node-server": "2.1.6",
  "@modelcontextprotocol/sdk": "1.32.0",
  "body-parser": "2.4.0",
  "cross-spawn": "7.1.1",
  "fast-uri": "3.1.9",
  hono: "4.13.16",
  "ip-address": "10.7.4",
  "proxy-addr": "2.0.8",
  qs: "6.16.1",
  zod: "4.6.6",
})) {
  test(`the lockfile uses the audited ${name} security floor`, () => {
    const paths = Object.keys(lock.packages).filter((path) =>
      path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`));
    assert.ok(paths.length > 0, `${name} is missing from the lockfile`);
    for (const path of paths) {
      const expected = lock.packages[path].version;
      const actual = JSON.parse(readFileSync(new URL(`../${path}/package.json`, import.meta.url), "utf8")).version;
      assert.equal(actual, expected);
      assert.match(actual, /^\d+\.\d+\.\d+$/);
      // Semantic Versioning §11 compares major, minor and patch numerically in that order.
      // https://semver.org/#spec-item-11
      const version = actual.split(".").map(Number);
      const minimum = floor.split(".").map(Number);
      const difference = version.map((part, i) => part - minimum[i]).find((delta) => delta !== 0) ?? 0;
      assert.ok(difference >= 0, `${path} requires ${floor}, got ${actual}`);
    }
  });
}
