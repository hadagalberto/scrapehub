import { randomUUID } from "node:crypto";
import { renameSync, rmSync, statSync, writeFileSync } from "node:fs";

export function writeAtomically(path, data, mode = statSync(path, { throwIfNoEntry: false })?.mode ?? 0o600) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, data, { flag: "wx", mode: mode & 0o777 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}
