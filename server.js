// Dashboard web: monitoramento de quota/uso e edicao de config em tempo real.
import dotenv from "dotenv";
import express from "express";
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { dashboardPort } from "./gateway/dashboardPort.js";
import { ConfigError, loadConfig, CONFIG_PATH } from "./config.js";
import { GatewayStore, periodKey } from "./gateway/store.js";
import { Router } from "./gateway/router.js";
import { ADAPTERS } from "./gateway/adapters/index.js";
import { KEY_MAP, ALL_ENV_VARS } from "./gateway/keyMap.js";
import { getKeyList, addKey, parseKeyList, removeKeyAt } from "./gateway/envFile.js";
import { USER_ENV_PATH, USER_STORE_PATH } from "./gateway/paths.js";
import { writeAtomically } from "./gateway/atomicFile.js";
import { ProviderError, safeProviderMessage } from "./gateway/adapters/base.js";

dotenv.config({ path: USER_ENV_PATH });

let router;

const __dirname = dirname(fileURLToPath(import.meta.url));
export const app = express();
app.use((req, res, next) => {
  const host = req.get("host");
  const origin = req.get("origin");
  const site = req.get("sec-fetch-site");
  const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
  if (!localHost.test(host ?? "") ||
      (origin !== undefined && origin !== `http://${host.toLowerCase()}`) ||
      (site !== undefined && site !== "same-origin" && site !== "none")) {
    return res.status(403).json({ error: "dashboard aceita apenas requests locais da mesma origem" });
  }
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; script-src 'self'");
  if (req.path.startsWith("/api/")) res.set("Cache-Control", "no-store");
  next();
});
app.use(express.json());
app.use(express.static(join(__dirname, "public")));

function getStore() {
  return new GatewayStore(USER_STORE_PATH);
}

app.get("/api/status", (_req, res) => {
  const cfg = loadConfig();
  const store = getStore();
  const raw = store.raw();

  const providers = cfg.providers.map((p) => {
    const period = "dailyQuota" in p ? "daily" : "monthly";
    const quota = p.dailyQuota ?? p.monthlyQuota ?? null;
    // uso e' contado por api (conta), nao por entrada — serpapi_maps e
    // serpapi_serp gastam da mesma quota de 100/mes da conta SerpApi
    const usageKey = `${p.api}:${periodKey(period)}`;
    const used = raw.usage[usageKey] || 0;
    return {
      ...p,
      enabled: p.enabled !== false,
      period,
      quota,
      used,
      remaining: quota != null ? Math.max(quota - used, 0) : null,
      percent: quota ? Math.min(Math.round((used / quota) * 100), 100) : 0,
    };
  });

  res.json({
    providers,
    cache: { ttlSeconds: cfg.cache?.ttlSeconds ?? 0, entries: Object.keys(raw.cache).length },
  });
});

app.get("/api/config", (_req, res) => {
  res.json(loadConfig());
});

function maskKey(value) {
  if (value.length <= 2) return "••••";
  if (value.length <= 8) return "••••" + value.slice(-2);
  return `${value.slice(0, 4)}••••${value.slice(-4)}`;
}

app.get("/api/keys", (_req, res) => {
  const status = Object.entries(KEY_MAP).map(([api, fields]) => {
    const details = fields.map((f) => {
      const keys = getKeyList(USER_ENV_PATH, f.envVar);
      return {
        ...f,
        configured: parseKeyList(process.env[f.envVar]).length > 0 || keys.length > 0,
        keys: keys.map((k, i) => ({ index: i, masked: maskKey(k) })),
      };
    });
    return { api, fields: details, configured: details.every((field) => field.configured) };
  });
  res.json(status);
});

