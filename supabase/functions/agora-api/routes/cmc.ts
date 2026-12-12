// Supabase Edge Function proxy for CoinMarketCap.
// The browser never sees the CMC key. It calls /api/cmc on the
// same site, and this function adds the key server side, using the
// Supabase Edge Function secret CMC_API_KEY (no VITE_ prefix, so it never lands
// in the browser bundle). The key is never returned, never logged,
// and never appears in any response. Only a small allowlist of
// GET endpoints Agora needs is forwarded. Anything else is rejected
// here, before any upstream call is made. On localhost there is no
// Vercel function, so the frontend falls back to the keyless public
// API there, which is rate limited but needs no key.
//
// Server side cache, approved 4 Dec 2026: one upstream CMC call
// serves all users for that window, so the 15K monthly credits
// last. Fear and Greed is a daily index, cached 2 hours. Global
// metrics move slowly, cached 1 hour. Community trending and
// content posts are the intraday reaction, cached 30 minutes.
// The cache is in memory per serverless instance, so a cold start
// still calls CMC once, then serves the rest from cache. Only
// successful upstream 200 responses are cached, errors are never
// cached. A cache hit returns the same JSON plus a top level
// cached flag, and an X-Agora-Cache HIT header, so the browser
// can tell it is cached. The key is never in a cached response.
const CMC_BASE = 'https://pro-api.coinmarketcap.com';

const ALLOWED_PATHS = new Set([
  '/v3/fear-and-greed/latest',
  '/v3/fear-and-greed/historical',
  '/v1/global-metrics/quotes/latest',
  '/v1/community/trending/token',
  '/v1/community/trending/topic',
  '/v1/content/posts/latest',
]);

function json(res: any, status: number, body: unknown): void {
  res.setHeader('content-type', 'application/json');
  res.status(status).json(body);
}

// Cache TTL per path, in milliseconds. Fear and Greed 2h, global
// metrics 1h, trending and posts 30m, historical 2h (daily points).
const CACHE_TTL_MS: Record<string, number> = {
  '/v3/fear-and-greed/latest': 2 * 60 * 60 * 1000,
  '/v3/fear-and-greed/historical': 2 * 60 * 60 * 1000,
  '/v1/global-metrics/quotes/latest': 60 * 60 * 1000,
  '/v1/community/trending/token': 30 * 60 * 1000,
  '/v1/community/trending/topic': 30 * 60 * 1000,
  '/v1/content/posts/latest': 30 * 60 * 1000,
};

interface CacheEntry {
  at: number;
  body: string;
}

const cache = new Map<string, CacheEntry>();

export default async function handler(req: any, res: any): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    json(res, 405, { error: 'POST only' });
    return;
  }

  const key = process.env.CMC_API_KEY;
  if (!key) {
    json(res, 500, { error: 'CMC key not configured' });
    return;
  }

  let body: unknown = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      json(res, 400, { error: 'Invalid JSON body' });
      return;
    }
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    json(res, 400, { error: 'Expected a single JSON object' });
    return;
  }

  const { path, query } = body as { path?: unknown; query?: unknown };
  if (typeof path !== 'string' || !ALLOWED_PATHS.has(path)) {
    json(res, 400, { error: 'Path not allowed' });
    return;
  }

  let url = CMC_BASE + path;
  if (query !== undefined) {
    if (typeof query !== 'object' || query === null || Array.isArray(query)) {
      json(res, 400, { error: 'Query must be an object' });
      return;
    }
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query as Record<string, unknown>)) {
      if (typeof v !== 'string' && typeof v !== 'number') {
        json(res, 400, { error: 'Query values must be strings or numbers' });
        return;
      }
      params.set(k, String(v));
    }
    const qs = params.toString();
    if (qs) url += '?' + qs;
  }

  const cacheKey = url;
  const ttl = CACHE_TTL_MS[path] ?? 30 * 60 * 1000;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < ttl) {
    res.setHeader('X-Agora-Cache', 'HIT');
    try {
      const parsed = JSON.parse(hit.body) as Record<string, unknown>;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        json(res, 200, { ...parsed, cached: true });
        return;
      }
    } catch {
      // Cached body is not JSON, fall through to the raw body.
    }
    res.setHeader('content-type', 'application/json');
    res.status(200).send(hit.body);
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const upstream = await fetch(url, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'X-CMC_PRO_API_KEY': key,
      },
      signal: controller.signal,
    });
    const text = await upstream.text();
    res.setHeader('X-Agora-Cache', 'MISS');
    if (upstream.status === 200) {
      cache.set(cacheKey, { at: Date.now(), body: text });
    }
    res.setHeader('content-type', 'application/json');
    res.status(upstream.status).send(text);
  } catch (e) {
    if ((e as Error).name === 'AbortError') {
      json(res, 504, { error: 'CMC request timed out' });
    } else {
      json(res, 502, { error: 'CMC unreachable' });
    }
  } finally {
    clearTimeout(timeout);
  }
}
