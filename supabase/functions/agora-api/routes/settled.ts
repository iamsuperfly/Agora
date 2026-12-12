// Supabase Edge Function route for the public settled results list.
// The browser never talks to Supabase directly. It calls /api/settled
// on the same site, and this function talks to Supabase with the
// service role key, server side only, using the Supabase Edge Function secrets
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (no VITE_ prefix, so
// they never land in the browser bundle). The keys are never
// returned, never logged, and never appear in any response.
//
// The settlement truth itself, winner, close price, threshold,
// comes from the chain, read here, not by the browser. The browser
// used to read the market accounts itself, one read each, and
// the list stayed empty in real browsers: single-attempt reads
// through the RPC proxy, every 60 seconds, on top of the live
// market reads. The scan now runs here, batched Helius calls for
// all the accounts, and the browser makes one fetch. The odds
// offered come from Supabase, the earliest bet recorded per side
// per market, because the chain does not store offered odds. A market
// nobody bet on has no odds to show, it still lists with its
// close price. This is a public list of settled markets only,
// never personal bet history.
//
// POST with an empty body. Returns { markets: [...] }, newest
// close first, at most ten. Each market: marketId, address,
// asset, label, thresholdUsd, closeTs, resolvedPriceUsd,
// winningSide (1 Yes, 2 No), yesOddsMilli, noOddsMilli, null
// when nobody bet that side, plus betCount and stakedUsdc:
// singles plus multi slips touching the market, a slip stake
// counted once per market it touches. Both null when the bet
// records could not be read, so the site never claims no bets
// on missing data. If Helius is down or not configured,
// it answers 503 with { ok: false }. If Supabase is down the
// markets still return, with the odds null, instead of hiding
// the results.
import { PublicKey } from '@solana/web3.js';

const HELIUS_DEVNET = 'https://devnet.helius-rpc.com/?api-key=';
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY =
  process.env.AGORA_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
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

// Tier series, 8 Dec 2026: all four durations per daily Top 20
// member that is not already on chain as SOL, ETH or BTC. The
// series come from the same source as the live list, the daily
// Top 20 lock in Supabase table top20_locks, read by
// /api/top20 and locked per Africa/Lagos day, never a fixed
// list of names. The 1d base id is 100000000 plus the combined
// lock index times 1000000, crypto 0 to 19 then stocks 20 to 39,
// same rule as the keeper in api/keeper.ts buildTierSeries. The
// short durations live in a fresh region, 200000000 and up,
// three million blocks per lock index, one million block per
// duration: slot 0 is 30m, slot 1 is 1h, slot 2 is 4h. The scan
// reads the locks for today and the three previous Lagos days,
// because a settled market from a previous epoch was created
// under that day's lock, and an asset that dropped out of
// today's lock still has a settled market to show. The union of
// base ids across those four days is what gets scanned, so lock
// churn never hides a settled result. The asset shown for a
// Tier market comes from the source id stored on the market
// account itself, never from the lock, so a base id that meant
// one symbol yesterday and another today still labels each
// market right.
const TIER_BASE = 100_000_000;
const TIER_SHORT_BASE = 200_000_000;
const TIER_SECONDS = 86400;
const TIER_SLOTS = 40;
const TIER_SHORT_DURATIONS: { label: string; seconds: number; slot: number }[] = [
  { label: '30m', seconds: 1800, slot: 0 },
  { label: '1h', seconds: 3600, slot: 1 },
  { label: '4h', seconds: 14400, slot: 2 },
];
const OLD_ASSETS = new Set(['SOL', 'ETH', 'BTC']);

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
  betCount: number | null;
  stakedUsdc: number | null;
  settlementSignature: string | null;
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
// source id 32 bytes at 208, closeTs i64 at 240, status u8 at
// 288 (1 resolved), winning side u8 at 289 (1 Yes, 2 No),
// resolved price i64 at 290. The source id is the asset symbol
// itself for Tier markets, stored at creation, so the asset is
// read from the market, never guessed from the market id.
function decodeSettled(data: Buffer): {
  thresholdUsd: number;
  closeTs: number;
  resolvedPriceUsd: number;
  winningSide: number;
  sourceId: string;
} | null {
  if (data.length < 306 || data[288] !== 1) return null;
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const sourceId = Buffer.from(data.subarray(208, 240)).toString('utf8').replace(/\0+$/, '').trim();
  return {
    thresholdUsd: Number(d.getBigUint64(200, true)) / 1000000,
    closeTs: Number(d.getBigInt64(240, true)),
    resolvedPriceUsd: Number(d.getBigInt64(290, true)) / 1000000,
    winningSide: data[289],
    sourceId,
  };
}

// Asset for a market source id, same rule as
// frontend/src/lib/solana.ts assetForSourceId: the symbol
// itself, uppercased, with the old CoinGecko ids mapped to
// their symbol, so a market created before symbols were
// stored still reads right.
function assetForSourceId(sourceId: string): string {
  const id = sourceId.trim().toUpperCase();
  if (id === 'BITCOIN') return 'BTC';
  if (id === 'ETHEREUM') return 'ETH';
  if (id === 'SOLANA') return 'SOL';
  return id;
}

// Calendar day in Africa/Lagos, offset by whole days, same
// rule as api/top20.ts lagosToday, never UTC.
function lagosDate(offsetDays: number): string {
  const when = new Date(Date.now() + offsetDays * 86400_000);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Lagos',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(when);
    const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
    const date = `${get('year')}-${get('month')}-${get('day')}`;
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
  } catch {
    // Fall through to the UTC date below.
  }
  return when.toISOString().slice(0, 10);
}