app.post("/api/keys", (req, res) => {
  const { envVar, value } = req.body || {};
  if (!envVar || !ALL_ENV_VARS.has(envVar)) {
    return res.status(400).json({ error: `envVar invalido: ${envVar}` });
  }
  if (typeof value !== "string" || !value.trim() || /[,\x00-\x1f\x7f]/.test(value)) {
    return res.status(400).json({ error: "value precisa ser uma chave sem virgulas ou caracteres de controle" });
  }
  const list = addKey(USER_ENV_PATH, envVar, value.trim());
  process.env[envVar] = list.join(",");
  res.json({ ok: true, count: list.length });
});

app.delete("/api/keys/:envVar/:index", (req, res) => {
  const { envVar } = req.params;
  if (!ALL_ENV_VARS.has(envVar)) {
    return res.status(400).json({ error: `envVar invalido: ${envVar}` });
  }
  const index = /^\d+$/.test(req.params.index) ? Number(req.params.index) : NaN;
  const current = getKeyList(USER_ENV_PATH, envVar);
  if (!Number.isSafeInteger(index) || index >= current.length) {
    return res.json({ ok: true, count: current.length });
  }
  const list = removeKeyAt(USER_ENV_PATH, envVar, index);
  process.env[envVar] = list.join(",");
  res.json({ ok: true, count: list.length });
});

