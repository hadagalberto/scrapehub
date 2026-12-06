#!/usr/bin/env node
// Entry point MCP standalone. Agentes de IA configuram isso como comando
// stdio (claude mcp add, claude_desktop_config.json, etc).
import { existsSync, mkdirSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import {
  USER_DATA_DIR,
  USER_CONFIG_PATH,
  USER_ENV_PATH,
  DEFAULT_CONFIG_PATH,
  ENV_EXAMPLE_PATH,
} from "../gateway/paths.js";

function bootstrapUserDir() {
  mkdirSync(USER_DATA_DIR, { recursive: true });
  if (!existsSync(USER_CONFIG_PATH)) copyFileSync(DEFAULT_CONFIG_PATH, USER_CONFIG_PATH);
  if (!existsSync(USER_ENV_PATH)) {
    try {
      writeFileSync(USER_ENV_PATH, readFileSync(ENV_EXAMPLE_PATH), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

try {
  bootstrapUserDir();
  const { startStdioServer } = await import("../gateway/mcpServer.js");
  await startStdioServer();
} catch (error) {
  console.error(`Erro ao iniciar MCP: ${error.message}`);
  process.exitCode = 1;
}
