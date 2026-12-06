import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { addKey, getKeyList, parseKeyList, removeKeyAt } from "../gateway/envFile.js";
import { tempDir } from "../test-support/fixtures.js";

test("key list parsing trims values and ignores empty slots", () => {
  // A comma separates entries and surrounding whitespace is incidental.
  assert.deepEqual(parseKeyList(" , dummy-first,  dummy-second , ,"), ["dummy-first", "dummy-second"]);
  assert.deepEqual(parseKeyList(" , "), []);
  assert.deepEqual(parseKeyList(undefined), []);
});

test("adding, deduplicating and deleting keys preserves other dotenv lines", () => {
  const path = join(tempDir(), ".env");
  assert.deepEqual(getKeyList(path, "TEST_KEYS"), []);
  writeFileSync(path, "# Keep this comment\nTEST_KEYS=dummy-first\nDASHBOARD_PORT=4545\n");

  // Each distinct key occupies one slot, in insertion order.
  assert.deepEqual(addKey(path, "TEST_KEYS", "dummy-second"), ["dummy-first", "dummy-second"]);
  assert.deepEqual(addKey(path, "TEST_KEYS", "dummy-first"), ["dummy-first", "dummy-second"]);
  assert.deepEqual(removeKeyAt(path, "TEST_KEYS", 0), ["dummy-second"]);
  assert.equal(readFileSync(path, "utf8"), "# Keep this comment\nTEST_KEYS=dummy-second\nDASHBOARD_PORT=4545\n");
});

test("invalid deletion indexes never delete an existing key", () => {
  const path = join(tempDir(), ".env");
  const original = "TEST_KEYS=dummy-first,dummy-second\n";
  writeFileSync(path, original);
  // Only integers corresponding to an existing list slot can identify a key.
  for (const index of [NaN, 0.5, -1, 2]) {
    assert.deepEqual(removeKeyAt(path, "TEST_KEYS", index), ["dummy-first", "dummy-second"], `index ${index}`);
    assert.equal(readFileSync(path, "utf8"), original);
  }
});