app.put("/api/config", (req, res) => {
  const cfg = req.body;
  const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const optionalInt = (value, min) => value == null || (Number.isSafeInteger(value) && value >= min);
  const name = (value) => typeof value === "string" && value.trim().length > 0;
  if (!record(cfg) || !Array.isArray(cfg.providers) || (cfg.cache != null &&
      (!record(cfg.cache) || !optionalInt(cfg.cache.ttlSeconds, 0))) ||
      !cfg.providers.every((p) => record(p) && name(p.name) && name(p.engine) && name(p.api) &&
        optionalInt(p.priority, 0) && optionalInt(p.dailyQuota, 0) && optionalInt(p.monthlyQuota, 0) &&
        (p.enabled === undefined || typeof p.enabled === "boolean")) ||
      new Set(cfg.providers.map((p) => p.name)).size !== cfg.providers.length) {
    return res.status(400).json({ error: "payload invalido: precisa de { providers: [...] , cache: {...} }" });
  }
  writeAtomically(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  res.json({ ok: true });
});

app.post("/api/providers/:name/toggle", (req, res) => {
  if (req.body?.enabled !== undefined && typeof req.body.enabled !== "boolean") {
    return res.status(400).json({ error: "enabled precisa ser booleano" });
  }
  const cfg = loadConfig();
  const provider = cfg.providers.find((p) => p.name === req.params.name);
  if (!provider) return res.status(404).json({ error: "provider nao encontrado" });
  provider.enabled = req.body?.enabled ?? (provider.enabled === false);
  writeAtomically(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  res.json({ ok: true, enabled: provider.enabled });
});

app.post("/api/providers/:name/reset-usage", (req, res) => {
  const cfg = loadConfig();
  const provider = cfg.providers.find((p) => p.name === req.params.name);
  if (!provider) return res.status(404).json({ error: "provider nao encontrado" });
  getStore().resetUsage(provider.api);
  res.json({ ok: true });
});

// Reordena a cadeia de fallback de um engine: recebe a lista de nomes na
// ordem desejada e reescreve priority = posicao. Entradas de outros
// engines nao sao tocadas.
app.put("/api/engines/:engine/order", (req, res) => {
  const { order } = req.body || {};
  if (!Array.isArray(order) || !order.every((name) => typeof name === "string") ||
      new Set(order).size !== order.length) {
    return res.status(400).json({ error: "body precisa de { order: [nomes...] } sem duplicatas" });
  }
  const cfg = loadConfig();
  const byName = new Map(cfg.providers.map((p) => [p.name, p]));
  order.forEach((name, i) => {
    const p = byName.get(name);
    if (p && p.engine === req.params.engine) p.priority = i + 1;
  });
  writeAtomically(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  res.json({ ok: true });
});

app.post("/api/usage/reset-all", (_req, res) => {
  getStore().resetAllUsage();
  res.json({ ok: true });
});

app.post("/api/cache/clear", (_req, res) => {
  const store = getStore();
  store.clearCache();
  res.json({ ok: true });
});

app.get("/api/logs", (req, res) => {
  const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
  if (!Number.isSafeInteger(limit) || limit < 0 || Array.isArray(req.query.limit)) {
    return res.status(400).json({ error: "limit precisa ser um inteiro nao negativo" });
  }
  res.json(getStore().getLogs(limit).map((log) => ({
    ...log,
    ...(typeof log.query === "string" ? { query: safeProviderMessage(log.query) } : {}),
    ...(typeof log.error === "string" ? { error: safeProviderMessage(log.error) } : {}),
  })));
});

app.get("/api/stats", (_req, res) => {
  const store = getStore();
  const logs = store.getLogs(GatewayStore.MAX_LOGS);
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  const last24h = logs.filter((l) => l.at >= dayAgo);

  const byEngine = Object.create(null);
  for (const l of last24h) {
    byEngine[l.engine] = byEngine[l.engine] || { total: 0, ok: 0, cached: 0 };
    byEngine[l.engine].total++;
    if (l.ok) byEngine[l.engine].ok++;
    if (l.cached) byEngine[l.engine].cached++;
  }

  const total = last24h.length;
  const cached = last24h.filter((l) => l.cached).length;
  const failed = last24h.filter((l) => !l.ok).length;

  res.json({
    total24h: total,
    cacheHitRate: total ? Math.round((cached / total) * 100) : 0,
    failed24h: failed,
    byEngine,
    availableEngines: [...new Set(loadConfig().providers.map((p) => p.engine))],
    availableApis: Object.keys(ADAPTERS),
  });
});

app.post("/api/search", async (req, res, next) => {
  const { engine, useCache = true, ...params } = req.body || {};
  if (typeof engine !== "string" || !engine.trim()) {
    return res.status(400).json({ error: "informe 'engine' no body" });
  }
  const controller = new AbortController();
  const cancel = () => { if (!res.writableEnded) controller.abort(); };
  res.once("close", cancel);
  try {
    router ??= new Router();
    const result = await router.search(engine, { useCache, ...params }, controller.signal);
    res.json(result);
  } catch (e) {
    if (!controller.signal.aborted) {
      if (!(e instanceof ProviderError)) return next(e);
      res.status(e.status === 400 ? 400 : 502).json({ error: e.message });
    }
  } finally {
    res.off("close", cancel);
  }
});

app.use((error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof ConfigError) return res.status(500).json({ error: error.message });
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ error: "corpo da requisicao precisa conter JSON valido" });
  }
  if (error.type === "entity.too.large") {
    return res.status(413).json({ error: "corpo da requisicao excede o limite de 100 KiB" });
  }
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599
    ? error.status : 500;
  res.status(status).json({ error: status < 500 ? "request invalido" : "erro interno do dashboard" });
});

export function listenDashboard(onListening) {
  const port = dashboardPort();
  router ??= new Router();
  const server = app.listen(port, "127.0.0.1", (error) => {
    if (error) return;
    const url = `http://127.0.0.1:${server.address().port}`;
    console.log(`Dashboard rodando em ${url}`);
    onListening?.(url);
  });
  server.on("error", (error) => {
    const message = error.code === "EADDRINUSE"
      ? `porta ${port} em uso. Defina outra porta com DASHBOARD_PORT.`
      : `nao foi possivel escutar na porta ${port} (${error.code ?? "listen"}).`;
    console.error(`Erro ao iniciar dashboard: ${message}`);
    process.exitCode = 1;
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    listenDashboard();
  } catch (error) {
    console.error(`Erro ao iniciar dashboard: ${error.message}`);
    process.exitCode = 1;
  }
}
