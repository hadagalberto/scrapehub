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

export class ConfigError extends Error {}

export function loadConfig() {
  let source;
  try {
    ensureUserConfig();
    source = readFileSync(USER_CONFIG_PATH, "utf8").replace(/^\uFEFF/, "");
  } catch (error) {
    throw new ConfigError(`nao foi possivel ler ou criar config.json (${error.code}). Verifique SCRAPEHUB_HOME e suas permissoes.`);
  }
  let config;
  try {
    config = JSON.parse(source);
  } catch {
    throw new ConfigError("config.json contem JSON invalido. Corrija o arquivo no diretorio do ScrapeHub.");
  }
  if (!Array.isArray(config?.providers) ||
      config.providers.some((provider) => !provider || typeof provider !== "object" || Array.isArray(provider))) {
    throw new ConfigError("config.json precisa de uma lista 'providers' com objetos. Corrija o arquivo no diretorio do ScrapeHub.");
  }
  return config;
}

export const CONFIG_PATH = USER_CONFIG_PATH;

function initialConfig() {
  try {
    return loadConfig();
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    // Keep the dashboard loadable so a valid PUT can repair the file without replacing it at startup.
    return JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, "utf8"));
  }
}

export default initialConfig();
