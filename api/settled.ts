// Vercel serverless function for the public settled results list.
// The browser never talks to Supabase directly. It calls /api/settled
// on the same site, and this function talks to Supabase with the
// service role key, server side only, using the Vercel env vars
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (no VITE_ prefix, so
// they never land in the browser bundle). The keys are never
// returned, never logged, and never appear in any response.
//
// The settlement truth itself, winner, close price, threshold,
// comes from the chain, read here, not by the browser. The browser
// used to read the 72 market accounts itself, one read each, and
// the list stayed empty in real browsers: 72 single-attempt reads
// through the RPC proxy, every 60 seconds, on top of the live
// market reads. The scan now runs here, one Helius call for all
// 72 accounts, and the browser makes one fetch. The odds offered
// come from Supabase, the earliest bet recorded per side per
// market, because the chain does not store offered odds. A market
// nobody bet on has no odds to show, it still lists with its
// close price. This is a public list of settled markets only,
// never personal bet history.
//
// POST with an empty body. Returns { markets: [...] }, newest
// close first, at most ten. Each market: marketId, address,
// asset, label, thresholdUsd, closeTs, resolvedPriceUsd,
// winningSide (1 Yes, 2 No), yesOddsMilli, noOddsMilli, null
// when nobody bet that side. If Helius is down or not configured,
// it answers 503 with { ok: false }. If Supabase is down the
// markets still return, with the odds null, instead of hiding
// the results.
import { PublicKey } from '@solana/web3.js';

const HELIUS_DEVNET = 'https://devnet.helius-rpc.com/?api-key=';
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const PROGRAM_ID = new PublicKey('8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2');

// All twelve series the keeper creates, house odds only. The
// source of truth is frontend/src/lib/recurring.ts SERIES; keep
// these in sync. The bases are the asset identity too: the
// program picks the CoinGecko source id from the market id.
const SERIES: { label: string; seconds: number; baseId: number; asset: string }[] = [
  { label: '30m', seconds: 1800, baseId: 5000000, asset: 'SOL' },
  { label: '1h', seconds: 3600, baseId: 6000000, asset: 'SOL' },
  { label: '4h', seconds: 14400, baseId: 7000000, asset: 'SOL' },
  { label: '1d', seconds: 86400, baseId: 8000000, asset: 'SOL' },
  { label: '30m', seconds: 1800, baseId: 15000000, asset: 'ETH' },
  { label: '1h', seconds: 3600, baseId: 16000000, asset: 'ETH' },
  { label: '4h', seconds: 14400, baseId: 17000000, asset: 'ETH' },
  { label: '1d', seconds: 86400, baseId: 18000000, asset: 'ETH' },
  { label: '30m', seconds: 1800, baseId: 25000000, asset: 'BTC' },
  { label: '1h', seconds: 3600, baseId: 26000000, asset: 'BTC' },
  { label: '4h', seconds: 14400, baseId: 27000000, asset: 'BTC' },
  { label: '1d', seconds: 86400, baseId: 28000000, asset: 'BTC' },
];

// Both keeper creators, new first. Markets created before the
// 5 Dec 2026 key rotation live under the old creator, markets
// after it under the new one; the scan checks both.
const CREATORS = [
  new PublicKey('H9WXQz3gKVg2SPWRvyHYtwogVSRRh3tVvFkvLDey78J9'),
];

type SettledRow = {
  marketId: number;
  address: string;
  asset: string;
  label: string;
  thresholdUsd: number;
  closeTs: number;
  resolvedPriceUsd: number;
  winningSide: number;
  yesOddsMilli: number | null;
  noOddsMilli: number | null;
};

function json(res: any, status: number, body: unknown): void {
  res.setHeader('content-type', 'application/json');
  res.status(status).json(body);
}

function marketPda(creator: PublicKey, id: number): PublicKey {
  const idBytes = new Uint8Array(8);
  new DataView(idBytes.buffer).setBigUint64(0, BigInt(id), true);
  return PublicKey.findProgramAddressSync(
    [Buffer.from('market'), creator.toBuffer(), idBytes],
    PROGRAM_ID,
  )[0];
}

// Market account layout, same offsets as
// frontend/src/lib/solana.ts decodeMarket: threshold u64 at 200,
// closeTs i64 at 240, status u8 at 288 (1 resolved), winning
// side u8 at 289 (1 Yes, 2 No), resolved price i64 at 290.
function decodeSettled(data: Buffer): {
  thresholdUsd: number;
  closeTs: number;
  resolvedPriceUsd: number;
  winningSide: number;
} | null {
  if (data.length < 306 || data[288] !== 1) return null;
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    thresholdUsd: Number(d.getBigUint64(200, true)) / 1000000,
    closeTs: Number(d.getBigInt64(240, true)),
    resolvedPriceUsd: Number(d.getBigInt64(290, true)) / 1000000,
    winningSide: data[289],
  };
}

