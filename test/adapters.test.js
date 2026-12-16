import assert from "node:assert/strict";
import { test } from "node:test";
import { BaseAdapter, ProviderError } from "../gateway/adapters/base.js";
import { ADAPTERS } from "../gateway/adapters/index.js";
import { fakeFetch, jsonResponse, useTestHome } from "../test-support/fixtures.js";

useTestHome();

const site = "https://example.test/";

function adapterFor(api) {
  const adapter = new ADAPTERS[api]();
  process.env[adapter.apiKeyEnv] = `dummy-${api}`;
  return adapter;
}

for (const { api, host, header, fixture, item } of [
  {
    api: "bing", host: "api.bing.microsoft.com", header: "Ocp-Apim-Subscription-Key",
    item: { name: "Demo page", url: site, snippet: "Demo summary" },
    fixture: (row) => ({ webPages: { value: [row] } }),
  },
  {
    api: "brave", host: "api.search.brave.com", header: "X-Subscription-Token",
    item: { title: "Demo page", url: site, description: "Demo summary" },
    fixture: (row) => ({ web: { results: [row] } }),
  },
  {
    api: "google_cse", host: "www.googleapis.com",
    item: { title: "Demo page", link: site, snippet: "Demo summary" },
    fixture: (row) => ({ items: [row] }),
  },
]) {
  test(`${api} folds a free-form location into the query and normalizes a web result`, async (t) => {
    const adapter = adapterFor(api);
    process.env.GOOGLE_CSE_CX = "dummy-engine-id";
    const requests = fakeFetch(t, () => jsonResponse(fixture(item)));

    // All three synthetic rows describe the same page. The shared result keeps the full source row.
    assert.deepEqual(await adapter.search("web", { q: "paper & ink", location: "Demo City" }), [
      { title: "Demo page", url: site, snippet: "Demo summary", extra: item },
    ]);
    assert.equal(requests.length, 1);
    const [{ url, headers }] = requests;
    assert.equal(url.hostname, host);
    assert.equal(url.searchParams.get("q"), "paper & ink Demo City");
    assert.equal(url.searchParams.has("location"), false);
    if (header) {
      assert.equal(headers.get(header), `dummy-${api}`);
    } else {
      assert.equal(url.searchParams.get("key"), "dummy-google_cse");
      assert.equal(url.searchParams.get("cx"), "dummy-engine-id");
    }
  });
}

test("Google CSE requires a search engine ID in addition to a key", async (t) => {
  const adapter = adapterFor("google_cse");
  delete process.env.GOOGLE_CSE_CX;
  const requests = fakeFetch(t, () => assert.fail("No request is needed to detect a missing search engine ID"));
  // Google requires cx for a Custom Search request. https://developers.google.com/custom-search/v1/reference/rest/v1/cse/list
  await assert.rejects(adapter.search("web", { q: "demo" }), { message: "GOOGLE_CSE_CX nao configurada no .env" });
  assert.equal(requests.length, 0);
});

for (const { api, endpoint, renderParam } of [
  { api: "scraperapi", endpoint: "https://api.scraperapi.com/", renderParam: "render" },
  { api: "scrapingbee", endpoint: "https://app.scrapingbee.com/api/v1", renderParam: "render_js" },
]) {
  test(`${api} returns raw HTML and preserves the target URL and render option`, async (t) => {
    const adapter = adapterFor(api);
    const html = "<!doctype html><p>Demo &amp; sample</p>";
    const target = "https://example.test/page?tag=a%26b&sort=new";
    const requests = fakeFetch(t, () => new Response(html));
    // The target is one nested query value, and no parsing or escaping should alter the response body.
    assert.deepEqual(await adapter.search("fetch", { url: target, render: true }), [
      { title: null, url: target, snippet: null, extra: { html } },
    ]);
    await assert.rejects(adapter.search("fetch", {}), /precisa de params\.url/);
    assert.equal(requests.length, 1);
    const [{ url }] = requests;
    assert.equal(url.origin + url.pathname, endpoint);
    assert.deepEqual(Object.fromEntries(url.searchParams), { api_key: `dummy-${api}`, url: target, [renderParam]: "true" });
  });
}

