import { ProviderError } from "./adapters/base.js";

function invalid(field) {
  throw new ProviderError(`params.${field} invalido`, { status: 400 });
}

export function validateSearch(engine, params, useCache) {
  if (typeof engine !== "string" || !engine.trim() || engine.length > 8192) invalid("engine");
  if (typeof useCache !== "boolean") invalid("useCache");
  for (const field of ["q", "url", "location", "handle", "mode", "v", "channelId", "asin", "domain", "gl", "hl", "tab", "sortBy", "collection"]) {
    const value = params[field];
    if (value != null && (typeof value !== "string" || value.length > 8192)) invalid(field);
  }
  const requireText = (field) => {
    if (!params[field]?.trim()) invalid(field);
  };
  switch (engine) {
    case "maps":
    case "serp":
    case "web":
      requireText("q");
      break;
    case "fetch":
    case "shopify": {
      requireText("url");
      let url;
      try { url = new URL(params.url); } catch { invalid("url"); }
      if (!/^https?:\/\//i.test(params.url.trim()) || url.username || url.password) invalid("url");
      break;
    }
    case "instagram":
      requireText("handle");
      break;
    case "youtube": {
      const mode = params.mode || (params.v ? "video" : params.channelId ? "channel" : "search");
      const field = new Map([["video", "v"], ["channel", "channelId"], ["search", "q"]]).get(mode);
      if (!field) invalid("mode");
      requireText(field);
      break;
    }
    case "amazon":
      requireText(params.asin ? "asin" : "q");
      if (params.domain && !/^(?:(?:www\.)?amazon\.)?[a-z]{2,}(?:\.[a-z]{2,})?$/i.test(params.domain)) {
        invalid("domain");
      }
      break;
  }
  for (const [field, value] of Object.entries(params)) {
    const allowed = (item) => item == null || typeof item === "boolean" ||
      (typeof item === "number" && Number.isFinite(item)) ||
      (typeof item === "string" && item.length <= 8192);
    if (Array.isArray(value) ? value.length > 100 || !value.every(allowed) : !allowed(value)) invalid(field);
  }
}
