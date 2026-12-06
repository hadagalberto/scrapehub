// Config do usuario, sempre lido fresco do disco em ~/.scrapehub/config.json.
// No primeiro uso, copia o template bundled no pacote (config.default.json).
import { existsSync, mkdirSync, copyFileSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { USER_CONFIG_PATH, DEFAULT_CONFIG_PATH } from "./gateway/paths.js";

function ensureUserConfig() {
  if (existsSync(USER_CONFIG_PATH)) return;
  mkdirSync(dirname(USER_CONFIG_PATH), { recursive: true });
  copyFileSync(DEFAULT_CONFIG_PATH, USER_CONFIG_PATH);
}

export function loadConfig() {
  ensureUserConfig();
  return JSON.parse(readFileSync(USER_CONFIG_PATH, "utf-8").replace(/^\uFEFF/, ""));
}

export const CONFIG_PATH = USER_CONFIG_PATH;

function initialConfig() {
  try {
    return loadConfig();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // Keep the dashboard loadable so a valid PUT can repair the file without replacing it at startup.
    return JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, "utf8"));
  }
}

export default initialConfig();