test("Outscraper flattens Maps batches without losing entries or order", async (t) => {
  const first = { name: "Demo North", site, full_address: "North Plaza", address: "North" };
  const second = { name: "Demo South", site: "https://example.test/south", address: "South Plaza" };
  const third = { name: "Demo West", site: "https://example.test/west", address: "West Plaza" };
  const requests = fakeFetch(t, () => jsonResponse({ data: [[first, second], [], [third]] }));

  // One Maps row becomes one result. A complete address is preferred over a shortened one.
  assert.deepEqual(await adapterFor("outscraper").search("maps", { q: "sample cafe", location: "Demo City", limit: 3 }), [
    { title: "Demo North", url: site, snippet: "North Plaza", extra: first },
    { title: "Demo South", url: "https://example.test/south", snippet: "South Plaza", extra: second },
    { title: "Demo West", url: "https://example.test/west", snippet: "West Plaza", extra: third },
  ]);
  const [{ url, headers }] = requests;
  assert.equal(url.pathname, "/maps/search-v3");
  // Outscraper requires async=false to wait for Maps results. https://app.outscraper.com/api-docs
  assert.deepEqual(Object.fromEntries(url.searchParams), { query: "sample cafe, Demo City", limit: "3", async: "false" });
  assert.equal(headers.get("x-api-key"), "dummy-outscraper");
});

test("HasData folds location into Maps queries and falls back to the available name and URL", async (t) => {
  const place = { name: "Demo Store", url: site, address: "Example Plaza" };
  const requests = fakeFetch(t, () => jsonResponse({ localResults: [place] }));

  // With no separate title or website in the fixture, the original name, URL and address identify the place.
  assert.deepEqual(await adapterFor("hasdata").search("maps", { q: "store", location: "Demo City", hl: "en" }), [
    { title: "Demo Store", url: site, snippet: "Example Plaza", extra: place },
  ]);
  const [{ url, headers }] = requests;
  assert.equal(url.pathname, "/scrape/google-maps/search");
  assert.deepEqual(Object.fromEntries(url.searchParams), { q: "store Demo City", hl: "en" });
  assert.equal(headers.get("x-api-key"), "dummy-hasdata");
});

test("HasData derives Shopify product links only for rows with handles", async (t) => {
  const product = { title: "Demo Notebook", handle: "demo-notebook", vendor: "Sample Shop" };
  const withoutHandle = { title: "Demo Pencil", vendor: "Sample Shop" };
  const requests = fakeFetch(t, () => jsonResponse({ products: [product, withoutHandle] }));
  const adapter = adapterFor("hasdata");

  // Shopify product URLs append /products/{handle} to the shop URL, with one slash between segments.
  assert.deepEqual(await adapter.search("shopify", { url: site, limit: 2 }), [
    { title: "Demo Notebook", url: "https://example.test/products/demo-notebook", snippet: "Sample Shop", extra: product },
    { title: "Demo Pencil", url: null, snippet: "Sample Shop", extra: withoutHandle },
  ]);
  await assert.rejects(adapter.search("shopify", {}), /precisa de params\.url/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.pathname, "/scrape/shopify/products");
  assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), { url: site, limit: "2" });
});

test("HasData expands an Instagram profile into a summary followed by recent posts", async (t) => {
  const caption = "x".repeat(80);
  const first = { caption: caption + "y", url: "https://example.test/post/1", type: "Image" };
  const second = { ownerUsername: "dummy-account", url: "https://example.test/post/2", type: "Video" };
  const profile = { username: "dummy-account", followersCount: 0, biography: "Demo profile", latestPosts: [first, second] };
  const requests = fakeFetch(t, () => jsonResponse(profile));

  // Zero followers is known, and a title uses at most 80 caption characters. Uncaptioned posts use the owner.
  assert.deepEqual(await adapterFor("hasdata").search("instagram", { handle: "dummy-account" }), [
    { title: "dummy-account", url: "https://instagram.com/dummy-account", snippet: "0 seguidores · Demo profile", extra: profile },
    { title: caption, url: "https://example.test/post/1", snippet: "Image", extra: first },
    { title: "Post de @dummy-account", url: "https://example.test/post/2", snippet: "Video", extra: second },
  ]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.searchParams.get("handle"), "dummy-account");
});

test("ScraperAPI uses the Amazon marketplace in its product request and fallback URL", async (t) => {
  const product = { name: "Demo Pen", pricing: "R$ 10,00" };
  const requests = fakeFetch(t, () => jsonResponse(product));

  // The country marketplace uses com.br and the canonical /dp/<ASIN> path when the row omits a URL.
  assert.deepEqual(await adapterFor("scraperapi").search("amazon", { asin: "B00DEMO123", domain: "www.amazon.com.br" }), [
    { title: "Demo Pen", url: "https://www.amazon.com.br/dp/B00DEMO123", snippet: "R$ 10,00", extra: product },
  ]);
  const [{ url }] = requests;
  assert.equal(url.pathname, "/structured/amazon/product");
  assert.deepEqual(Object.fromEntries(url.searchParams), { api_key: "dummy-scraperapi", asin: "B00DEMO123", tld: "com.br" });
});