// Tier series defs from the daily Top 20 locks, today and the
// three previous Lagos days, both asset classes. Returns the
// union of series defs plus, per base id, the symbol from the
// newest lock day that lists it, as a fallback label when a
// market account carries no source id. Null when Supabase
// cannot be read: the caller then scans all forty Tier slots
// instead, so a Supabase outage never hides settled results.
async function readTierSeries(): Promise<{ defs: { baseId: number; seconds: number; label: string }[]; symbolByBaseId: Map<number, string> } | null> {
  const dates = [0, -1, -2, -3].map((o) => lagosDate(o));
  let rows: any;
  try {
    rows = await sb(
      `top20_locks?lock_date=in.(${dates.join(',')})&asset_class=in.(crypto,stocks)&select=lock_date,asset_class,members`,
    );
  } catch {
    return null;
  }
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const defsByBaseId = new Map<number, { baseId: number; seconds: number; label: string }>();
  const symbolByBaseId = new Map<number, string>();
  // Newest lock day first, so the fallback symbol for a base
  // id is the newest one that lists it.
  const sorted = [...rows].sort((a, b) => String(b.lock_date || '').localeCompare(String(a.lock_date || '')));
  for (const row of sorted) {
    const members = (row as Record<string, unknown>).members;
    if (!Array.isArray(members)) continue;
    const assetClass = (row as Record<string, unknown>).asset_class;
    const offset = assetClass === 'stocks' ? 20 : assetClass === 'crypto' ? 0 : -1;
    if (offset < 0) continue;
    members.forEach((m: unknown, i: number) => {
      const symbol = typeof (m as Record<string, unknown>)?.symbol === 'string'
        ? String((m as Record<string, unknown>).symbol).toUpperCase()
        : '';
      if (!symbol || OLD_ASSETS.has(symbol)) return;
      const index = offset + i;
      const defs: { baseId: number; seconds: number; label: string }[] = [
        ...TIER_SHORT_DURATIONS.map((d) => ({ baseId: TIER_SHORT_BASE + index * 3_000_000 + d.slot * 1_000_000, seconds: d.seconds, label: d.label })),
        { baseId: TIER_BASE + index * 1_000_000, seconds: TIER_SECONDS, label: '1d' },
      ];
      for (const def of defs) {
        if (!defsByBaseId.has(def.baseId)) defsByBaseId.set(def.baseId, def);
        if (!symbolByBaseId.has(def.baseId)) symbolByBaseId.set(def.baseId, symbol);
      }
    });
  }
  if (defsByBaseId.size === 0) return null;
  return { defs: [...defsByBaseId.values()], symbolByBaseId };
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

// Shared settled answer, 12 Dec 2026. The scan below reads
// up to 516 market accounts plus Supabase bet records. The
// API now runs on Supabase Edge Functions, so the old 90
// second Vercel Fluid CPU cache is relaxed to 15 seconds:
// enough to share one scan across visitors landing together
// and protect the Helius read, short enough that a settled
// row appears soon after the close. Concurrent requests in
// the same window share the
// one scan already running instead of starting their own.
// Only a successful answer is shared; a failure is never
// cached, the next request retries the scan. The cache lives
// in this function instance, so across instances it is
// approximate, the same honesty as the v1 cache below.
const SETTLED_CACHE_MS = 15_000;
let settledCache: { at: number; body: string } | null = null;
let settledInFlight: Promise<{ status: number; body: string }> | null = null;

async function runSettledScan(req: any): Promise<{ status: number; body: string }> {
  // Capture the scan handler output instead of sending it,
  // so the same answer can be replayed to every visitor in
  // the cache window.
  let status = 500;
  let body = JSON.stringify({ ok: false, error: 'Settled results are unavailable right now' });
  const capture: any = {
    setHeader: () => capture,
    status: (code: number) => {
      status = code;
      return capture;
    },
    json: (value: unknown) => {
      body = JSON.stringify(value);
      return capture;
    },
    send: (value: unknown) => {
      body = typeof value === 'string' ? value : JSON.stringify(value);
      return capture;
    },
  };
  await settledListHandler(req, capture);
  return { status, body };
}

export default async function handler(req: any, res: any): Promise<void> {
  const rawUrl = typeof req.url === 'string' ? req.url : '';
  const qIndex = rawUrl.indexOf('?');
  const params = new URLSearchParams(qIndex >= 0 ? rawUrl.slice(qIndex + 1) : '');
  // The Market API v1 routes and anything that is not the
  // site settled POST keep their exact behaviour, no cache.
  if (params.has('v1') || req.method !== 'POST') {
    await settledListHandler(req, res);
    return;
  }
  if (settledCache && Date.now() - settledCache.at < SETTLED_CACHE_MS) {
    res.setHeader('X-Agora-Cache', 'HIT');
    res.setHeader('content-type', 'application/json');
    res.status(200).send(settledCache.body);
    return;
  }
  if (!settledInFlight) {
    settledInFlight = runSettledScan(req).finally(() => {
      settledInFlight = null;
    });
  }
  const result = await settledInFlight;
  if (result.status === 200) {
    settledCache = { at: Date.now(), body: result.body };
  }
  res.setHeader('X-Agora-Cache', 'MISS');
  res.setHeader('content-type', 'application/json');
  res.status(result.status).send(result.body);
}

// Settlement transaction proof, 12 Dec 2026: the Yes/No won
// link must land on the transaction that resolved the market,
// not on the market account. Find it from chain history: the
// successful transactions touching the market at or after its
// close, oldest first, and accept only one that carries a
// Resolve (instruction 2, base58 data "3") or ResolvePyth
// (instruction 14, data "F") instruction for this market
// account. A claim or cash-out after close can never be
// mistaken for the settlement. Null when the lookup fails, so
// the site falls back to a labelled market account link.
async function heliusRpc(key: string, method: string, params: unknown[]): Promise<any> {
  const upstream = await fetch(HELIUS_DEVNET + key, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = await upstream.json();
  if (!upstream.ok || body?.error) throw new Error(`${method} failed`);
  return body?.result;
}

async function findSettlementSignature(
  key: string,
  address: string,
  closeTs: number,
): Promise<string | null> {
  try {
    const candidates: { signature: string; blockTime: number }[] = [];
    let before: string | undefined;
    for (let page = 0; page < 3; page += 1) {
      const sigs = await heliusRpc(key, 'getSignaturesForAddress', [
        address,
        { limit: 100, ...(before ? { before } : {}) },
      ]);
      if (!Array.isArray(sigs) || sigs.length === 0) break;
      for (const s of sigs) {
        if (!s?.err && typeof s?.signature === 'string' && typeof s?.blockTime === 'number' && s.blockTime >= closeTs) {
          candidates.push({ signature: s.signature, blockTime: s.blockTime });
        }
      }
      const oldest = sigs[sigs.length - 1];
      if (sigs.length < 100 || typeof oldest?.blockTime !== 'number' || oldest.blockTime < closeTs) break;
      before = oldest.signature;
    }
    candidates.sort((a, b) => a.blockTime - b.blockTime);
    for (const candidate of candidates.slice(0, 8)) {
      const tx = await heliusRpc(key, 'getTransaction', [
        candidate.signature,
        { encoding: 'json', maxSupportedTransactionVersion: 0 },
      ]);
      if (!tx || tx.meta?.err) continue;
      const keys: string[] = (tx.transaction?.message?.accountKeys ?? []).map((k: any) =>
        typeof k === 'string' ? k : k?.pubkey,
      );
      const instructions = tx.transaction?.message?.instructions ?? [];
      const isResolve = instructions.some((ix: any) =>
        keys[ix.programIdIndex] === PROGRAM_ID.toBase58() &&
        (ix.data === '3' || ix.data === 'F') &&
        Array.isArray(ix.accounts) &&
        keys[ix.accounts[1]] === address,
      );
      if (isResolve) return candidate.signature;
    }
  } catch (e) {
    const reason = e instanceof Error ? e.message : 'unknown error';
    console.error('[Agora] settlement signature lookup failed', address, reason);
  }
  return null;
}

async function settledListHandler(req: any, res: any): Promise<void> {
  // Agora Market API v1 rides in this function, see the v1
  // section at the bottom of this file. vercel.json rewrites
  // /api/v1/:path* here with ?v1=:path*, the site settled
  // list below keeps its POST contract unchanged.
  const rawUrl = typeof req.url === 'string' ? req.url : '';
  const qIndex = rawUrl.indexOf('?');
  const params = new URLSearchParams(qIndex >= 0 ? rawUrl.slice(qIndex + 1) : '');
  if (params.has('v1')) {
    await handleV1(req, res, params.get('v1') || '', params);
    return;
  }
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
  // Previous three epochs of all twelve house series, plus
  // the previous three epochs of every Tier series, all four
  // durations, from the daily Top 20 lock. At most 36 house
  // accounts and 480 Tier accounts, 516 in all. getMultipleAccounts
  // takes at most 100 addresses per call, so the scan runs in
  // batched calls, not one read per market. Three epochs back
  // is 90 minutes on 30m, 3 hours on 1h, 12 hours on 4h and
  // 3 days on 1d, and the list only shows the ten newest
  // closes, so the depth is plenty.
  const nowSecs = Math.floor(Date.now() / 1000);
  const wanted: { id: number; asset: string | null; label: string; address: string; tierBaseId?: number }[] = [];
  for (const def of SERIES) {
    const epoch = Math.floor(nowSecs / def.seconds);
    for (const creator of CREATORS) {
      for (let offset = 1; offset <= 3; offset += 1) {
        const id = def.baseId + epoch - offset;
        wanted.push({ id, asset: def.asset, label: def.label, address: marketPda(creator, id).toBase58() });
      }
    }
  }
  const tier = await readTierSeries();
  const tierDefs = tier ? tier.defs
    : Array.from({ length: TIER_SLOTS }, (_, i) => [
        ...TIER_SHORT_DURATIONS.map((d) => ({ baseId: TIER_SHORT_BASE + i * 3_000_000 + d.slot * 1_000_000, seconds: d.seconds, label: d.label })),
        { baseId: TIER_BASE + i * 1_000_000, seconds: TIER_SECONDS, label: '1d' },
      ]).flat();
  for (const def of tierDefs) {
    const epoch = Math.floor(nowSecs / def.seconds);
    for (const creator of CREATORS) {
      for (let offset = 1; offset <= 3; offset += 1) {
        const id = def.baseId + epoch - offset;
        wanted.push({ id, asset: null, label: def.label, address: marketPda(creator, id).toBase58(), tierBaseId: def.baseId });
      }
    }
  }
  const accounts: (any | null)[] = [];
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      for (let start = 0; start < wanted.length; start += 100) {
        const batch = wanted.slice(start, start + 100);
        const upstream = await fetch(HELIUS_DEVNET + key, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'getMultipleAccounts',
            params: [batch.map((w) => w.address), { encoding: 'base64' }],
          }),
          signal: controller.signal,
        });
        const body = await upstream.json();
        if (!upstream.ok || !body || !Array.isArray(body.result?.value)) {
          throw new Error('Helius getMultipleAccounts failed');
        }
        accounts.push(...body.result.value);
      }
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
    const entry = accounts[i] ?? null;
    if (!entry || !Array.isArray(entry.data) || typeof entry.data[0] !== 'string') continue;
    const decoded = decodeSettled(Buffer.from(entry.data[0], 'base64'));
    if (!decoded) continue;
    // A Tier market carries its asset in the source id stored
    // on the account. Fall back to the lock symbol for that
    // base id when a market has no source id, and skip the
    // market when neither names it, instead of showing a
    // market with a wrong asset.
    let asset = wanted[i].asset;
    if (asset === null) {
      if (decoded.sourceId) {
        asset = assetForSourceId(decoded.sourceId);
      } else if (typeof wanted[i].tierBaseId === 'number') {
        asset = tier?.symbolByBaseId.get(wanted[i].tierBaseId as number) ?? null;
      }
      if (!asset) continue;
    }
    settled.push({
      marketId: wanted[i].id,
      address: wanted[i].address,
      asset,
      label: wanted[i].label,
      thresholdUsd: decoded.thresholdUsd,
      closeTs: decoded.closeTs,
      resolvedPriceUsd: decoded.resolvedPriceUsd,
      winningSide: decoded.winningSide,
    });
  }
  settled.sort((a, b) => b.closeTs - a.closeTs || b.marketId - a.marketId);
  // Last ten settled means newest close first, fixed 12 Dec
  // 2026. Bet counts are worked out for every settled
  // candidate in the scan and only break ties inside the
  // same close time, so an older market with bets can never
  // outrank a fresher close. The list still caps at ten.
  const top = settled;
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
    betCount: null,
    stakedUsdc: null,
    settlementSignature: null,
  }));
  try {
    if (top.length > 0) {
      // Chunk the id list so the PostgREST URL stays bounded
      // however many settled candidates the scan found. Any
      // failed chunk leaves that record set null, never a
      // partial count presented as complete.
      const idChunks: string[] = [];
      for (let i = 0; i < top.length; i += 80) {
        idChunks.push(top.slice(i, i + 80).map((m) => m.marketId).join(','));
      }
      const fetchChunked = async (table: string, select: string): Promise<any[] | null> => {
        const results = await Promise.allSettled(
          idChunks.map((ids) => sb(
            `${table}?market_id=in.(${ids})&select=${select}&order=created_at.asc&limit=10000`,
          )),
        );
        const rows: any[] = [];
        for (const result of results) {
          if (result.status !== 'fulfilled' || !Array.isArray(result.value)) return null;
          rows.push(...result.value);
        }
        return rows;
      };
      const [singleRows, multiRows] = await Promise.all([
        fetchChunked('bets', 'market_id,side,locked_odds_milli,stake_usdc,created_at'),
        fetchChunked('multi_legs', 'market_id,multi_bet_id,side,locked_odds_milli,created_at'),
      ]);
      const rows = [
        ...(singleRows ?? []),
        ...(multiRows ?? []),
      ].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
      for (const row of rows) {
        const entry = markets.find((m) => m.marketId === row.market_id);
        if (!entry) continue;
        if (typeof row.locked_odds_milli !== 'number' || row.locked_odds_milli <= 0) continue;
        if (row.side === 1 && entry.yesOddsMilli === null) entry.yesOddsMilli = row.locked_odds_milli;
        if (row.side === 2 && entry.noOddsMilli === null) entry.noOddsMilli = row.locked_odds_milli;
      }
      // Bet count and staked total per market, Brody point 5,
      // 11 Dec 2026. Only shown when every record read worked,
      // so a Supabase failure leaves the figures out instead of
      // printing a false zero. A multi slip stake is counted
      // once for each market the slip touches.
      if (singleRows !== null && multiRows !== null) {
        const multiBetIds = [...new Set(
          multiRows.map((r: any) => r.multi_bet_id).filter((id: unknown) => typeof id === 'string' && id),
        )];
        const stakeByMultiBet = new Map<string, number>();
        let multiStakesOk = true;
        if (multiBetIds.length > 0) {
          try {
            const slipRows: any[] = [];
            for (let i = 0; i < multiBetIds.length; i += 80) {
              const chunk = await sb(
                `multi_bets?id=in.(${multiBetIds.slice(i, i + 80).join(',')})&select=id,stake_usdc&limit=10000`,
              );
              if (!Array.isArray(chunk)) throw new Error('multi stakes unreadable');
              slipRows.push(...chunk);
            }
            for (const slip of slipRows) {
              const stake = Number(slip.stake_usdc);
              if (typeof slip.id === 'string' && Number.isFinite(stake)) {
                stakeByMultiBet.set(slip.id, stake);
              }
            }
            if (stakeByMultiBet.size !== multiBetIds.length) multiStakesOk = false;
          } catch {
            multiStakesOk = false;
          }
        }
        if (multiStakesOk) {
          for (const entry of markets) {
            entry.betCount = 0;
            entry.stakedUsdc = 0;
          }
          for (const row of singleRows) {
            const entry = markets.find((m) => m.marketId === row.market_id);
            const stake = Number(row.stake_usdc);
            if (!entry || !Number.isFinite(stake)) continue;
            entry.betCount = (entry.betCount ?? 0) + 1;
            entry.stakedUsdc = (entry.stakedUsdc ?? 0) + stake;
          }
          const countedSlips = new Set<string>();
          for (const row of multiRows) {
            const entry = markets.find((m) => m.marketId === row.market_id);
            if (!entry || typeof row.multi_bet_id !== 'string') continue;
            const key = `${row.market_id}:${row.multi_bet_id}`;
            if (countedSlips.has(key)) continue;
            countedSlips.add(key);
            entry.betCount = (entry.betCount ?? 0) + 1;
            entry.stakedUsdc = (entry.stakedUsdc ?? 0) + (stakeByMultiBet.get(row.multi_bet_id) ?? 0);
          }
          for (const entry of markets) {
            if (entry.stakedUsdc !== null) {
              entry.stakedUsdc = Math.round(entry.stakedUsdc * 1_000_000) / 1_000_000;
            }
          }
        }
      }
    }
  } catch (e) {
    const reason = e instanceof Error ? e.message : 'unknown error';
    console.error('[Agora] settled odds failed', reason);
  }
  markets.sort((a, b) =>
    b.closeTs - a.closeTs ||
    Number((b.betCount ?? 0) > 0) - Number((a.betCount ?? 0) > 0) ||
    (b.stakedUsdc ?? 0) - (a.stakedUsdc ?? 0) ||
    b.marketId - a.marketId);
  const shown = markets.slice(0, 10);
  await Promise.all(shown.map(async (entry) => {
    entry.settlementSignature = await findSettlementSignature(key, entry.address, entry.closeTs);
  }));
  json(res, 200, { markets: shown });
}

