import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

function* javascriptFiles(path) {
  if (statSync(path).isDirectory()) {
    for (const entry of readdirSync(path).sort()) yield* javascriptFiles(join(path, entry));
  } else if (extname(path) === ".js") {
    yield path;
  }
}

let checked = 0;
for (const path of manifest.files) {
  for (const file of javascriptFiles(join(root, path))) {
    const result = spawnSync(process.execPath, ["--check", file], {
      timeout: 5000,
      maxBuffer: 16 * 1024,
      windowsHide: true,
      encoding: "utf8",
    });
    if (result.error || result.status !== 0) {
      if (result.stderr) process.stderr.write(result.stderr);
      if (result.error) console.error(`Syntax check failed for ${file} (${result.error.message})`);
      process.exit(1);
    }
    checked++;
  }
}
console.log(`Syntax checked ${checked} JavaScript files.`);
