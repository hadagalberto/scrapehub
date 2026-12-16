// Roteador: escolhe o provider certo pra um engine, respeita quota,
// cai pro proximo em erro, usa cache quando disponivel.
import { loadConfig } from "../config.js";
import { ADAPTERS } from "./adapters/index.js";
import dotenv from "dotenv";
import { ProviderError, redactCredentials, safeProviderMessage } from "./adapters/base.js";
import { GatewayStore } from "./store.js";
import { USER_ENV_PATH, USER_STORE_PATH } from "./paths.js";
import { validateSearch } from "./searchInput.js";

dotenv.config({ path: USER_ENV_PATH });

function parseProvider(p) {
  const period = "dailyQuota" in p ? "daily" : "monthly";
  const quota = p.dailyQuota ?? p.monthlyQuota ?? Number.MAX_SAFE_INTEGER;
  return {
    name: p.name, engine: p.engine, api: p.api,
    priority: p.priority ?? 100, quota, period,
    enabled: p.enabled !== false,
  };
}

export class Router {
  constructor() {
    this._adapterInstances = Object.create(null);
    this.store = new GatewayStore(USER_STORE_PATH);
  }

  _loadFresh() {
    const cfg = loadConfig();
    return {
      providers: cfg.providers.map(parseProvider),
      cacheTtl: cfg.cache?.ttlSeconds ?? 0,
    };
  }

  _adapterFor(apiName) {
    if (!this._adapterInstances[apiName]) {
      const Cls = Object.hasOwn(ADAPTERS, apiName) ? ADAPTERS[apiName] : undefined;
      if (!Cls) throw new ProviderError(`nenhum adapter registrado para api '${apiName}'`);
      this._adapterInstances[apiName] = new Cls();
    }
    return this._adapterInstances[apiName];
  }

  // Se a chave atual deu 429/sem credito, tenta as outras chaves do mesmo
  // provider antes de cair pro proximo. Cada busca usa sua propria ordem de chaves.
  async _searchWithKeyRotation(provider, engine, params, signal) {
    const adapter = this._adapterFor(provider.api);
    const keys = adapter.keysForSearch();
    const keyErrors = [];

    for (const [i, key] of keys.entries()) {
      try {
        return await adapter.search(engine, params, key, signal);
      } catch (e) {
        if (signal?.aborted) throw new ProviderError("busca cancelada");
        const message = redactCredentials(e instanceof ProviderError ? e.message : "resposta invalida do provider", keys);
        if (!(e instanceof ProviderError) || !e.retryNextKey || i === keys.length - 1) {
          if (keyErrors.length) keyErrors.push(`chave ${i + 1}: ${message}`);
          throw new ProviderError(keyErrors.length ? keyErrors.join("; ") : message);
        }
        keyErrors.push(`chave ${i + 1}: ${message}`);
      }
    }
  }

  async search(engine, options = {}, signal) {
    if (signal?.aborted) throw new ProviderError("busca cancelada");
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new ProviderError("params invalido", { status: 400 });
    }
    const { useCache = true, ...params } = options;
    validateSearch(engine, params, useCache);
    const { providers, cacheTtl } = this._loadFresh();
    const candidates = providers
      .filter((p) => p.engine === engine && p.enabled)
      .sort((a, b) => a.priority - b.priority);

    if (candidates.length === 0) throw new ProviderError(`nenhum provider ativo para engine '${engine}'`);

    const errors = [];
    const query = params.q == null ? null : safeProviderMessage(params.q);
    for (const provider of candidates) {
      const cacheKey = useCache && cacheTtl ? GatewayStore.cacheKey(engine, provider.name, params) : null;

      if (cacheKey !== null) {
        const cached = this.store.getCached(cacheKey, cacheTtl);
        if (cached !== null) {
          this.store.logRequest({ engine, provider: provider.name, cached: true, ok: true, query });
          return { provider: provider.name, cached: true, results: cached };
        }
      }

      const { used, reservation } = this.store.reserveUsage(provider.api, provider.period, provider.quota);
      if (!reservation) {
        errors.push(`${provider.name}: quota esgotada (${used}/${provider.quota})`);
        continue;
      }

      let completed = false;
      try {
        let results;
        try {
          results = await this._searchWithKeyRotation(provider, engine, params, signal);
        } catch (e) {
          if (signal?.aborted) throw new ProviderError("busca cancelada");
          errors.push(`${provider.name}: ${e.message}`);
          continue;
        }
        this.store.recordSuccess(
          { engine, provider: provider.name, cached: false, ok: true, query, count: results.length },
          reservation,
          cacheKey === null ? null : { key: cacheKey, ttl: cacheTtl, results },
        );
        completed = true;

        return { provider: provider.name, cached: false, results };
      } finally {
        if (!completed) this.store.releaseUsage(reservation);
      }
    }

    const errorMessage = safeProviderMessage(`todos os providers falharam para engine '${engine}': ` + errors.join(" | "));
    this.store.logRequest({ engine, provider: null, cached: false, ok: false, query, error: errorMessage });
    throw new ProviderError(errorMessage);
  }
}
