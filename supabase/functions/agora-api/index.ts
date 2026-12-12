// Agora API on Supabase Edge Functions, 12 Dec 2026.
//
// One public Edge Function, agora-api, carries every route the
// Vercel site used to serve under /api. The site itself stays on
// Vercel as static files. Callers use:
//
//   https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api/api/...
//
// The route handlers in ./routes keep their original
// handler(req, res) shape. This adapter gives them the same
// method, query, headers and parsed JSON body they had on
// Vercel, and turns their res.status().json()/send() calls back
// into a web Response. JWT verification is off for this
// function because the routes are public by design and each
// route runs its own checks: wallet signatures for user data,
// X-Agora-Key for the Market API, CRON_SECRET for the keeper
// route. Secrets live in Supabase Edge Function secrets, never
// in this repo.

import { Buffer } from 'node:buffer';

const g = globalThis as any;
g.Buffer = Buffer;
g.process = g.process || {};
g.process.env = {
  ...(g.process.env || {}),
  ...Deno.env.toObject(),
};

type Handler = (req: any, res: any) => Promise<void>;

const loaders: Record<string, () => Promise<{ default: Handler }>> = {
  auth: () => import('./routes/auth.ts'),
  bets: () => import('./routes/bets.ts'),
  cmc: () => import('./routes/cmc.ts'),
  coingecko: () => import('./routes/coingecko.ts'),
  keeper: () => import('./routes/keeper.ts'),
  multi: () => import('./routes/multi.ts'),
  price: () => import('./routes/price.ts'),
  rpc: () => import('./routes/rpc.ts'),
  settled: () => import('./routes/settled.ts'),
  share: () => import('./routes/share.ts'),
  tier2: () => import('./routes/tier2.ts'),
  top20: () => import('./routes/top20.ts'),
};

const loaded = new Map<string, Handler>();

async function loadHandler(name: string): Promise<Handler | null> {
  const hit = loaded.get(name);
  if (hit) return hit;
  const loader = loaders[name];
  if (!loader) return null;
  const mod = await loader();
  loaded.set(name, mod.default);
  return mod.default;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'content-type, authorization, x-agora-key, apikey, x-client-info',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Expose-Headers':
    'X-Agora-Cache, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After',
  'Access-Control-Max-Age': '86400',
};

function withCors(headers: Headers): Headers {
  for (const [name, value] of Object.entries(CORS_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  return headers;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: withCors(new Headers({ 'content-type': 'application/json' })),
  });
}

class CaptureResponse {
  statusCode = 200;
  headers = new Headers();
  body = '';
  finished = false;

  setHeader(name: string, value: string): this {
    this.headers.set(name, String(value));
    return this;
  }

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  json(body: unknown): this {
    if (!this.headers.has('content-type')) {
      this.headers.set('content-type', 'application/json');
    }
    this.body = JSON.stringify(body);
    this.finished = true;
    return this;
  }

  send(body: unknown): this {
    this.body =
      typeof body === 'string' ? body : body == null ? '' : JSON.stringify(body);
    this.finished = true;
    return this;
  }

  end(body?: unknown): this {
    if (body !== undefined) return this.send(body);
    this.finished = true;
    return this;
  }

  toResponse(): Response {
    return new Response(this.statusCode === 204 ? null : this.body, {
      status: this.statusCode,
      headers: withCors(this.headers),
    });
  }
}

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: withCors(new Headers()) });
  }

  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const fnIndex = parts.lastIndexOf('agora-api');
  const rest = fnIndex >= 0 ? parts.slice(fnIndex + 1) : parts;

  if (rest[0] !== 'api' || !rest[1]) {
    return jsonResponse(404, {
      ok: false,
      code: 'not_found',
      error: 'That endpoint does not exist. GET /api/v1 lists every Market API endpoint.',
    });
  }

  const routeName = rest[1] === 'v1' ? 'settled' : rest[1];
  const handler = await loadHandler(routeName).catch((e) => {
    console.error('route load failed', routeName, String((e as Error)?.message || e));
    return null;
  });
  if (!handler) {
    return jsonResponse(404, {
      ok: false,
      code: 'not_found',
      error: 'That endpoint does not exist.',
    });
  }

  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  if (!headers['x-forwarded-for']) {
    headers['x-forwarded-for'] =
      headers['cf-connecting-ip'] || headers['x-real-ip'] || 'anon';
  }

  let body: unknown = undefined;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const text = await request.text();
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
  }

  const query: Record<string, string> = {};
  url.searchParams.forEach((value, name) => {
    query[name] = value;
  });

  let syntheticUrl = '/' + rest.join('/');
  if (rest[1] === 'v1') {
    const v1Path = rest.slice(2).join('/');
    const params = new URLSearchParams(url.search);
    params.set('v1', v1Path);
    syntheticUrl = `/api/settled?${params.toString()}`;
  } else if (url.search) {
    syntheticUrl += url.search;
  }

  const req = {
    method: request.method,
    url: syntheticUrl,
    headers,
    query,
    body,
  };
  const res = new CaptureResponse();

  try {
    await handler(req, res);
  } catch (e) {
    console.error('route failed', routeName, String((e as Error)?.message || e));
    if (!res.finished) {
      return jsonResponse(500, { ok: false, error: 'Request failed. Try again.' });
    }
  }
  if (!res.finished) {
    return jsonResponse(500, { ok: false, error: 'Request failed. Try again.' });
  }
  return res.toResponse();
});
