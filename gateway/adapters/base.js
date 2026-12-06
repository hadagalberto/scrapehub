// Contrato comum: todo adapter recebe (engine, params) e devolve lista
// normalizada de resultados no schema {title, url, snippet, extra}.
import { parseKeyList } from "../envFile.js";
import { ALL_ENV_VARS } from "../keyMap.js";

export class ProviderError extends Error {
  constructor(message, { retryNextKey = false, status = null } = {}) {
    super(message);
    this.retryNextKey = retryNextKey;
    this.status = status;
  }
}

// indice de rotacao por env var — em memoria, reseta a cada restart do
// processo, o que e' aceitavel: so faz round-robin entre chaves da mesma
// env var pra somar quota de varias contas do mesmo provider.
const rotationIndex = new Map();

// sinais de "essa chave esgotou, tenta a proxima" — cada provider escreve
// diferente, entao casa por palavra no corpo da resposta
const KEY_EXHAUSTED_PATTERN = /credit|quota|limit|exhaust|exceed|insufficient|balance|plan/i;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BYTES = 4096;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const CREDENTIAL_HEADERS = ["x-api-key", "ocp-apim-subscription-key", "x-subscription-token"];

export function redactCredentials(message, credentials = []) {
  const variants = new Set();
  for (const value of credentials) {
    if (!value) continue;
    variants.add(value);
    variants.add(JSON.stringify(value).slice(1, -1));
    variants.add(new URLSearchParams({ value }).toString().slice(6));
    try { variants.add(encodeURIComponent(value)); } catch {}
  }
  if (variants.size === 0) return message;
  const escaped = [...variants].sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return message.replace(new RegExp(escaped.join("|"), "g"), "[redacted]");
}

function configuredCredentials() {
  return [...ALL_ENV_VARS].flatMap((envVar) => parseKeyList(process.env[envVar]));
}

export function safeProviderMessage(message) {
  return redactCredentials(message, configuredCredentials());
}

async function readText(response, maxBytes, truncate = false) {
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remaining = maxBytes;
  let text = "";
  let complete = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        complete = true;
        return { text: text + decoder.decode(), truncated: false };
      }
      if (value.byteLength > remaining && !truncate) {
        throw new ProviderError("resposta do provider excede o tamanho maximo");
      }
      text += decoder.decode(value.subarray(0, remaining), { stream: true });
      remaining -= Math.min(value.byteLength, remaining);
      if (truncate && remaining === 0) return { text, truncated: true };
    }
  } finally {
    if (!complete) reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class BaseAdapter {
  apiKeyEnv = "";

  keyCount() {
    return parseKeyList(process.env[this.apiKeyEnv]).length;
  }

  _requireKey() {
    return this.keysForSearch()[0];
  }

  keysForSearch() {
    const keys = parseKeyList(process.env[this.apiKeyEnv]);
    if (keys.length === 0) throw new ProviderError(`${this.apiKeyEnv} nao configurada no .env`);
    const next = ((rotationIndex.get(this.apiKeyEnv) ?? -1) + 1) % keys.length;
    rotationIndex.set(this.apiKeyEnv, next);
    return [...keys.slice(next), ...keys.slice(0, next)];
  }

  async search(_engine, _params) {
    throw new Error("nao implementado");
  }

  _classifyHttpError(status, text, credentials, truncated) {
    const exhausted = status === 429 || ((status === 402 || status === 403 || status === 401) && KEY_EXHAUSTED_PATTERN.test(text));
    // A bounded prefix can end halfway through a credential. Only expose complete error bodies.
    const detail = truncated ? "resposta de erro extensa" :
      redactCredentials(text, credentials).slice(0, 200);
    return new ProviderError(`http ${status}: ${detail}`, { retryNextKey: exhausted, status });
  }

  async _fetchRaw(url, { headers = {}, query = {}, timeoutMs = 25000, signal } = {}, readBody = (resp) => resp) {
    const fullUrl = new URL(url);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) fullUrl.searchParams.set(k, v);
    }

    const requestHeaders = new Headers(headers);
    const credentials = [
      ...configuredCredentials(),
      fullUrl.searchParams.get("key"),
      fullUrl.searchParams.get("api_key"),
      fullUrl.searchParams.get("cx"),
      ...CREDENTIAL_HEADERS.map((name) => requestHeaders.get(name)),
    ];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const abort = () => controller.abort(signal.reason);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    let resp;
    try {
      let current = fullUrl;
      for (let redirects = 0; ; redirects++) {
        resp = undefined;
        resp = await fetch(current, { headers: requestHeaders, signal: controller.signal, redirect: "manual" });
        if (!REDIRECTS.has(resp.status)) break;
        const location = resp.headers.get("location");
        let destination;
        if (location) {
          try { destination = new URL(location, current); } catch {}
        }
        resp.body?.cancel().catch(() => {});
        if (!destination || destination.origin !== fullUrl.origin ||
            destination.username || destination.password || redirects >= 10) {
          throw new ProviderError("redirecionamento invalido do provider");
        }
        current = destination;
      }
      if (!resp.ok) {
        const { text, truncated } = await readText(resp, MAX_ERROR_BYTES, true);
        throw this._classifyHttpError(resp.status, text, credentials, truncated);
      }
      return await readBody(resp);
    } catch (e) {
      if (signal?.aborted) throw new ProviderError("busca cancelada");
      if (controller.signal.aborted) throw new ProviderError("erro de rede: tempo limite excedido");
      if (e instanceof ProviderError) throw e;
      throw new ProviderError(resp ? "resposta invalida do provider" : "erro de rede: falha ao conectar ao provider");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  async _get(url, opts) {
    return this._fetchRaw(url, opts, async (resp) => {
      const { text } = await readText(resp, MAX_RESPONSE_BYTES);
      const data = JSON.parse(text);
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new ProviderError("resposta JSON invalida do provider");
      return data;
    });
  }

  async _getText(url, opts) {
    return this._fetchRaw(url, opts, async (resp) => (await readText(resp, MAX_RESPONSE_BYTES)).text);
  }
}
