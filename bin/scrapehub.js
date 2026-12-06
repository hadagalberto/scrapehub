#!/usr/bin/env node
// CLI de boot. `npm install -g scrapehub` registra o comando `scrapehub`,
// que na primeira vez cria ~/.scrapehub (config + .env) e sobe o dashboard,
// abrindo no navegador — igual ao fluxo `npm install -g omniroute && omniroute`.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import {
  USER_DIR,
  USER_ENV_PATH,
  USER_CONFIG_PATH,
  USER_DATA_DIR,
  DEFAULT_CONFIG_PATH,
  ENV_EXAMPLE_PATH,
} from "../gateway/paths.js";

function bootstrapUserDir() {
  mkdirSync(USER_DATA_DIR, { recursive: true });

  if (!existsSync(USER_CONFIG_PATH)) {
    copyFileSync(DEFAULT_CONFIG_PATH, USER_CONFIG_PATH);
  }
  if (!existsSync(USER_ENV_PATH)) {
    try {
      writeFileSync(USER_ENV_PATH, readFileSync(ENV_EXAMPLE_PATH), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code === "EEXIST") return;
      throw error;
    }
    console.log(`Primeira vez rodando — configuracao criada em ${USER_DIR}`);
    console.log("Cole suas chaves de API pela tela de Configuracoes do dashboard.");
  }
}

function openBrowser(url) {
  const windows = process.platform === "win32";
  const cmd = windows ? "cmd.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = windows ? ["/d", "/c", "start", "", url] : [url];
  const child = spawn(cmd, args, {
    stdio: "ignore", detached: true, windowsHide: true, timeout: 5000,
  });
  child.on("error", () => console.error(`Abra o dashboard em ${url}`));
  child.unref();
}

async function main() {
  if (process.argv[2] === "mcp") return import("./mcp.js");
  bootstrapUserDir();
  const { listenDashboard } = await import("../server.js");
  listenDashboard(openBrowser);
}

main().catch((error) => {
  console.error(`Erro ao iniciar dashboard: ${error.message}`);
  process.exitCode = 1;
});