// ------------------------------------------------------------------
// Agora Market API v1, 12 Dec 2026.
//
// Public read API for builders, documented in README.md under
// "Agora Market API". It lives inside this function because the
// Hobby plan allows 12 serverless functions and api/ already has
// 12: vercel.json rewrites /api/v1/:path* to
// /api/settled?v1=:path*, so no new function is created and the
// site settled list above is untouched.
//
//   GET  /api/v1                 endpoint index, no key needed
//   POST /api/v1/keys            free key for a signed wallet
//   GET  /api/v1/prices          top 20 crypto + top 20 stocks
//   GET  /api/v1/markets         Tier 1 markets, live odds
//   GET  /api/v1/markets/{id}    one Tier 1 market
//   GET  /api/v1/long-tail       Long Tail series legs, pools.
//        Public visibility only: a series shows for 24 hours
//        from its earliest leg creation, then it is gone
//        from this API even if a leg is open or unclaimed.
//        Legs carry createdTs, startPriceTs and
//        closePriceTs from the market account where set.
//   GET  /api/v1/long-tail/{id}  one series, or one leg by id,
//        inside the same 24 hour public window
//   GET  /api/v1/settled         settled Tier 1 results
//   GET  /api/v1/booking/{code}  booking code slip, live odds
//   POST /api/v1/long-tail/check token safety checks
//   GET  /api/v1/demo/{prices,markets,long-tail,settled}
//        fixed docs demo calls, no key, rate limited by caller
//
// Every route except the index, key issuance and the fixed docs
// demo calls needs the X-Agora-Key header. A key is free: sign the message
// "Agora API key\nWallet: <wallet>\nTime: <unix seconds>" with
// the wallet and POST it to /api/v1/keys. The key is
// agora_<wallet>.<hmac>, the hmac keyed with a server secret
// that never leaves this function, so verification needs no
// database row and a key can never be forged for another
// wallet. Keys are read only: nothing here moves money, the
// check endpoint only reports whether a token could open a
// series, creation still happens on the site with the recorder
// signature after the same checks.
//
// Rate limit is per key, in memory per instance: 120 requests
// a minute, 10 a minute on the check endpoint because each
// check spends CoinGecko quota. Responses carry
// X-RateLimit-Limit, X-RateLimit-Remaining and
// X-RateLimit-Reset. CoinGecko quota guard: live prices are
// cached 60 seconds here and market lists 15 seconds, so a
// burst of API calls is one upstream call, never one per
// caller. Errors are plain JSON, { ok: false, error, code },
// never a stack trace and never a key.
const V1_SITE_URL = process.env.AGORA_API_BASE || 'https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api';
const V1_TIER2_PROGRAM = 'AupCJcRQi26yVHebP2HnMxWxoyRMrvhuhUedRW4md3nL';
const V1_CG_KEY = process.env.COINGECKO_API_KEY;
const V1_CG_BASE = V1_CG_KEY
  ? 'https://pro-api.coingecko.com/api/v3'
  : 'https://api.coingecko.com/api/v3';
const V1_RPC = process.env.HELIUS_API_KEY
  ? `https://devnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`
  : 'https://api.devnet.solana.com';
const V1_DURATIONS = [
  { label: '30m', seconds: 1800 },
  { label: '1h', seconds: 3600 },
  { label: '4h', seconds: 14400 },
  { label: '1d', seconds: 86400 },
];

function v1Error(res: any, status: number, code: string, error: string): void {
  json(res, status, { ok: false, code, error });
}

// --- keys ---------------------------------------------------------
const V1_B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function v1Base58Decode(s: string): Uint8Array {
  let n = 0n;
  for (const ch of s) {
    const v = V1_B58.indexOf(ch);
    if (v < 0) throw new Error('bad base58');
    n = n * 58n + BigInt(v);
  }
  let leading = 0;
  for (const ch of s) {
    if (ch !== '1') break;
    leading += 1;
  }
  const body: number[] = [];
  while (n > 0n) {
    body.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  const out = new Uint8Array(leading + body.length);
  out.set(body, leading);
  return out;
}

function v1IsWallet(s: unknown): s is string {
  if (typeof s !== 'string') return false;
  try {
    return v1Base58Decode(s.trim()).length === 32;
  } catch {
    return false;
  }
}

async function v1KeyForWallet(wallet: string): Promise<string> {
  const secret = SERVICE_KEY || '';
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign(
    'HMAC', key, new TextEncoder().encode(`agora-api-key:${wallet}`),
  );
  const mac = Buffer.from(sig).toString('base64url').slice(0, 32);
  return `agora_${wallet}.${mac}`;
}

// Retired public test key. It was published for early API testing,
// is now stale, and must never authenticate again. Blocking by the
// wallet inside the key kills that one key only: personal keys for
// every other wallet keep working, and key issuance for this wallet
// is refused below so the same key cannot simply be minted again.
const V1_RETIRED_KEY_WALLETS = new Set([
  'BwWe3Awj3PF8wWmcrcbvCmnLxHpoVtPjKcDcivpbcPac',
]);

async function v1VerifyKey(header: unknown): Promise<string | null> {
  if (typeof header !== 'string') return null;
  const m = /^agora_([1-9A-HJ-NP-Za-km-z]{32,44})\.([A-Za-z0-9_-]{16,64})$/.exec(header.trim());
  if (!m || !v1IsWallet(m[1]) || V1_RETIRED_KEY_WALLETS.has(m[1])) return null;
  const expected = await v1KeyForWallet(m[1]);
  if (expected.length !== header.trim().length) return null;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) {
    diff |= expected.charCodeAt(i) ^ header.trim().charCodeAt(i);
  }
  return diff === 0 ? m[1] : null;
}