test("SerpApi YouTube search keeps videos even when channels also appear", async (t) => {
  const video = { title: "Sample clip", link: "https://example.test/clip", views: 12, length: "1:05" };
  const requests = fakeFetch(t, () => jsonResponse({ channel_results: [{ title: "Sample channel" }], video_results: [video] }));

  // Search can return both collections. https://serpapi.com/youtube-search-api
  assert.deepEqual(await adapterFor("serpapi").search("youtube", { q: "sample clips" }), [
    { title: "Sample clip", url: "https://example.test/clip", snippet: "12 views · 1:05", extra: video },
  ]);
  const [{ url }] = requests;
  assert.deepEqual(Object.fromEntries(url.searchParams), { engine: "youtube", api_key: "dummy-serpapi", search_query: "sample clips" });
});

test("SerpApi YouTube channel lookup accepts an @handle", async (t) => {
  const channel = { title: "Demo channel", link: "https://example.test/channel", subscribers_text: "12 subscribers", videos_text: "2 videos" };
  const videos = [{ title: "Demo clip" }];
  const requests = fakeFetch(t, () => jsonResponse({ channel_results: channel, videos_results: videos }));

  // SerpApi takes a handle without the @ prefix. https://serpapi.com/youtube-channel-api
  assert.deepEqual(await adapterFor("serpapi").search("youtube", { channelId: "@dummy-channel", tab: "videos" }), [
    { title: "Demo channel", url: "https://example.test/channel", snippet: "12 subscribers · 2 videos", extra: { ...channel, videos } },
  ]);
  const [{ url }] = requests;
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    engine: "youtube_channel", api_key: "dummy-serpapi", channel_id: "dummy-channel", tab: "videos",
  });
});

test("SerpApi YouTube video lookup uses the supplied video ID", async (t) => {
  const video = { title: "Demo clip", views: 42, likes: 2, channel: { name: "Demo channel" } };
  const requests = fakeFetch(t, () => jsonResponse(video));
  // The video endpoint accepts v, the ID from the YouTube watch URL. https://serpapi.com/youtube-video-api
  assert.deepEqual(await adapterFor("serpapi").search("youtube", { v: "fixtureClip" }), [
    { title: "Demo clip", url: "https://www.youtube.com/watch?v=fixtureClip", snippet: "42 views · 2 likes · Demo channel", extra: video },
  ]);
  const [{ url }] = requests;
  assert.deepEqual(Object.fromEntries(url.searchParams), { engine: "youtube_video", api_key: "dummy-serpapi", v: "fixtureClip" });
});

test("SerpApi rejects YouTube modes without the engine-specific input before fetching", async (t) => {
  const requests = fakeFetch(t, () => jsonResponse({ video_results: [] }));
  const adapter = adapterFor("serpapi");
  // The ScrapeHub README requires a query, video ID or channel ID for the corresponding mode.
  await assert.rejects(adapter.search("youtube", {}), /params\.q/);
  await assert.rejects(adapter.search("youtube", { mode: "video" }), /params\.v/);
  await assert.rejects(adapter.search("youtube", { mode: "channel" }), /params\.channelId/);
  assert.equal(requests.length, 0);
});

test("SerpApi surfaces error envelopes instead of normalizing them to zero results", async (t) => {
  fakeFetch(t, () => jsonResponse({ error: "synthetic upstream error" }));
  // The error describes a failed request even if the transport returned 200.
  await assert.rejects(adapterFor("serpapi").search("serp", { q: "demo" }), {
    message: "serpapi: synthetic upstream error",
  });
});

test("SerpApi error envelopes hide the selected credential and retain a short explanation", async (t) => {
  const adapter = adapterFor("serpapi");
  const key = "synthetic-" + "envelope-credential";
  let detail = "rejected " + key + " " + "x".repeat(250);
  fakeFetch(t, () => jsonResponse({ error: detail }));
  // SerpApi puts application errors in the error field. Redact the key before applying the 200-character detail cap.
  // https://serpapi.com/api-status-and-error-codes
  await assert.rejects(adapter.search("web", { q: "example" }, key), {
    message: "serpapi: rejected [redacted] " + "x".repeat(180),
  });
  detail = { internal: key };
  await assert.rejects(adapter.search("web", { q: "example" }, key), { message: "serpapi: erro do provider" });
});

