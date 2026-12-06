import { BaseAdapter, ProviderError } from "./base.js";
import { parseKeyList } from "../envFile.js";

const BASE_URL = "https://www.googleapis.com/customsearch/v1";

export class GoogleCseAdapter extends BaseAdapter {
  apiKeyEnv = "GOOGLE_CSE_API_KEY";

  async search(engine, params, key, signal) {
    if (engine !== "web" && engine !== "serp") throw new ProviderError("google_cse so suporta engine 'web' ou 'serp'");
    key ??= this._requireKey();
    const [cx] = parseKeyList(process.env.GOOGLE_CSE_CX);
    if (!cx) throw new ProviderError("GOOGLE_CSE_CX nao configurada no .env");

    // Custom Search JSON API nao tem parametro de localizacao livre (so 'gl'
    // por codigo de pais) — location vira parte do termo de busca mesmo,
    // senao a API so ignora silenciosamente
    const { location, ...rest } = params;
    const q = location ? `${params.q} ${location}` : params.q;

    const data = await this._get(BASE_URL, { signal, query: { ...rest, q, key, cx } });
    return this._normalize(data);
  }

  _normalize(data) {
    return (data.items || []).map((item) => ({
      title: item.title,
      url: item.link,
      snippet: item.snippet,
      extra: item,
    }));
  }
}
