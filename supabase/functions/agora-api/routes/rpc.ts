// Supabase Edge Function proxy for Helius devnet RPC.
// The browser never sees the Helius key. It calls /api/rpc on the
// same site, and this function adds the key server side, using the
// Supabase Edge Function secret HELIUS_API_KEY (no VITE_ prefix, so it never lands
// in the browser bundle). The key is never returned, never logged,
// and never appears in any response. Only JSON-RPC POSTs for a small
// allowlist of read and submit methods are forwarded. Anything else
// is rejected here, before any upstream call is made.
const HELIUS_DEVNET = 'https://devnet.helius-rpc.com/?api-key=';

const ALLOWED_METHODS = new Set([
  'getAccountInfo',
  // web3.js getMultipleAccountsInfo sends this JSON-RPC method.
  // Batched reads power Long Tail pools, Tier 1 row markets and
  // posted price ages; without it those reads fell back to the
  // public devnet RPC and failed in browsers, Brody 12 Dec 2026.
  'getMultipleAccounts',
  'getSlot',
  'getLatestBlockhash',
  // web3.js Connection.getSignatureStatus sends the plural JSON-RPC
  // method getSignatureStatuses, not the singular name. The singular
  // name is kept only as a harmless fallback, Helius has no such
  // method and returns -32601 for it, the plural one is the real one.
  'getSignatureStatuses',
  'getSignatureStatus',
  'sendTransaction',
  'simulateTransaction',
  'getBalance',
  'getTokenAccountBalance',
]);

function json(res: any, status: number, body: unknown): void {
  res.setHeader('content-type', 'application/json');
  res.status(status).json(body);
}

export default async function handler(req: any, res: any): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    json(res, 405, { error: 'POST only' });
    return;
  }

  const key = process.env.HELIUS_API_KEY;
  if (!key) {
    json(res, 500, { error: 'Helius key not configured' });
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
    json(res, 400, { error: 'Expected a single JSON-RPC request object' });
    return;
  }

  const method = (body as { method?: unknown }).method;
  if (typeof method !== 'string' || !ALLOWED_METHODS.has(method)) {
    json(res, 400, { error: 'Method not allowed' });
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const upstream = await fetch(HELIUS_DEVNET + key, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await upstream.text();
    res.setHeader('content-type', 'application/json');
    res.status(upstream.status).send(text);
  } catch (e) {
    if ((e as Error).name === 'AbortError') {
      json(res, 504, { error: 'Helius request timed out' });
    } else {
      json(res, 502, { error: 'Helius unreachable' });
    }
  } finally {
    clearTimeout(timeout);
  }
}