test("HTTP errors keep status and only credential-related failures opt into key rotation", async (t) => {
  let response;
  fakeFetch(t, () => response);
  const adapter = new BaseAdapter();
  // RFC 6585 §4 defines 429 as rate limiting. Quota and credit errors also implicate the credential.
  for (const [status, message, retry] of [
    [429, "Too many requests", true],
    [402, "insufficient credit", true],
    [403, "access denied", false],
    [500, "upstream unavailable", false],
  ]) {
    response = new Response(message, { status });
    await assert.rejects(adapter._get(site), { constructor: ProviderError, status, retryNextKey: retry });
  }
});

test("the provider timeout covers reading the body after headers arrive", { timeout: 3000 }, async (t) => {
  const timeoutMs = 12_345;
  const fakeTimer = {};
  let deadline;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (delay !== timeoutMs) return realSetTimeout(callback, delay, ...args);
    deadline = callback;
    return fakeTimer;
  });
  t.mock.method(globalThis, "clearTimeout", (timer) => {
    if (timer !== fakeTimer) return realClearTimeout(timer);
    deadline = undefined;
  });
  fakeFetch(t, ({ signal }) => new Response(new ReadableStream({
    start(controller) {
      signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      setImmediate(() => {
        if (deadline) {
          deadline();
        } else {
          controller.enqueue(new TextEncoder().encode('{"late":true}'));
          controller.close();
        }
      });
    },
  })));

  // Headers are available immediately. Trigger the deadline before the body becomes available.
  await assert.rejects(new BaseAdapter()._get(site, { timeoutMs }), (error) => {
    assert.ok(error instanceof ProviderError);
    assert.match(error.message, /^erro de rede:/);
    return true;
  });
});

test("provider redirects stay on the original origin", async (t) => {
  const adapter = new BaseAdapter();
  const requests = fakeFetch(t, ({ url, redirect }) => {
    if (url.pathname === "/start") {
      return Response.redirect(new URL("/same-origin", url), 302);
    }
    if (url.pathname === "/same-origin") return jsonResponse({ ok: true });
    // Fetch must inspect a Location without forwarding custom credentials.
    // https://fetch.spec.whatwg.org/#http-redirect-fetch
    assert.equal(redirect, "manual");
    return Response.redirect("https://outside.example.test/", 302);
  });
  const opts = { headers: { "x-api-key": "dummy-" + "redirect-key" } };
  assert.deepEqual(await adapter._get(site + "start", opts), { ok: true });
  await assert.rejects(adapter._get(site + "other", opts), /redirecionamento invalido/);
  assert.deepEqual(requests.map(({ url }) => url.href), [
    site + "start", site + "same-origin", site + "other",
  ]);
});

test("provider text is decoded across chunks and oversized response streams are cancelled", async (t) => {
  let cancelled = false;
  const requests = fakeFetch(t, ({ url }) => {
    if (url.pathname === "/valid") {
      // U+00E9 is C3 A9 in UTF-8 (RFC 3629), even when split between chunks.
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(Uint8Array.of(0xc3));
          controller.enqueue(Uint8Array.of(0xa9));
          controller.close();
        },
      }));
    }
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    return new Response(new ReadableStream({
      pull(controller) {
        if (sent++ === 6) controller.close();
        else controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    }));
  });
  const adapter = new BaseAdapter();
  assert.equal(await adapter._getText(site + "valid"), "é");
  await assert.rejects(adapter._getText(site + "large"), /tamanho maximo/);
  assert.equal(cancelled, true);
  assert.equal(requests.length, 2);
});

test("oversized upstream errors stop reading and retain only a bounded diagnostic", async (t) => {
  let cancelled = false;
  const prefix = "quota exceeded " + "x".repeat(4100);
  fakeFetch(t, () => new Response(new ReadableStream({
    start(stream) { stream.enqueue(new TextEncoder().encode(prefix)); },
    cancel() { cancelled = true; },
  }), { status: 403 }));

  // The audited 4 KiB preview can end inside arbitrary provider text. Report a generic detail
  // while retaining the quota indication in the consumed prefix for key rotation.
  await assert.rejects(new BaseAdapter()._get(site), {
    constructor: ProviderError, status: 403, retryNextKey: true, message: "http 403: resposta de erro extensa",
  });
  assert.equal(cancelled, true);
});

