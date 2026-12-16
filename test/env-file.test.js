import assert from "node:assert/strict";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import dotenv from "dotenv";
import { addKey, getKeyList, parseKeyList, removeKeyAt, upsertEnvVar } from "../gateway/envFile.js";
import { tempDir } from "../test-support/fixtures.js";

test("key list parsing trims values and ignores empty slots", () => {
  // A comma separates entries and surrounding whitespace is incidental.
  assert.deepEqual(parseKeyList(" , dummy-first,  dummy-second , ,"), ["dummy-first", "dummy-second"]);
  assert.deepEqual(parseKeyList(" , "), []);
  assert.deepEqual(parseKeyList(undefined), []);
});

test("editing quoted CRLF dotenv entries round-trips special characters without disturbing other entries", () => {
  const path = join(tempDir(), ".env");
  const untouched = 'OTHER="line one\r\nTEST_KEYS=part of OTHER\r\nline three"\r\n';
  writeFileSync(path, untouched + 'export TEST_KEYS  = "dummy-first,dummy-second" # fixture\r\n');
  // dotenv defines quotes, export and comments. Use its parser as the on-restart oracle.
  assert.deepEqual(getKeyList(path, "TEST_KEYS"), ["dummy-first", "dummy-second"]);
  assert.deepEqual(addKey(path, "TEST_KEYS", "dummy#third"), ["dummy-first", "dummy-second", "dummy#third"]);
  assert.deepEqual(removeKeyAt(path, "TEST_KEYS", 0), ["dummy-second", "dummy#third"]);
  const file = readFileSync(path, "utf8");
  assert.ok(file.startsWith(untouched));
  assert.equal(dotenv.parse(file).TEST_KEYS, "dummy-second,dummy#third");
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

test("credential replacement also protects legacy POSIX file permissions", () => {
  const path = join(tempDir(), ".env");
  writeFileSync(path, "TEST_KEYS=fixture\n");
  if (process.platform !== "win32") chmodSync(path, 0o644);
  assert.deepEqual(addKey(path, "TEST_KEYS", "dummy-second"), ["fixture", "dummy-second"]);
  // POSIX mode 0600 grants read/write solely to the owning user. Windows uses inherited ACLs.
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(dotenv.parse(readFileSync(path)).TEST_KEYS, "fixture,dummy-second");
});

test("dotenv helpers reject invalid assignments without replacing existing contents", () => {
  const path = join(tempDir(), ".env");
  const original = "TEST_KEYS=fixture\n";
  writeFileSync(path, original);
  // The credential list separates entries on commas. Line breaks could introduce another assignment.
  assert.throws(() => addKey(path, "TEST_KEYS", "first,second"), { status: 400 });
  assert.throws(() => upsertEnvVar(path, "TEST_KEYS", "first\nOTHER=second"), { status: 400 });
  assert.throws(() => upsertEnvVar(path, "TEST_KEYS\nOTHER", "second"), { status: 400 });
  assert.equal(readFileSync(path, "utf8"), original);
});