// --- rate limit and response cache --------------------------------
const v1Rate = new Map<string, { windowStart: number; count: number }>();
function v1RateLimit(res: any, bucket: string, limit: number): boolean {
  const now = Date.now();
  const entry = v1Rate.get(bucket);
  if (!entry || now - entry.windowStart >= 60_000) {
    v1Rate.set(bucket, { windowStart: now, count: 1 });
    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(limit - 1));
    res.setHeader('X-RateLimit-Reset', String(Math.floor((now + 60_000) / 1000)));
    return true;
  }
  entry.count += 1;
  res.setHeader('X-RateLimit-Limit', String(limit));
  res.setHeader('X-RateLimit-Remaining', String(Math.max(0, limit - entry.count)));
  res.setHeader('X-RateLimit-Reset', String(Math.floor((entry.windowStart + 60_000) / 1000)));
  if (entry.count > limit) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((entry.windowStart + 60_000 - now) / 1000))));
    v1Error(res, 429, 'rate_limited', 'Too many requests. Wait a moment and try again.');
    return false;
  }
  return true;
}

const v1Cache = new Map<string, { at: number; status: number; body: string }>();
function v1Cached(res: any, cacheKey: string, ttlMs: number): boolean {
  const hit = v1Cache.get(cacheKey);
  if (!hit || Date.now() - hit.at >= ttlMs) return false;
  res.setHeader('X-Agora-Cache', 'HIT');
  res.setHeader('content-type', 'application/json');
  res.status(hit.status).send(hit.body);
  return true;
}
function v1SendCached(res: any, cacheKey: string, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  if (status === 200) v1Cache.set(cacheKey, { at: Date.now(), status, body: text });
  res.setHeader('X-Agora-Cache', 'MISS');
  res.setHeader('content-type', 'application/json');
  res.status(status).send(text);
}

// --- chain reads ----------------------------------------------------
async function v1Accounts(addresses: string[]): Promise<(Buffer | null)[]> {
  const out: (Buffer | null)[] = [];
  for (let start = 0; start < addresses.length; start += 100) {
    const batch = addresses.slice(start, start + 100);
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15_000);
    try {
      const upstream = await fetch(V1_RPC, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts',
          params: [batch, { encoding: 'base64' }],
        }),
        signal: ctrl.signal,
      });
      const body: any = await upstream.json();
      if (!upstream.ok || !Array.isArray(body?.result?.value)) {
        throw new Error('Chain read failed');
      }
      for (const entry of body.result.value) {
        out.push(entry?.data?.[0] ? Buffer.from(entry.data[0], 'base64') : null);
      }
    } finally {
      clearTimeout(t);
    }
  }
  return out;
}

function v1PostedPricePda(asset: string): string {
  const source = new Uint8Array(32);
  source.set(new TextEncoder().encode(asset).slice(0, 32));
  return PublicKey.findProgramAddressSync(
    [Buffer.from('price'), source], PROGRAM_ID,
  )[0].toBase58();
}

function v1ConfigPda(): string {
  return PublicKey.findProgramAddressSync([Buffer.from('config')], PROGRAM_ID)[0].toBase58();
}

interface V1Config {
  skewMaxBps: number;
  skewScaleUsdc: number;
  sigmaFloorsBps: { btc: number; eth: number; sol: number; crypto: number; stock: number };
  maxSingleStakeUsdc: number | null;
  maxMultiStakeUsdc: number | null;
  maxPayoutUsdc: number | null;
}

function v1DecodeConfig(data: Buffer | null): V1Config {
  const fallback: V1Config = {
    skewMaxBps: 600, skewScaleUsdc: 200,
    sigmaFloorsBps: { btc: 120, eth: 150, sol: 450, crypto: 225, stock: 90 },
    maxSingleStakeUsdc: null, maxMultiStakeUsdc: null, maxPayoutUsdc: null,
  };
  if (!data || data.length < 121) return fallback;
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u16 = (off: number, fb: number) =>
    (data.length >= off + 2 ? d.getUint16(off, true) : 0) || fb;
  return {
    skewMaxBps: u16(114, 600),
    skewScaleUsdc: (data.length >= 120 ? d.getUint32(116, true) : 0) || 200,
    sigmaFloorsBps: {
      btc: u16(120, 120), eth: u16(122, 150), sol: u16(124, 450),
      crypto: u16(126, 225), stock: u16(128, 90),
    },
    maxPayoutUsdc: Number(d.getBigUint64(72, true)) / 1e6,
    maxSingleStakeUsdc: Number(d.getBigUint64(80, true)) / 1e6,
    maxMultiStakeUsdc: Number(d.getBigUint64(89, true)) / 1e6,
  };
}

// House odds, same formula as frontend/src/lib/houseOdds.ts and
// the program: lognormal probability from the posted price,
// soft liability skew from the aggregate book, 1.05 overround,
// odds clamped 1.01 to 50. Sigma is the stored market sigma or
// the asset class value, raised to the config floor.
function v1NormCdf(z: number): number {
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t
    - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x));
  return 0.5 * (1 + sign * erf);
}

function v1Sigma(sigmaBps: number, asset: string, isStock: boolean, config: V1Config): number {
  const base = sigmaBps >= 50 && sigmaBps <= 200
    ? sigmaBps / 10000
    : asset === 'BTC' ? 0.008
    : asset === 'ETH' ? 0.010
    : asset === 'SOL' ? 0.030
    : isStock ? 0.006 : 0.015;
  const floor = asset === 'BTC' ? config.sigmaFloorsBps.btc
    : asset === 'ETH' ? config.sigmaFloorsBps.eth
    : asset === 'SOL' ? config.sigmaFloorsBps.sol
    : isStock ? config.sigmaFloorsBps.stock : config.sigmaFloorsBps.crypto;
  return Math.max(base, floor / 10000);
}

function v1HouseOdds(input: {
  priceUsd: number; thresholdUsd: number; timeLeftSecs: number;
  aggYesUsdc: number; aggNoUsdc: number; sigma: number; config: V1Config;
}): { yesOdds: number; noOdds: number; yesProbability: number } {
  const tau = Math.max(input.timeLeftSecs, 30);
  const sigma = input.sigma * Math.sqrt(tau / 3600);
  const z = Math.log(input.priceUsd / input.thresholdUsd) / sigma;
  let yesProb = v1NormCdf(z);
  const total = input.aggYesUsdc + input.aggNoUsdc;
  if (total > 0 && input.config.skewMaxBps > 0) {
    const netShare = (input.aggYesUsdc - input.aggNoUsdc) / total;
    const scale = total / (total + input.config.skewScaleUsdc);
    yesProb += (input.config.skewMaxBps / 10000) * netShare * scale;
  }
  yesProb = Math.min(0.99, Math.max(0.01, yesProb));
  const clampOdds = (p: number) => Math.min(50, Math.max(1.01, 1 / p / 1.05));
  return {
    yesOdds: Math.round(clampOdds(yesProb) * 1000) / 1000,
    noOdds: Math.round(clampOdds(1 - yesProb) * 1000) / 1000,
    yesProbability: Math.round(yesProb * 10000) / 10000,
  };
}

// --- Top 20 lock and live prices ------------------------------------
interface V1Member { id: string; symbol: string; name: string; assetClass: string; index: number }

async function v1Members(): Promise<V1Member[]> {
  const date = lagosDate(0);
  const rows = await sb(
    `top20_locks?lock_date=eq.${date}&asset_class=in.(crypto,stocks)&select=asset_class,members`,
  );
  if (!Array.isArray(rows)) return [];
  const out: V1Member[] = [];
  for (const assetClass of ['crypto', 'stocks']) {
    const row = rows.find((r: any) => r.asset_class === assetClass);
    const members = Array.isArray(row?.members) ? row.members : [];
    members.forEach((m: any, i: number) => {
      if (typeof m?.symbol !== 'string' || typeof m?.id !== 'string') return;
      out.push({
        id: m.id,
        symbol: m.symbol.toUpperCase(),
        name: typeof m.name === 'string' ? m.name : m.symbol,
        assetClass,
        index: (assetClass === 'stocks' ? 20 : 0) + i,
      });
    });
  }
  return out;
}