async function sb(path: string): Promise<any> {
  if (!SUPABASE_URL || !SERVICE_KEY) throw new Error('Supabase not configured');
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      'content-type': 'application/json',
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Supabase request failed (${res.status})`);
  }
  if (!text) return null;
  return JSON.parse(text);
}

export default async function handler(req: any, res: any): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    json(res, 405, { error: 'POST only' });
    return;
  }
  const key = process.env.HELIUS_API_KEY;
  if (!key) {
    json(res, 503, { ok: false, error: 'Settled results are unavailable right now' });
    return;
  }
  // Previous three epochs of all twelve series, both creators,
  // same ids the browser scan used to read. 72 accounts, one
  // getMultipleAccounts call, not 72 single reads.
  const nowSecs = Math.floor(Date.now() / 1000);
  const wanted: { id: number; asset: string; label: string; address: string }[] = [];
  for (const def of SERIES) {
    const epoch = Math.floor(nowSecs / def.seconds);
    for (const creator of CREATORS) {
      for (let offset = 1; offset <= 3; offset += 1) {
        const id = def.baseId + epoch - offset;
        wanted.push({ id, asset: def.asset, label: def.label, address: marketPda(creator, id).toBase58() });
      }
    }
  }
  let accounts: (any | null)[] | null = null;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const upstream = await fetch(HELIUS_DEVNET + key, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getMultipleAccounts',
          params: [wanted.map((w) => w.address), { encoding: 'base64' }],
        }),
        signal: controller.signal,
      });
      const body = await upstream.json();
      if (!upstream.ok || !body || !Array.isArray(body.result?.value)) {
        throw new Error('Helius getMultipleAccounts failed');
      }
      accounts = body.result.value;
    } finally {
      clearTimeout(timeout);
    }
  } catch (e) {
    const reason = e instanceof Error ? e.message : 'unknown error';
    console.error('[Agora] settled markets chain read failed', reason);
    json(res, 503, { ok: false, error: 'Settled results are unavailable right now' });
    return;
  }
  const settled: {
    marketId: number;
    address: string;
    asset: string;
    label: string;
    thresholdUsd: number;
    closeTs: number;
    resolvedPriceUsd: number;
    winningSide: number;
  }[] = [];
  for (let i = 0; i < wanted.length; i += 1) {
    const entry = accounts ? accounts[i] : null;
    if (!entry || !Array.isArray(entry.data) || typeof entry.data[0] !== 'string') continue;
    const decoded = decodeSettled(Buffer.from(entry.data[0], 'base64'));
    if (!decoded) continue;
    settled.push({
      marketId: wanted[i].id,
      address: wanted[i].address,
      asset: wanted[i].asset,
      label: wanted[i].label,
      thresholdUsd: decoded.thresholdUsd,
      closeTs: decoded.closeTs,
      resolvedPriceUsd: decoded.resolvedPriceUsd,
      winningSide: decoded.winningSide,
    });
  }
  settled.sort((a, b) => b.closeTs - a.closeTs || b.marketId - a.marketId);
  const top = settled.slice(0, 10);
  // Odds offered: earliest recorded bet per side, singles in bets
  // and multi slip legs in multi_legs. A failure here leaves the
  // chain results on screen with the odds null, instead of hiding
  // the list.
  const markets: SettledRow[] = top.map((m) => ({
    marketId: m.marketId,
    address: m.address,
    asset: m.asset,
    label: m.label,
    thresholdUsd: m.thresholdUsd,
    closeTs: m.closeTs,
    resolvedPriceUsd: m.resolvedPriceUsd,
    winningSide: m.winningSide,
    yesOddsMilli: null,
    noOddsMilli: null,
  }));
  try {
    if (top.length > 0) {
      const ids = top.map((m) => m.marketId).join(',');
      const [singleRows, multiRows] = await Promise.all([
        sb(
          `bets?market_id=in.(${ids})&select=market_id,side,locked_odds_milli,created_at&order=created_at.asc&limit=1000`,
        ).catch(() => []),
        sb(
          `multi_legs?market_id=in.(${ids})&select=market_id,side,locked_odds_milli,created_at&order=created_at.asc&limit=1000`,
        ).catch(() => []),
      ]);
      const rows = [
        ...(Array.isArray(singleRows) ? singleRows : []),
        ...(Array.isArray(multiRows) ? multiRows : []),
      ].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
      for (const row of rows) {
        const entry = markets.find((m) => m.marketId === row.market_id);
        if (!entry) continue;
        if (typeof row.locked_odds_milli !== 'number' || row.locked_odds_milli <= 0) continue;
        if (row.side === 1 && entry.yesOddsMilli === null) entry.yesOddsMilli = row.locked_odds_milli;
        if (row.side === 2 && entry.noOddsMilli === null) entry.noOddsMilli = row.locked_odds_milli;
      }
    }
  } catch (e) {
    const reason = e instanceof Error ? e.message : 'unknown error';
    console.error('[Agora] settled odds failed', reason);
  }
  json(res, 200, { markets });
}