test("malformed upstream JSON does not include the input in diagnostics", async (t) => {
  const adapter = new BaseAdapter();
  let body = "fixture credential fragment";
  fakeFetch(t, () => new Response(body));
  // An invalid JSON response is an upstream failure. Parser context may contain arbitrary body data.
  await assert.rejects(adapter._get(site), { constructor: ProviderError, message: "resposta invalida do provider" });
  // The structured endpoints return result objects. An array or null does not contain a result envelope.
  for (body of ["[]", "null"]) {
    await assert.rejects(adapter._get(site), { constructor: ProviderError, message: "resposta JSON invalida do provider" });
  }
});

test("Google CSE keeps configured credentials and one search-engine ID", async (t) => {
  const adapter = adapterFor("google_cse");
  process.env.GOOGLE_CSE_CX = "dummy-first-id,dummy-second-id";
  const requests = fakeFetch(t, () => jsonResponse({ items: [] }));
  await adapter.search("web", { q: "example", key: "external-value", cx: "external-id", num: 2 });
  // Google defines key as the application credential and cx as a single Search Engine ID.
  // https://developers.google.com/custom-search/v1/using_rest
  assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), {
    q: "example", key: "dummy-google_cse", cx: "dummy-first-id", num: "2",
  });
});

test("Outscraper pending work is not accepted as a successful empty result", async (t) => {
  const adapter = adapterFor("outscraper");
  const requests = fakeFetch(t, () => jsonResponse({ id: "fixture-job", status: "Pending" }, 202));
  // The vendor's 202 response is a receipt for future results. https://app.outscraper.com/api-docs
  await assert.rejects(adapter.search("maps", { q: "coffee", async: true }), /nao retornou resultados concluidos/);
  assert.equal(requests[0].url.searchParams.get("async"), "false");
});

test("Outscraper Instagram normalizes completed batches and rejects pending receipts", async (t) => {
  const adapter = adapterFor("outscraper");
  const profile = { username: "fixture_shop", followers: 12, biography: "Synthetic profile" };
  let complete = true;
  const requests = fakeFetch(t, () => complete
    ? jsonResponse({ data: [[profile]] })
    : jsonResponse({ id: "fixture-job", status: "Pending" }, 202));
  // The nested group contains one completed profile. A job receipt contains no profile to normalize.
  assert.deepEqual(await adapter.search("instagram", { handle: "fixture_shop" }), [{
    title: "fixture_shop", url: "https://instagram.com/fixture_shop", snippet: "12 seguidores · Synthetic profile", extra: profile,
  }]);
  complete = false;
  await assert.rejects(adapter.search("instagram", { handle: "fixture_shop" }), /nao retornou resultados concluidos/);
  assert.deepEqual(requests.map(({ url }) => [url.pathname, url.searchParams.get("query"), url.searchParams.get("async")]), [
    ["/instagram/profiles", "fixture_shop", "false"], ["/instagram/profiles", "fixture_shop", "false"],
  ]);
});

test("derived links keep marketplace, path segments and query parameters in their intended positions", async (t) => {
  fakeFetch(t, ({ url }) => {
    if (url.pathname.endsWith("/shopify/products")) {
      return jsonResponse({ products: [{ title: "Fixture", handle: "demo?item" }] });
    }
    if (url.searchParams.get("engine") === "amazon_product") {
      return jsonResponse({ product_result: { title: "Fixture" } });
    }
    if (url.pathname.endsWith("/youtube/video")) return jsonResponse({ videoId: "result#demo", title: "Fixture" });
    return jsonResponse({ title: "Fixture" });
  });
  // RFC 3986 §2.2 treats ?, # and & as delimiters. When they are data they need percent encoding.
  const [shop] = await adapterFor("hasdata").search("shopify", { url: site + "catalog/?view=all#top" });
  assert.equal(shop.url, site + "catalog/products/demo%3Fitem");
  const adapter = adapterFor("serpapi");
  const [video] = await adapter.search("youtube", { v: "sample&fixture" });
  assert.equal(video.url, "https://www.youtube.com/watch?v=sample%26fixture");
  const [hasDataVideo] = await adapterFor("hasdata").search("youtube", { v: "requested" });
  assert.equal(hasDataVideo.url, "https://www.youtube.com/watch?v=result%23demo");
  const [product] = await adapter.search("amazon", { asin: "B00DEMO123", domain: "www.amazon.com.br" });
  assert.equal(product.url, "https://www.amazon.com.br/dp/B00DEMO123");
  const [scrapedProduct] = await adapterFor("scraperapi").search("amazon", { asin: "fixture/id", domain: "www.amazon.com.br" });
  assert.equal(scrapedProduct.url, "https://www.amazon.com.br/dp/fixture%2Fid");
});
