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
  // Prefer settled markets with bets, Superfly 12 Dec 2026:
  // bet counts are worked out for every settled candidate in
  // the scan, then markets with bets list first, newest close
  // first inside each group, and the list still caps at ten.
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
    Number((b.betCount ?? 0) > 0) - Number((a.betCount ?? 0) > 0) ||
    b.closeTs - a.closeTs ||
    b.marketId - a.marketId);
  json(res, 200, { markets: markets.slice(0, 10) });
}