async function v1CoinGecko(path: string): Promise<any | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (V1_CG_KEY) headers['x-cg-pro-api-key'] = V1_CG_KEY;
    const res = await fetch(`${V1_CG_BASE}${path}`, { headers, signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

// Live prices for the 40 locked assets, cached 60 seconds so
// API callers share one CoinGecko call per minute at most.
const v1PriceCache: { at: number; data: any | null } = { at: 0, data: null };
async function v1LivePrices(members: V1Member[]): Promise<Record<string, {
  priceUsd: number | null; change24hPercent: number | null; updatedAt: number | null;
}>> {
  const cacheKey = members.map((m) => m.id).join(',');
  if (v1PriceCache.data && v1PriceCache.data.key === cacheKey
    && Date.now() - v1PriceCache.at < 60_000) {
    return v1PriceCache.data.prices;
  }
  const out: Record<string, { priceUsd: number | null; change24hPercent: number | null; updatedAt: number | null }> = {};
  for (const m of members) out[m.symbol] = { priceUsd: null, change24hPercent: null, updatedAt: null };
  const crypto = members.filter((m) => m.assetClass === 'crypto');
  const stocks = members.filter((m) => m.assetClass === 'stocks');
  const [cryptoData, stockData] = await Promise.all([
    crypto.length
      ? v1CoinGecko(`/simple/price?ids=${encodeURIComponent(crypto.map((m) => m.id).join(','))}&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true`)
      : Promise.resolve(null),
    stocks.length
      ? v1CoinGecko('/rwas/markets?asset_type=stock&per_page=100')
      : Promise.resolve(null),
  ]);
  for (const m of crypto) {
    const entry = cryptoData?.[m.id];
    if (typeof entry?.usd === 'number' && entry.usd > 0) {
      out[m.symbol] = {
        priceUsd: entry.usd,
        change24hPercent: typeof entry.usd_24h_change === 'number' ? entry.usd_24h_change : null,
        updatedAt: typeof entry.last_updated_at === 'number' ? entry.last_updated_at : null,
      };
    }
  }
  if (Array.isArray(stockData)) {
    const bySymbol = new Map<string, any>();
    for (const item of stockData) {
      const symbol = typeof item?.symbol === 'string' ? item.symbol.toUpperCase() : '';
      if (symbol && !bySymbol.has(symbol)) bySymbol.set(symbol, item);
    }
    for (const m of stocks) {
      const item = bySymbol.get(m.symbol);
      const tmd = item?.tokenized_market_data ?? {};
      const price = typeof tmd.current_price === 'number' ? tmd.current_price
        : typeof item?.current_price === 'number' ? item.current_price : null;
      if (price && price > 0) {
        out[m.symbol] = {
          priceUsd: price,
          change24hPercent: typeof tmd.price_change_percentage_24h === 'number'
            ? tmd.price_change_percentage_24h : null,
          updatedAt: null,
        };
      }
    }
  }
  v1PriceCache.at = Date.now();
  v1PriceCache.data = { key: cacheKey, prices: out };
  return out;
}

// --- Tier 1 markets ---------------------------------------------------
interface V1SeriesDef {
  asset: string; assetClass: string; label: string; seconds: number; baseId: number;
}

function v1SeriesDefs(members: V1Member[]): V1SeriesDef[] {
  const defs: V1SeriesDef[] = [];
  for (const s of SERIES) {
    defs.push({ asset: s.asset, assetClass: 'crypto', label: s.label, seconds: s.seconds, baseId: s.baseId });
  }
  for (const m of members) {
    if (OLD_ASSETS.has(m.symbol)) continue;
    for (const d of TIER_SHORT_DURATIONS) {
      defs.push({
        asset: m.symbol, assetClass: m.assetClass, label: d.label, seconds: d.seconds,
        baseId: TIER_SHORT_BASE + m.index * 3_000_000 + d.slot * 1_000_000,
      });
    }
    defs.push({
      asset: m.symbol, assetClass: m.assetClass, label: '1d', seconds: TIER_SECONDS,
      baseId: TIER_BASE + m.index * 1_000_000,
    });
  }
  return defs;
}

function v1DecodeMarket(data: Buffer | null): any | null {
  if (!data || data.length < 306) return null;
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u64 = (off: number) => Number(d.getBigUint64(off, true));
  return {
    question: Buffer.from(data.subarray(40, 200)).toString('utf8').replace(/\0.*$/, '').trim(),
    thresholdUsd: u64(200) / 1e6,
    sourceId: Buffer.from(data.subarray(208, 240)).toString('utf8').replace(/\0+$/, '').trim(),
    closeTs: Number(d.getBigInt64(240, true)),
    totalYesUsdc: u64(264) / 1e6,
    totalNoUsdc: u64(272) / 1e6,
    status: data[288],
    winningSide: data[289],
    resolvedPriceUsd: Number(d.getBigInt64(290, true)) / 1e6,
    yesLiabilityUsdc: data.length >= 325 ? u64(317) / 1e6 : 0,
    noLiabilityUsdc: data.length >= 333 ? u64(325) / 1e6 : 0,
    sigmaBps: data.length >= 337 ? d.getUint32(333, true) : 0,
  };
}

function v1StatusName(status: number): string {
  return status === 1 ? 'resolved' : status === 2 ? 'void' : 'open';
}

// One market shaped for the API. Odds price from the posted
// on-chain price and the aggregate book, the same inputs the
// site slip reprices from, so API odds and site odds agree.
function v1ShapeMarket(args: {
  id: number; address: string; def: V1SeriesDef; chain: any | null;
  posted: { priceUsd: number; ageSecs: number } | null;
  aggYesUsdc: number; aggNoUsdc: number; config: V1Config; now: number;
}): any {
  const { def, chain, posted, now } = args;
  const base: any = {
    id: args.id,
    address: args.address,
    asset: def.asset,
    assetClass: def.assetClass,
    duration: def.label,
    durationSecs: def.seconds,
    question: chain?.question || null,
    thresholdUsd: chain ? chain.thresholdUsd : null,
    closeTs: chain ? chain.closeTs : null,
    status: chain ? v1StatusName(chain.status) : 'not_created',
    winningSide: chain && chain.status === 1 ? (chain.winningSide === 1 ? 'yes' : 'no') : null,
    resolvedPriceUsd: chain && chain.status === 1 ? chain.resolvedPriceUsd : null,
    priceUsd: posted ? posted.priceUsd : null,
    priceAgeSecs: posted ? posted.ageSecs : null,
    totalYesUsdc: chain ? chain.totalYesUsdc : null,
    totalNoUsdc: chain ? chain.totalNoUsdc : null,
    yesOdds: null,
    noOdds: null,
    yesProbability: null,
  };
  if (!chain) return base;
  // Identity guard: a slot created under yesterday's lock can
  // carry another asset. The site shows that row as opening
  // next round with no odds, the API says the same, so nobody
  // prices a bet on the wrong asset's market.
  const onChainAsset = chain.sourceId ? assetForSourceId(chain.sourceId) : def.asset;
  if (onChainAsset !== def.asset) {
    base.status = 'next_round';
    base.onChainAsset = onChainAsset;
    base.question = null;
    return base;
  }
  if (chain.status === 0 && chain.closeTs > now && posted && posted.priceUsd > 0
    && chain.thresholdUsd > 0) {
    const odds = v1HouseOdds({
      priceUsd: posted.priceUsd,
      thresholdUsd: chain.thresholdUsd,
      timeLeftSecs: chain.closeTs - now,
      aggYesUsdc: args.aggYesUsdc,
      aggNoUsdc: args.aggNoUsdc,
      sigma: v1Sigma(chain.sigmaBps, def.asset, def.assetClass === 'stocks', args.config),
      config: args.config,
    });
    base.yesOdds = odds.yesOdds;
    base.noOdds = odds.noOdds;
    base.yesProbability = odds.yesProbability;
  }
  return base;
}

async function v1LoadTier1(): Promise<{
  members: V1Member[]; defs: V1SeriesDef[]; markets: any[]; config: V1Config; now: number;
}> {
  const now = Math.floor(Date.now() / 1000);
  const members = await v1Members();
  const defs = v1SeriesDefs(members);
  const wanted = defs.map((def) => {
    const id = def.baseId + Math.floor(now / def.seconds);
    return { def, id, address: marketPda(CREATORS[0], id).toBase58() };
  });
  const assets = [...new Set(defs.map((d) => d.asset))];
  const [accounts, postedAccounts, configAccounts] = await Promise.all([
    v1Accounts(wanted.map((w) => w.address)),
    v1Accounts(assets.map((a) => v1PostedPricePda(a))),
    v1Accounts([v1ConfigPda()]),
  ]);
  const config = v1DecodeConfig(configAccounts[0]);
  const postedByAsset = new Map<string, { priceUsd: number; ageSecs: number } | null>();
  assets.forEach((asset, i) => {
    const data = postedAccounts[i];
    if (!data || data.length < 64) {
      postedByAsset.set(asset, null);
      return;
    }
    const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
    postedByAsset.set(asset, {
      priceUsd: Number(d.getBigInt64(40, true)) / 1e6,
      ageSecs: now - Number(d.getBigInt64(48, true)),
    });
  });
  const chains = accounts.map((a) => v1DecodeMarket(a));
  // Aggregate book per asset across its open durations, the
  // skew input, same rule as the site and the program.
  const agg = new Map<string, { yes: number; no: number }>();
  wanted.forEach((w, i) => {
    const chain = chains[i];
    if (!chain || chain.status !== 0 || chain.closeTs <= now) return;
    const entry = agg.get(w.def.asset) ?? { yes: 0, no: 0 };
    entry.yes += chain.yesLiabilityUsdc;
    entry.no += chain.noLiabilityUsdc;
    agg.set(w.def.asset, entry);
  });
  const markets = wanted.map((w, i) => v1ShapeMarket({
    id: w.id, address: w.address, def: w.def, chain: chains[i],
    posted: postedByAsset.get(w.def.asset) ?? null,
    aggYesUsdc: agg.get(w.def.asset)?.yes ?? 0,
    aggNoUsdc: agg.get(w.def.asset)?.no ?? 0,
    config, now,
  }));
  return { members, defs, markets, config, now };
}

// --- Long Tail --------------------------------------------------------
const V1_T2_SELECT =
  'market_id,market_address,token_mint,coingecko_id,token_name,token_symbol,token_image,' +
  'creator_wallet,threshold_usd,close_ts,status,winner_side,close_price_usd,create_tx,created_at,' +
  'series_id,duration_secs';
const V1_T2_HIDDEN = new Set(['7bYqEERuskuZghFRkEX4uo8wk6a3fwLUSvNtmC74Kuzo']);

// Market account 220 bytes. Reserved starts at 188:
// reserved[0..8] is start_price_ts i64, the exact timestamp
// of the starting price, and reserved[8..16] is
// close_price_ts i64, the exact timestamp of the settlement
// price stamped at close. Zero on legacy markets.
function v1DecodeTier2(data: Buffer | null): any | null {
  if (!data || data.length < 220) return null;
  if (data.subarray(0, 7).toString('utf8') !== 'AGT2MKT') return null;
  const u64 = (off: number) => Number(data.readBigUInt64LE(off));
  return {
    startPriceUsd: u64(104) / 1e6,
    closePriceUsd: u64(112) / 1e6,
    createdTs: Number(data.readBigInt64LE(120)),
    closeTs: Number(data.readBigInt64LE(128)),
    startPriceTs: Number(data.readBigInt64LE(188)),
    closePriceTs: Number(data.readBigInt64LE(196)),
    yesPoolUsdc: u64(144) / 1e6,
    noPoolUsdc: u64(152) / 1e6,
    seedUsdc: u64(136) / 1e6,
    distributableUsdc: u64(160) / 1e6,
    sellResidualUsdc: Number(data.readBigInt64LE(204)) / 1e6,
    marketId: u64(176),
    status: data[184],
    winningSide: data[185],
  };
}

function v1DurationLabel(secs: number | null): string | null {
  const found = V1_DURATIONS.find((d) => d.seconds === secs);
  return found ? found.label : null;
}

const V1_T2_PUBLIC_VISIBILITY_SECS = 24 * 3600;

async function v1LongTailRows(): Promise<any[]> {
  const now = Math.floor(Date.now() / 1000);
  const visibilityStartIso = new Date(
    (now - V1_T2_PUBLIC_VISIBILITY_SECS) * 1000,
  ).toISOString();
  // Candidates are a superset of the public set: open legs,
  // legs closed in the last 7 days, and anything recorded
  // inside the visibility window (a leg voided early, before
  // its close time). The 24 hour rule runs after shaping,
  // on the earliest leg creation in each series.
  const [live, recent, recorded] = await Promise.all([
    sb(`user_markets?status=eq.open&close_ts=gt.${now}&select=${V1_T2_SELECT}&order=close_ts.asc&limit=200`),
    sb(`user_markets?close_ts=lte.${now}&close_ts=gt.${now - 7 * 24 * 3600}&select=${V1_T2_SELECT}&order=close_ts.desc&limit=200`),
    sb(`user_markets?created_at=gte.${encodeURIComponent(visibilityStartIso)}&select=${V1_T2_SELECT}&order=created_at.desc&limit=1000`),
  ]);
  const seen = new Set<string>();
  const rows: any[] = [];
  for (const row of [
    ...(Array.isArray(live) ? live : []),
    ...(Array.isArray(recent) ? recent : []),
    ...(Array.isArray(recorded) ? recorded : []),
  ]) {
    if (!row?.market_address || V1_T2_HIDDEN.has(row.market_address)) continue;
    if (seen.has(row.market_address)) continue;
    seen.add(row.market_address);
    rows.push(row);
  }
  return rows;
}

// Public visibility: a series shows only for 24 hours from
// its earliest leg creation (chain createdTs, falling back
// to the recorded created_at in the shaped leg). After that
// every leg is gone from the public API, open or closed,
// claimed or not. Closed legs inside the window stay.
function v1VisibleLongTailLegs(legs: any[], now: number): any[] {
  const earliestBySeries = new Map<string, number>();
  for (const leg of legs) {
    if (leg.createdTs === null || leg.createdTs === undefined) continue;
    const key = leg.seriesId || `legacy:${leg.address}`;
    const known = earliestBySeries.get(key);
    if (known === undefined || leg.createdTs < known) earliestBySeries.set(key, leg.createdTs);
  }
  return legs.filter((leg) => {
    const earliest = earliestBySeries.get(leg.seriesId || `legacy:${leg.address}`);
    return earliest !== undefined && now < earliest + V1_T2_PUBLIC_VISIBILITY_SECS;
  });
}

async function v1ShapeLongTail(rows: any[]): Promise<any[]> {
  if (rows.length === 0) return [];
  const accounts = await v1Accounts(rows.map((r: any) => r.market_address));
  const ids = [...new Set(rows.map((r: any) => r.coingecko_id).filter(Boolean))];
  const priceData = ids.length
    ? await v1CoinGecko(`/simple/price?ids=${encodeURIComponent(ids.join(','))}&vs_currencies=usd&include_last_updated_at=true`)
    : null;
  return rows.map((row: any, i: number) => {
    const chain = v1DecodeTier2(accounts[i]);
    const yesPool = chain ? chain.yesPoolUsdc : null;
    const noPool = chain ? chain.noPoolUsdc : null;
    const pool = yesPool !== null && noPool !== null ? yesPool + noPool : null;
    const shareCents = (side: number | null) =>
      side !== null && pool !== null && pool > 0 ? Math.round((side / pool) * 100) : null;
    // Legacy rows carry no duration_secs, backfill from the
    // recorded creation time to close, snapped to a known leg
    // length, same rule as api/tier2.ts.
    let durationSecs = row.duration_secs === null || row.duration_secs === undefined
      ? null : Number(row.duration_secs);
    if (durationSecs === null && row.created_at) {
      const raw = Number(row.close_ts) - Math.floor(Date.parse(row.created_at) / 1000);
      const nearest = V1_DURATIONS.map((d) => d.seconds)
        .reduce((a, b) => (Math.abs(b - raw) < Math.abs(a - raw) ? b : a));
      durationSecs = Math.abs(nearest - raw) <= 900 ? nearest : raw > 0 ? raw : null;
    }
    const live = priceData?.[row.coingecko_id];
    return {
      id: row.market_id === null || row.market_id === undefined ? null : Number(row.market_id),
      seriesId: row.series_id ? String(row.series_id) : null,
      address: row.market_address,
      mint: row.token_mint,
      coingeckoId: row.coingecko_id,
      name: row.token_name || null,
      symbol: row.token_symbol || null,
      image: row.token_image || null,
      creator: row.creator_wallet,
      duration: v1DurationLabel(durationSecs),
      durationSecs,
      startPriceUsd: row.threshold_usd === null ? null : Number(row.threshold_usd),
      priceUsd: typeof live?.usd === 'number' && live.usd > 0 ? live.usd : null,
      priceUpdatedAt: typeof live?.last_updated_at === 'number' ? live.last_updated_at : null,
      closeTs: chain ? chain.closeTs : Number(row.close_ts),
      createdAt: row.created_at || null,
      createdTs: chain && chain.createdTs > 0
        ? chain.createdTs
        : row.created_at
          ? Math.floor(Date.parse(row.created_at) / 1000)
          : null,
      startPriceTs: chain && chain.startPriceTs > 0 ? chain.startPriceTs : null,
      closePriceTs: chain && chain.closePriceTs > 0 ? chain.closePriceTs : null,
      status: chain ? v1StatusName(chain.status) : row.status,
      winningSide: chain && chain.status === 1
        ? (chain.winningSide === 1 ? 'yes' : 'no')
        : row.winner_side === null || row.winner_side === undefined
          ? null : Number(row.winner_side) === 1 ? 'yes' : 'no',
      closePriceUsd: chain && chain.status === 1
        ? chain.closePriceUsd
        : row.close_price_usd === null || row.close_price_usd === undefined
          ? null : Number(row.close_price_usd),
      yesPoolUsdc: yesPool,
      noPoolUsdc: noPool,
      poolUsdc: pool,
      // Actual money pool after sells: stake totals plus the
      // tracked sell residual. Payout maths uses this.
      effectivePoolUsdc: pool !== null && chain ? pool + chain.sellResidualUsdc : null,
      sellResidualUsdc: chain ? chain.sellResidualUsdc : null,
      distributableUsdc: chain ? chain.distributableUsdc : null,
      // Pool split percent per side, not a sell price. A sell
      // is priced from live win chance and can differ. The
      // cent fields keep the same percent value for older
      // readers, they are not live sell prices.
      yesPoolPercent: shareCents(yesPool),
      noPoolPercent: shareCents(noPool),
      yesShareCents: shareCents(yesPool),
      noShareCents: shareCents(noPool),
    };
  });
}

function v1GroupSeries(legs: any[]): any[] {
  const groups = new Map<string, any[]>();
  for (const leg of legs) {
    const key = leg.seriesId || `legacy:${leg.address}`;
    const group = groups.get(key) ?? [];
    group.push(leg);
    groups.set(key, group);
  }
  return [...groups.entries()].map(([key, group]) => {
    const first = group[0];
    const order = (leg: any) => V1_DURATIONS.findIndex((d) => d.seconds === leg.durationSecs);
    const sorted = [...group].sort((a, b) => order(a) - order(b));
    const createdValues = group
      .map((leg) => leg.createdTs)
      .filter((ts) => typeof ts === 'number' && ts > 0);
    const createdTs = createdValues.length ? Math.min(...createdValues) : null;
    return {
      seriesId: first.seriesId,
      mint: first.mint,
      coingeckoId: first.coingeckoId,
      name: first.name,
      symbol: first.symbol,
      image: first.image,
      creator: first.creator,
      startPriceUsd: first.startPriceUsd,
      startPriceTs: first.startPriceTs ?? null,
      priceUsd: first.priceUsd,
      createdTs,
      visibleUntilTs: createdTs === null
        ? null
        : createdTs + V1_T2_PUBLIC_VISIBILITY_SECS,
      legs: sorted,
      key,
    };
  }).map(({ key, ...series }) => series);
}

// --- internal site endpoints, reshaped --------------------------------
async function v1Internal(path: string, init?: any): Promise<any | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20_000);
  try {
    const res = await fetch(`${V1_SITE_URL}${path}`, { ...init, signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

// --- v1 router ----------------------------------------------------------
async function v1HandleKeys(req: any, res: any): Promise<void> {
  if (req.method !== 'POST') {
    v1Error(res, 405, 'method_not_allowed', 'POST only');
    return;
  }
  if (!v1RateLimit(res, `keys:${req.headers?.['x-forwarded-for'] || 'anon'}`, 10)) return;
  let body: any = {};
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
  } catch {
    body = {};
  }
  const wallet = typeof body.wallet === 'string' ? body.wallet.trim() : '';
  const message = typeof body.message === 'string' ? body.message : '';
  const signature = typeof body.signature === 'string' ? body.signature : '';
  if (!v1IsWallet(wallet) || !message || !signature) {
    v1Error(res, 400, 'bad_request',
      'Send wallet, message and signature. Message format: "Agora API key\\nWallet: <wallet>\\nTime: <unix seconds>", signed by the wallet, signature base64.');
    return;
  }
  const parts = message.split('\n');
  const timeSecs = parts.length === 3 ? Number(parts[2].replace('Time: ', '')) : NaN;
  if (parts[0] !== 'Agora API key' || parts[1] !== `Wallet: ${wallet}`
    || !Number.isFinite(timeSecs)
    || message !== `Agora API key\nWallet: ${wallet}\nTime: ${timeSecs}`) {
    v1Error(res, 400, 'bad_message',
      'Message must be exactly "Agora API key\\nWallet: <wallet>\\nTime: <unix seconds>".');
    return;
  }
  if (V1_RETIRED_KEY_WALLETS.has(wallet)) {
    v1Error(res, 401, 'key_retired',
      'That public test key has been retired and no longer works. Sign with your own wallet to get a personal key.');
    return;
  }
  if (Math.abs(Math.floor(Date.now() / 1000) - timeSecs) > 600) {
    v1Error(res, 400, 'message_expired', 'That signed message is too old. Sign a fresh one.');
    return;
  }
  try {
    const sigBytes = Uint8Array.from(Buffer.from(signature, 'base64'));
    if (sigBytes.length !== 64) throw new Error('bad signature');
    const key = await crypto.subtle.importKey(
      'raw', v1Base58Decode(wallet) as BufferSource, { name: 'Ed25519' }, false, ['verify'],
    );
    const ok = await crypto.subtle.verify(
      'Ed25519', key, sigBytes, new TextEncoder().encode(message),
    );
    if (!ok) throw new Error('bad signature');
  } catch {
    v1Error(res, 401, 'bad_signature', 'Signature does not match this wallet.');
    return;
  }
  json(res, 200, {
    ok: true,
    wallet,
    apiKey: await v1KeyForWallet(wallet),
    header: 'X-Agora-Key',
    rateLimit: '120 requests a minute, 10 a minute on POST /api/v1/long-tail/check',
  });
}

async function handleV1(req: any, res: any, path: string, params: URLSearchParams): Promise<void> {
  const segments = path.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
  let route = segments.join('/');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, x-agora-key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') {
    res.status(204).send('');
    return;
  }
  if (route === '' || route === 'docs') {
    json(res, 200, {
      ok: true,
      name: 'Agora Market API',
      version: 'v1',
      docs: 'https://agora-alpha-nine.vercel.app/docs#api',
      auth: 'Send X-Agora-Key on every route except this index, POST /api/v1/keys and the fixed docs demo calls. Keys are free and personal: sign a wallet message, see the docs. The old public test key is retired and no longer works.',
      endpoints: [
        'POST /api/v1/keys',
        'GET /api/v1/prices',
        'GET /api/v1/markets?asset_class=stocks|crypto&asset=NVDA&duration=30m|1h|4h|1d',
        'GET /api/v1/markets/{id}',
        'GET /api/v1/long-tail?status=open|closed (public for 24 hours from creation, legs carry createdTs, startPriceTs, closePriceTs)',
        'GET /api/v1/long-tail/{id or leg id}',
        'GET /api/v1/settled',
        'GET /api/v1/booking/{code}',
        'POST /api/v1/long-tail/check { mint, creator? }',
      ],
      data: 'Data by CoinGecko API. Markets and pools are read from Solana devnet.',
    });
    return;
  }
  if (route === 'keys') {
    await v1HandleKeys(req, res);
    return;
  }
  // Docs demo proxy: four fixed read calls so the browser try
  // buttons work without embedding any API key in the page. The
  // route and its filters are fixed here, caller supplied query
  // values are ignored, and the bucket is the caller address.
  const demoRoutes: Record<string, string> = {
    'demo/prices': 'prices',
    'demo/markets': 'markets',
    'demo/long-tail': 'long-tail',
    'demo/settled': 'settled',
  };
  const isDemo = req.method === 'GET' && route in demoRoutes;
  let wallet: string | null = null;
  if (isDemo) {
    if (!v1RateLimit(res, `demo:${req.headers?.['x-forwarded-for'] || 'anon'}`, 30)) return;
    route = demoRoutes[route];
    params.delete('asset_class'); params.delete('asset'); params.delete('duration');
    params.delete('status');
    if (route === 'markets') {
      params.set('asset_class', 'stocks'); params.set('duration', '30m');
    }
    if (route === 'long-tail') params.set('status', 'open');
    wallet = 'docs-demo';
  } else {
    wallet = await v1VerifyKey(req.headers?.['x-agora-key']);
    if (!wallet) {
      v1Error(res, 401, 'missing_or_bad_key',
        'Send a valid X-Agora-Key header. Keys are free: POST /api/v1/keys with a signed wallet message, see the docs. The old public test key is retired and no longer works.');
      return;
    }
    const isCheck = route === 'long-tail/check';
    if (!v1RateLimit(res, `${isCheck ? 'check' : 'v1'}:${wallet}`, isCheck ? 10 : 120)) return;
  }

  try {
    if (route === 'prices' && req.method === 'GET') {
      const cacheKey = 'v1:prices';
      if (v1Cached(res, cacheKey, 30_000)) return;
      const members = await v1Members();
      if (members.length === 0) {
        v1Error(res, 503, 'unavailable', 'Prices are unavailable right now. Try again in a moment.');
        return;
      }
      const prices = await v1LivePrices(members);
      v1SendCached(res, cacheKey, 200, {
        ok: true,
        lockDate: lagosDate(0),
        prices: members.map((m) => ({
          asset: m.symbol, name: m.name, assetClass: m.assetClass,
          coingeckoId: m.id, ...prices[m.symbol],
        })),
        data: 'Data by CoinGecko API.',
      });
      return;
    }

    if (route === 'markets' && req.method === 'GET') {
      const assetClass = params.get('asset_class');
      const asset = params.get('asset')?.toUpperCase();
      const duration = params.get('duration');
      if (assetClass && assetClass !== 'crypto' && assetClass !== 'stocks') {
        v1Error(res, 400, 'bad_request', 'asset_class must be crypto or stocks.');
        return;
      }
      if (duration && !V1_DURATIONS.some((d) => d.label === duration)) {
        v1Error(res, 400, 'bad_request', 'duration must be 30m, 1h, 4h or 1d.');
        return;
      }
      const cacheKey = `v1:markets:${assetClass || ''}:${asset || ''}:${duration || ''}`;
      if (v1Cached(res, cacheKey, 15_000)) return;
      const { markets, config } = await v1LoadTier1();
      const filtered = markets.filter((m) =>
        (!assetClass || m.assetClass === assetClass)
        && (!asset || m.asset === asset)
        && (!duration || m.duration === duration));
      v1SendCached(res, cacheKey, 200, {
        ok: true,
        count: filtered.length,
        limits: {
          maxSingleStakeUsdc: config.maxSingleStakeUsdc,
          maxMultiStakeUsdc: config.maxMultiStakeUsdc,
          maxPayoutUsdc: config.maxPayoutUsdc,
        },
        markets: filtered,
        data: 'Data by CoinGecko API. Odds price from the posted on-chain price, the same inputs the site slip uses, and lock only when a bet is placed.',
      });
      return;
    }

    if (segments[0] === 'markets' && segments.length === 2 && req.method === 'GET') {
      const id = Number(segments[1]);
      if (!Number.isInteger(id) || id <= 0) {
        v1Error(res, 400, 'bad_request', 'Market id must be a positive whole number.');
        return;
      }
      const { markets } = await v1LoadTier1();
      const current = markets.find((m) => m.id === id);
      if (current) {
        json(res, 200, { ok: true, market: current });
        return;
      }
      // Not a current epoch market: read the account directly so
      // a settled or older market still answers, asset from the
      // source id stored on chain, never guessed from the id.
      const address = marketPda(CREATORS[0], id).toBase58();
      const [account, configAccount] = await v1Accounts([address, v1ConfigPda()]);
      const chain = v1DecodeMarket(account);
      if (!chain) {
        v1Error(res, 404, 'not_found', 'That market was not found.');
        return;
      }
      const asset = chain.sourceId ? assetForSourceId(chain.sourceId) : 'SOL';
      const members = await v1Members().catch(() => [] as V1Member[]);
      const member = members.find((m) => m.symbol === asset);
      const durationSecs = V1_DURATIONS
        .map((d) => d.seconds)
        .find((secs) => chain.closeTs % secs === 0) ?? null;
      const def: V1SeriesDef = {
        asset,
        assetClass: member?.assetClass ?? 'crypto',
        label: v1DurationLabel(durationSecs) ?? '',
        seconds: durationSecs ?? 0,
        baseId: 0,
      };
      const [postedAccount] = await v1Accounts([v1PostedPricePda(asset)]);
      let posted: { priceUsd: number; ageSecs: number } | null = null;
      if (postedAccount && postedAccount.length >= 64) {
        const d = new DataView(postedAccount.buffer, postedAccount.byteOffset, postedAccount.byteLength);
        posted = {
          priceUsd: Number(d.getBigInt64(40, true)) / 1e6,
          ageSecs: Math.floor(Date.now() / 1000) - Number(d.getBigInt64(48, true)),
        };
      }
      json(res, 200, {
        ok: true,
        market: v1ShapeMarket({
          id, address, def, chain, posted,
          aggYesUsdc: chain.yesLiabilityUsdc, aggNoUsdc: chain.noLiabilityUsdc,
          config: v1DecodeConfig(configAccount),
          now: Math.floor(Date.now() / 1000),
        }),
      });
      return;
    }

    if (route === 'long-tail' && req.method === 'GET') {
      const status = params.get('status');
      if (status && status !== 'open' && status !== 'closed') {
        v1Error(res, 400, 'bad_request', 'status must be open or closed.');
        return;
      }
      const cacheKey = `v1:long-tail:${status || ''}`;
      if (v1Cached(res, cacheKey, 15_000)) return;
      const now = Math.floor(Date.now() / 1000);
      const legs = v1VisibleLongTailLegs(
        await v1ShapeLongTail(await v1LongTailRows()),
        now,
      );
      const filtered = legs.filter((leg) =>
        !status || (status === 'open'
          ? leg.status === 'open' && leg.closeTs > now
          : leg.closeTs <= now));
      const grouped = v1GroupSeries(filtered);
      v1SendCached(res, cacheKey, 200, {
        ok: true,
        count: filtered.length,
        // markets is the current label, series stays as a
        // compatibility alias with the same value.
        markets: grouped,
        series: grouped,
        data: 'Data by CoinGecko API. Markets are public for 24 hours from the earliest leg creation, then they leave this API even if a leg is open or unclaimed, claims stay in the profile. Legs close at UTC calendar boundaries for their nominal duration and carry createdTs, startPriceTs and closePriceTs. Share cent prices move until each leg closes, the payout is never a fixed amount.',
      });
      return;
    }

    if (segments[0] === 'long-tail' && segments.length === 2 && req.method === 'GET') {
      const wanted = segments[1];
      const legs = v1VisibleLongTailLegs(
        await v1ShapeLongTail(await v1LongTailRows()),
        Math.floor(Date.now() / 1000),
      );
      const series = v1GroupSeries(legs).find((s) =>
        s.seriesId === wanted || s.legs.some((leg: any) => String(leg.id) === wanted));
      if (!series) {
        v1Error(res, 404, 'not_found', 'Those Long Tail markets were not found.');
        return;
      }
      json(res, 200, { ok: true, markets: series, series });
      return;
    }

    if (route === 'long-tail/check' && req.method === 'POST') {
      let body: any = {};
      try {
        body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
      } catch {
        body = {};
      }
      const mint = typeof body.mint === 'string' ? body.mint.trim() : '';
      if (!mint) {
        v1Error(res, 400, 'bad_request', 'Send { mint } with the Solana token contract address, creator is optional.');
        return;
      }
      const result = await v1Internal('/api/tier2?action=check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mint, creator: body.creator }),
      });
      if (!result) {
        v1Error(res, 502, 'unavailable', 'Could not check this token right now. Try again in a moment.');
        return;
      }
      json(res, 200, result);
      return;
    }

    if (route === 'settled' && req.method === 'GET') {
      const cacheKey = 'v1:settled';
      if (v1Cached(res, cacheKey, 30_000)) return;
      const result = await v1Internal('/api/settled', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (!result || !Array.isArray(result.markets)) {
        v1Error(res, 502, 'unavailable', 'Settled results are unavailable right now. Try again in a moment.');
        return;
      }
      v1SendCached(res, cacheKey, 200, {
        ok: true,
        count: result.markets.length,
        markets: result.markets.map((m: any) => ({
          id: m.marketId,
          address: m.address,
          asset: m.asset,
          duration: m.label,
          thresholdUsd: m.thresholdUsd,
          closeTs: m.closeTs,
          resolvedPriceUsd: m.resolvedPriceUsd,
          winningSide: m.winningSide === 1 ? 'yes' : 'no',
          winningOdds: (m.winningSide === 1 ? m.yesOddsMilli : m.noOddsMilli)
            ? (m.winningSide === 1 ? m.yesOddsMilli : m.noOddsMilli) / 1000 : null,
          betCount: m.betCount,
          stakedUsdc: m.stakedUsdc,
          settlementSignature: m.settlementSignature ?? null,
        })),
      });
      return;
    }

    if (segments[0] === 'booking' && segments.length === 2 && req.method === 'GET') {
      const code = segments[1].toUpperCase();
      if (!/^[A-Z0-9]{6,10}$/.test(code)) {
        v1Error(res, 400, 'bad_request', 'Booking code must be 6 to 10 letters and numbers.');
        return;
      }
      const result = await v1Internal('/api/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'resolve', code }),
      });
      const share = result?.share;
      if (!share) {
        v1Error(res, 404, 'not_found', 'That booking code was not found.');
        return;
      }
      const { markets } = await v1LoadTier1();
      const byAddress = new Map(markets.map((m) => [m.address, m]));
      const byId = new Map(markets.map((m) => [m.id, m]));
      const now = Math.floor(Date.now() / 1000);
      const rawLegs = Array.isArray(share.legs) ? share.legs : [];
      // Finished legs are read from chain directly: the current
      // epoch list no longer holds them, and the result must
      // say won or lost, not waiting, once settlement lands.
      const legAccounts = await v1Accounts(rawLegs.map((leg: any) => leg.market_address));
      const legs = rawLegs.map((leg: any, i: number) => {
        const live = byAddress.get(leg.market_address) ?? byId.get(Number(leg.market_id));
        const chain = v1DecodeMarket(legAccounts[i]);
        const finished = leg.close_ts <= now || (live && live.status === 'resolved')
          || (chain && chain.status !== 0);
        const liveOdds = !finished && live
          ? (leg.side === 1 ? live.yesOdds : live.noOdds) : null;
        const side = leg.side === 1 ? 'yes' : 'no';
        return {
          marketId: Number(leg.market_id),
          address: leg.market_address,
          asset: leg.asset,
          duration: leg.series || live?.duration || null,
          side,
          thresholdUsd: Number(leg.threshold_usd),
          closeTs: Number(leg.close_ts),
          lockedOdds: leg.locked_odds_milli ? Number(leg.locked_odds_milli) / 1000 : null,
          liveOdds,
          finished,
          result: chain && chain.status === 1
            ? ((chain.winningSide === 1 ? 'yes' : 'no') === side ? 'won' : 'lost')
            : chain && chain.status === 2 ? 'cancelled'
            : finished ? 'waiting_for_result' : null,
        };
      });
      const openLegs = legs.filter((leg: any) => !leg.finished && leg.liveOdds);
      const liveTotalOdds = openLegs.length
        ? Math.round(openLegs.reduce((acc: number, leg: any) => acc * leg.liveOdds, 1) * 1000) / 1000
        : null;
      json(res, 200, {
        ok: true,
        booking: {
          code: share.code,
          link: share.link,
          stakeUsdc: Number(share.stake_usdc),
          lockedTotalOdds: share.combined_odds_milli
            ? Number(share.combined_odds_milli) / 1000 : null,
          liveTotalOdds,
          cappedPayoutUsdc: share.capped_payout_usdc ?? null,
          expired: share.expired === true,
          copiedCount: share.copied_count ?? null,
          legs,
        },
        note: 'Live odds update until a bet is placed, finished legs are marked and left out of the live total. Locked odds belong to the original slip.',
      });
      return;
    }

    v1Error(res, 404, 'not_found',
      'That endpoint does not exist. GET /api/v1 lists every endpoint.');
  } catch (e) {
    const reason = e instanceof Error ? e.message : 'unknown error';
    console.error('[Agora] market api v1 failed', route, reason);
    v1Error(res, 502, 'unavailable', 'The Agora Market API is unavailable right now. Try again in a moment.');
  }
}
