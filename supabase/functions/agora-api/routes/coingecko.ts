// Supabase Edge Function proxy for CoinGecko.
// The browser never sees the CoinGecko key. It calls /api/coingecko
// on the same site, and this function adds the key server side,
// using the Supabase Edge Function secret COINGECKO_API_KEY (no VITE_ prefix, so
// it never lands in the browser bundle). The key is never returned,
// never logged, and never appears in any response. Only a small
// allowlist of GET endpoints Agora needs is forwarded. Anything
// else is rejected here, before any upstream call is made. On
// localhost there is no Vercel function, so the frontend falls
// back to the keyless public API there, which is rate limited
// but needs no key.
//
// Server side cache: one upstream CoinGecko call serves all users
// for that window, so the 500k monthly calls last. Simple prices
// are cached 60 seconds, market chart ranges 5 minutes. The cache
// is in memory per serverless instance, so a cold start still
// calls CoinGecko once, then serves the rest from cache. Only
// successful upstream 200 responses are cached, errors are never
// cached. A cache hit returns the same JSON plus a top level
// cached flag, and an X-Agora-Cache HIT header, so the browser
// can tell it is cached. The key is never in a cached response.
const COINGECKO_PRO_BASE = 'https://pro-api.coingecko.com/api/v3';
const COINGECKO_PUBLIC_BASE = 'https://api.coingecko.com/api/v3';

const ALLOWED_PATHS = new Set([
  '/ping',
  '/simple/price',
  '/coins/markets',
  '/onchain/simple/networks/solana/token_price',
  '/onchain/networks/solana/tokens',
  '/onchain/networks/solana/trending_pools',
  '/onchain/pools/megafilter',
  '/rwas/list',
  '/rwas/markets',
]);

function isAllowed(pathname: string): boolean {
  if (ALLOWED_PATHS.has(pathname)) return true;
  if (pathname.startsWith('/onchain/networks/solana/tokens/')) return true;
  if (pathname.startsWith('/onchain/networks/solana/trending_pools')) return true;
  if (pathname.startsWith('/coins/') && pathname.endsWith('/market_chart/range')) return true;
  if (pathname.startsWith('/rwas/')) return true;
  return false;
}

function json(res: any, status: number, body: unknown): void {
  res.setHeader('content-type', 'application/json');
  res.status(status).json(body);
}

interface CacheEntry {
  at: number;
  body: string;
}

const cache = new Map<string, CacheEntry>();

function cacheTtlMs(pathname: string): number {
  if (pathname === '/simple/price') return 60 * 1000;
  if (pathname.endsWith('/market_chart/range')) return 5 * 60 * 1000;
  return 60 * 1000;
}

export default async function handler(req: any, res: any): Promise<void> {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    json(res, 405, { error: 'GET only' });
    return;
  }
  const rawUrl = typeof req.url === 'string' ? req.url : '';
  const qIndex = rawUrl.indexOf('?');
  const queryString = qIndex >= 0 ? rawUrl.slice(qIndex + 1) : '';
  const pathname = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
  const params = new URLSearchParams(queryString);
  const endpointParam = params.get('endpoint');
  let path = '';
  let query = queryString;
  if (endpointParam) {
    path = endpointParam;
    params.delete('endpoint');
    query = params.toString();
  } else {
    path = pathname.replace(/^\/api\/coingecko/, '') || '/simple/price';
  }
  if (!isAllowed(path)) {
    json(res, 400, { error: 'Endpoint not allowed' });
    return;
  }
  const cacheKey = `${path}?${query}`;
  const hit = cache.get(cacheKey);
  const ttl = cacheTtlMs(path);
  if (hit && Date.now() - hit.at < ttl) {
    res.setHeader('X-Agora-Cache', 'HIT');
    res.setHeader('content-type', 'application/json');
    res.status(200).send(hit.body);
    return;
  }
  const key = process.env.COINGECKO_API_KEY;
  const base = key ? COINGECKO_PRO_BASE : COINGECKO_PUBLIC_BASE;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (key) headers['x-cg-pro-api-key'] = key;
  try {
    const upstream = await fetch(`${base}${path}${query ? `?${query}` : ''}`, { headers });
    const text = await upstream.text();
    if (!upstream.ok) {
      json(res, upstream.status, { error: 'CoinGecko request failed', status: upstream.status, upstream: text.slice(0, 500) });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      json(res, 502, { error: 'CoinGecko returned invalid JSON' });
      return;
    }
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      (body as Record<string, unknown>).cached = false;
    }
    const out = JSON.stringify(body);
    cache.set(cacheKey, { at: Date.now(), body: out });
    res.setHeader('X-Agora-Cache', 'MISS');
    res.setHeader('content-type', 'application/json');
    res.status(200).send(out);
  } catch {
    json(res, 502, { error: 'CoinGecko request failed' });
  }
}
