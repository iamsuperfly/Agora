// Supabase Edge Function route for Agora multi bets, backed by Supabase.
// One row per slip in multi_bets, one row per leg in multi_legs.
// The browser never talks to Supabase directly. It calls /api/multi
// on the same site, and this function talks to Supabase with the
// service role key, server side only, using the Supabase Edge Function secrets
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (no VITE_ prefix, so
// they never land in the browser bundle). The keys are never
// returned, never logged, and never appear in any response.
//
// Row Level Security is closed by default: multi_bets and
// multi_legs have no policies at all, so only this function, with
// the service role key, can read or write them. A caller proves
// they own a wallet by sending a session token, issued at
// sign-in and valid 30 days, or by signing a short message with
// it, and this function checks the token or the ed25519
// signature server side before returning or saving anything for
// that wallet. A caller can only ever see or save their own slips.
//
// Actions, all POST with a JSON body:
//   list:    { action, wallet, token } or { action, wallet,
//            message, signature } returns every multi bet for
//            that wallet, newest first, no row limit, each with
//            its legs. Supabase reads 1000 rows at a time, so
//            this pages through, 1000 at a time, until no more.
//   record:  { action, wallet, token, bet, tx_signature } or
//            { action, wallet, message, signature, bet, ... }.
//            Saves one slip after it lands on chain. The server
//            checks the multi account on chain first, through
//            the Helius RPC, so a slip that never landed cannot
//            be saved. A slip already saved is not overwritten
//            once it has a result.
//   refresh: { action, wallet, token, multi_address } or the
//            same with a signature. Reads the multi account and
//            every leg market from the chain and updates the
//            saved slip to open, won, lost, claimed, refunded or
//            cashed out, with the payout and each leg result.
//            The result comes from the chain, never from the
//            caller. A slip is only claimable when every leg has
//            won, and only the program pays, this only records it.
//   refresh-keeper: { action, wallet, message, signature,
//            market_address }. Keeper only, see below. After the
//            keeper resolves a market, it refreshes every open
//            multi slip with a leg on that market, so a slip
//            settles in Supabase within one keeper pass, even
//            if the owner never opens /profile. Without this,
//            a slip stayed open in Supabase forever after its
//            legs settled, until the owner loaded /profile.
const KEEPER_WALLET = 'H9WXQz3gKVg2SPWRvyHYtwogVSRRh3tVvFkvLDey78J9';
//   cashout: { action, wallet, token, bet, cashout_usdc,
//            tx_signature?, position_address } or the same with
//            a signature. Records a cash out: the multi account
//            must be cashed out on chain. Sets the saved slip to
//            cashed_out with the cash out amount, so a later
//            refresh never rewrites it as a win or a loss.
//
// No referral recording here and no referral payout: referred_by
// is a per-user code given at sign-up, in the user registration
// step, not from a bet or a share, and there is no incentive on
// it for now.
//
// No new dependencies. Global fetch only, plus the global WebCrypto
// for ed25519 signature checks. No import of the Helius key or the
// Supabase keys anywhere in the browser, and no key value is ever
// written to a log or a response.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY =
  process.env.AGORA_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const HELIUS_KEY = process.env.HELIUS_API_KEY;
const HELIUS_RPC = 'https://devnet.helius-rpc.com/?api-key=';

const PAGE_SIZE = 1000;
const AUTH_WINDOW_SECS = 600;

function json(res: any, status: number, body: unknown): void {
  res.setHeader('content-type', 'application/json');
  res.status(status).json(body);
}

// Base58 decode, no dependency. Solana addresses are base58.
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Decode(s: string): Uint8Array<ArrayBuffer> {
  const bytes: number[] = [0];
  for (const ch of s) {
    const v = B58_ALPHABET.indexOf(ch);
    if (v < 0) throw new Error('bad address');
    let carry = v;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let leading = 0;
  for (const ch of s) {
    if (ch !== '1') break;
    leading += 1;
  }
  const out = new Uint8Array(leading + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[leading + i] = bytes[bytes.length - 1 - i];
  return out;
}

function base64Decode(s: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(Buffer.from(s, 'base64'));
}

// The message a wallet signs. The server rebuilds it from the
// wallet and the time, so a signature for one wallet or one time
// cannot be replayed for another.
export function authMessage(wallet: string, timeSecs: number): string {
  return `Agora sign in\nWallet: ${wallet}\nTime: ${timeSecs}`;
}

async function verifyAuth(
  wallet: unknown,
  message: unknown,
  signature: unknown,
): Promise<string> {
  if (typeof wallet !== 'string' || typeof message !== 'string' || typeof signature !== 'string') {
    throw new Error('Missing wallet, message or signature');
  }
  const pubBytes = base58Decode(wallet);
  if (pubBytes.length !== 32) throw new Error('Bad wallet address');
  const parts = message.split('\n');
  if (parts.length !== 3 || parts[0] !== 'Agora sign in' || parts[1] !== `Wallet: ${wallet}`) {
    throw new Error('Bad sign in message');
  }
  const timeSecs = Number(parts[2].replace('Time: ', ''));
  if (!Number.isFinite(timeSecs)) throw new Error('Bad sign in time');
  const nowSecs = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSecs - timeSecs) > AUTH_WINDOW_SECS) throw new Error('Sign in expired');
  if (message !== authMessage(wallet, timeSecs)) throw new Error('Bad sign in message');
  const sigBytes = base64Decode(signature);
  if (sigBytes.length !== 64) throw new Error('Bad signature');
  const key = await crypto.subtle.importKey('raw', pubBytes, { name: 'Ed25519' }, false, ['verify']);
  const ok = await crypto.subtle.verify(
    'Ed25519',
    key,
    sigBytes,
    new TextEncoder().encode(message),
  );
  if (!ok) throw new Error('Signature does not match this wallet');
  return wallet;
}

// Long session: a token, not the signature.
// The signed message is only the proof at sign-in, and the
// server only accepts it for 10 minutes. After that check, the
// server issues a session token, random, 30 days, revocable.
// The token itself is never stored: only its SHA-256 hash is
// stored in the sessions table, so a stolen database row cannot
// be used as a token. The token is tied to one wallet, it is
// checked on every call, and signing out revokes it. After 30
// days the token expires and the wallet signs once again for a
// new one. No 9 minute re-sign, no per tab re-sign.
const SESSION_DAYS = 30;
const SESSION_SECS = SESSION_DAYS * 24 * 60 * 60;

async function tokenHash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function verifyToken(
  wallet: unknown,
  token: unknown,
): Promise<{ wallet: string; expires_at: string }> {
  if (typeof wallet !== 'string' || typeof token !== 'string' || token.length < 32) {
    throw new Error('Session expired, sign in again');
  }
  const hash = await tokenHash(token);
  const rows = await sb(
    `sessions?token_hash=eq.${encodeURIComponent(hash)}&wallet_address=eq.${encodeURIComponent(wallet)}&limit=1`,
    'GET',
  );
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || row.revoked_at) throw new Error('Session expired, sign in again');
  if (new Date(row.expires_at).getTime() <= Date.now()) throw new Error('Session expired, sign in again');
  await sb(`sessions?token_hash=eq.${encodeURIComponent(hash)}`, 'PATCH', {
    last_used_at: new Date().toISOString(),
  });
  return { wallet, expires_at: row.expires_at };
}

// Accept a session token first, a fresh signature second. The
// token is what the browser sends after sign-in, the signature
// is what the keeper sends, and what an old client still sends.
// Either one proves the wallet, and either one only ever gives
// that wallet's own rows.
async function authenticate(
  body: Record<string, unknown>,
): Promise<{ wallet: string; session: { token: string; expires_at: string } | null }> {
  if (typeof body.token === 'string' && body.token) {
    const checked = await verifyToken(body.wallet, body.token);
    return { wallet: checked.wallet, session: { token: body.token, expires_at: checked.expires_at } };
  }
  const wallet = await verifyAuth(body.wallet, body.message, body.signature);
  return { wallet, session: null };
}

// function calls it, the browser never does.
async function sb(path: string, method: string, body?: unknown, prefer?: string): Promise<any> {
  if (!SUPABASE_URL || !SERVICE_KEY) throw new Error('Supabase not configured');
  const headers: Record<string, string> = {
    apikey: SERVICE_KEY,
    Authorization: `Bearer ${SERVICE_KEY}`,
    'content-type': 'application/json',
  };
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = '';
    try {
      const parsed = JSON.parse(text);
      const code = typeof parsed.code === 'string' ? parsed.code : '';
      const msg = typeof parsed.message === 'string' ? parsed.message : '';
      detail = [code, msg].filter(Boolean).join(' ');
    } catch {
      detail = '';
    }
    throw new Error(`Supabase request failed (${res.status})${detail ? `: ${detail}` : ''}`);
  }
  if (!text) return null;
  return JSON.parse(text);
}

// Asset of a leg, any symbol. Old callers send none, which
// means SOL, the old behaviour.
function assetOf(leg: any): string {
  if (typeof leg?.asset === 'string') {
    const symbol = leg.asset.trim().toUpperCase();
    if (symbol && symbol.length <= 32) return symbol;
  }
  return 'SOL';
}

// Send a leg row that carries the asset column, falling back to
// the row without it when the migration has not run yet, so SOL
// recording never breaks between the push and the migration run.
// PostgREST reports an unknown column as PGRST204. Any other
// failure is rethrown.
async function sbLegWrite(path: string, method: string, row: Record<string, unknown>, prefer?: string): Promise<any> {
  try {
    return await sb(path, method, row, prefer);
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (!msg.includes('asset')) throw e;
    const { asset: _asset, ...withoutAsset } = row;
    return await sb(path, method, withoutAsset, prefer);
  }
}

// Helius devnet RPC, server side, with the key from the env var.
// Used only to check chain truth: a transaction landed, a market
// account, a multi account. The key never leaves the server.
async function helius(method: string, params: unknown[]): Promise<any> {
  if (!HELIUS_KEY) throw new Error('Helius key not configured');
  const res = await fetch(HELIUS_RPC + HELIUS_KEY, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const data = await res.json();
  if (data.error) throw new Error('Chain read failed');
  return data.result ?? null;
}

// Market account layout, 343 bytes. Status at 288, winning side at
// 289, totals at 264 and 272, resolved price at 290.
function decodeMarket(dataB64: string): any {
  const bytes = base64Decode(dataB64);
  if (bytes.length < 333) throw new Error('Bad market account');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u64 = (off: number): bigint => view.getBigUint64(off, true);
  const i64 = (off: number): bigint => view.getBigInt64(off, true);
  return {
    totalYes: u64(264),
    totalNo: u64(272),
    status: bytes[288],
    winningSide: bytes[289],
    resolvedPriceMicroUsd: i64(290),
    thresholdMicroUsd: u64(200),
    closeTs: i64(240),
    // Source id stored on the market at offset 208, 32 bytes,
    // the asset symbol, the authority for which price settles
    // the market. Empty on markets created before the 8 Dec
    // 2026 redeploy, which fall back to the market id rule.
    sourceId: new TextDecoder().decode(bytes.slice(208, 240)).replace(/\0+$/, ''),
    // Market id lives in reserved[0..8], which starts at
    // offset 308.
    marketId: u64(308),
  };
}

// MultiBet account layout, 290 bytes. Owner at 8, stake at 40,
// combined odds x 1000 at 48, capped payout at 52, leg count at
// 60, status at 61, legs from 62, 38 bytes each: market 32, side
// 1, locked odds x 1000 4, result 1. Status: 0 open, 1 lost,
// 2 claimed, 3 cashed out, 4 refunded. Leg result: 0 pending,
// 1 won, 2 lost, 3 void.
function decodeMultiBet(dataB64: string): any {
  const bytes = base64Decode(dataB64);
  if (bytes.length < 290) throw new Error('Bad multi bet account');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u64 = (off: number): bigint => view.getBigUint64(off, true);
  const legCount = bytes[60];
  const legs: any[] = [];
  for (let i = 0; i < legCount; i += 1) {
    const off = 62 + i * 38;
    legs.push({
      market: bytes.slice(off, off + 32),
      side: bytes[off + 32],
      lockedOddsMilli: view.getUint32(off + 33, true),
      result: bytes[off + 37],
    });
  }
  return {
    owner: bytes.slice(8, 40),
    stake: u64(40),
    combinedOddsMilli: view.getUint32(48, true),
    cappedPayout: u64(52),
    legCount,
    status: bytes[61],
    legs,
  };
}

function bytesToBase58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) + BigInt(b);
  let out = '';
  while (n > 0n) {
    out = B58_ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  let leading = 0;
  for (const b of bytes) {
    if (b !== 0) break;
    leading += 1;
  }
  return '1'.repeat(leading) + (out || '');
}

function num(v: unknown): number {
  const n = typeof v === 'string' ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
}

// PostgREST upsert Prefer: when a Prefer header is sent at all,
// the row is only returned when return=representation is in it.
// Sending resolution=merge-duplicates on its own makes the
// insert return nothing, so a caller that needs the new row id
// gets no id at all. That was the multi share bug: recordMulti
// saved the slip, got no row back, fell back to the request row
// with no id, and the legs insert sent multi_bet_id null, which
// Supabase rejected with 400 / 23502. Every slip since launch
// was saved with no legs, so My multi bets showed 0 picks and
// Share sent legs [] and failed with Bad bet.
const MULTI_UPSERT_PREFER = 'return=representation, resolution=merge-duplicates';

// Read one saved slip back by its on chain address. Used when
// an upsert returns no row, so the legs insert never has to
// guess at an id. Throws when no row is saved at all.
async function readMultiBetRow(multiAddress: string): Promise<any> {
  const rows = await sb(
    `multi_bets?multi_address=eq.${encodeURIComponent(multiAddress)}&limit=1`,
    'GET',
  );
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || !row.id) throw new Error('Multi bet was not saved');
  return row;
}

async function resolveMultiBetId(saved: unknown, multiAddress: string): Promise<string> {
  if (Array.isArray(saved) && saved[0]?.id) return saved[0].id as string;
  const row = await readMultiBetRow(multiAddress);
  return row.id as string;
}

// Insert legs for a slip, idempotent on (multi_bet_id,
// leg_index): re-recording a slip never duplicates a leg, and
// backfilling a slip that was saved with no legs just fills
// the missing rows. Throws when the id is missing, instead of
// sending a null multi_bet_id to Supabase.
async function insertMultiLegs(
  multiBetId: string,
  legs: any[],
  results?: string[],
): Promise<void> {
  if (typeof multiBetId !== 'string' || !multiBetId) {
    throw new Error('Multi bet was not saved');
  }
  for (let i = 0; i < legs.length; i += 1) {
    const leg = legs[i];
    await sbLegWrite(
      'multi_legs?on_conflict=multi_bet_id,leg_index',
      'POST',
      {
        multi_bet_id: multiBetId,
        leg_index: i,
        market_address: leg.market_address,
        market_id: Number(leg.market_id),
        asset: assetOf(leg),
        series: typeof leg.series === 'string' ? leg.series : '',
        side: Number(leg.side),
        locked_odds_milli: leg.locked_odds_milli ?? null,
        threshold_usd: Number(leg.threshold_usd),
        close_ts: Number(leg.close_ts),
        result: results?.[i] ?? 'pending',
      },
      MULTI_UPSERT_PREFER,
    );
  }
}

// Make sure the saved legs match the chain, details and
// results. A slip saved with no legs gets them inserted. A slip
// whose legs are already there gets any wrong detail fixed in
// place, for example a series that was backfilled as empty
// before the series mapping was fixed, and its result updated
// when the caller knows it. The result is only ever written
// when results are passed, so re-recording a slip never resets
// a won leg back to pending.
async function ensureLegDetails(
  multiBetId: string,
  legs: any[],
  results?: string[],
): Promise<void> {
  if (typeof multiBetId !== 'string' || !multiBetId) {
    throw new Error('Multi bet was not saved');
  }
  const saved = await sb(
    `multi_legs?multi_bet_id=eq.${multiBetId}&order=leg_index.asc`,
    'GET',
  );
  const existing: any[] = Array.isArray(saved) ? saved : [];
  for (let i = 0; i < legs.length; i += 1) {
    const leg = legs[i];
    const detail: Record<string, unknown> = {
      market_address: leg.market_address,
      market_id: Number(leg.market_id),
      asset: assetOf(leg),
      series: typeof leg.series === 'string' ? leg.series : '',
      side: Number(leg.side),
      locked_odds_milli: leg.locked_odds_milli ?? null,
      threshold_usd: Number(leg.threshold_usd),
      close_ts: Number(leg.close_ts),
    };
    if (results?.[i] !== undefined) detail.result = results[i];
    const row = existing[i];
    if (!row) {
      await sbLegWrite(
        'multi_legs?on_conflict=multi_bet_id,leg_index',
        'POST',
        { multi_bet_id: multiBetId, leg_index: i, ...detail, result: detail.result ?? 'pending' },
        MULTI_UPSERT_PREFER,
      );
      continue;
    }
    const patch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(detail)) {
      if (row[key] !== value && Number(row[key]) !== Number(value)) patch[key] = value;
    }
    if (Object.keys(patch).length > 0) {
      await sbLegWrite(`multi_legs?id=eq.${row.id}`, 'PATCH', patch);
    }
  }
}

// Series label for a market id. Market ids are base + epoch
// slot, with bases 5000000 to 8000000 for SOL, 15000000 to
// 18000000 for ETH and 25000000 to 28000000 for BTC, all house
// odds, plus Tier 1d bases at 100000000 and up. Used only to
// backfill legs from the chain, where the series was never
// stored on chain.
function seriesForMarketId(marketId: number): string {
  const base = Math.floor(marketId / 1000000) * 1000000;
  // Tier short durations, 200000000 and up, three million blocks
  // per lock index: slot 0 is 30m, slot 1 is 1h, slot 2 is 4h.
  if (base >= 200_000_000 && base < 200_000_000 + 40 * 3_000_000) {
    const slot = Math.floor(((base - 200_000_000) % 3_000_000) / 1_000_000);
    return ['30m', '1h', '4h'][slot] ?? '';
  }
  if (base >= 100_000_000 && base < 140_000_000) return '1d';
  const labels: Record<number, string> = {
    5000000: '30m', 6000000: '1h', 7000000: '4h', 8000000: '1d',
    15000000: '30m', 16000000: '1h', 17000000: '4h', 18000000: '1d',
    25000000: '30m', 26000000: '1h', 27000000: '4h', 28000000: '1d',
  };
  return labels[base] ?? '';
}

/** Asset for a market id, same rule as the program. */
function assetForMarketId(marketId: number): string {
  if (marketId >= 21_000_000 && marketId <= 28_999_999) return 'BTC';
  return marketId >= 11_000_000 && marketId <= 18_999_999 ? 'ETH' : 'SOL';
}

// Payout for a multi bet, from the leg odds on chain: stake x
// combined odds of the legs that won, capped at 1000 USDC. A void
// leg is removed from the maths. All legs void means a refund.
function multiPayoutUsdc(stakeUsdc: number, wonOddsMilli: number[]): number {
  if (wonOddsMilli.length === 0) return stakeUsdc;
  const combined = wonOddsMilli.reduce((acc, o) => acc * (o / 1000), 1);
  return Math.min(stakeUsdc * combined, 1000);
}

const PROGRAM_ID = '8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2';

// Chain backfill, 11 Dec 2026. A slip whose save failed after it
// landed on chain, for example a 7-pick slip while this file
// still capped legs at 6, stayed missing from My bets, Profile
// and Cash Out forever: multis had no backfill diff like singles
// do. On every list, scan the program for multi accounts owned
// by this wallet (518 bytes, owner at offset 8) and record any
// slip Supabase does not have, from chain truth only, leg detail
// read from each leg market. The slip id is not stored on chain,
// so a backfilled row carries multi_id 0. Best effort per slip
// and for the scan itself: a scan failure never blocks the list.
async function backfillMultisFromChain(wallet: string): Promise<void> {
  const accounts = await helius('getProgramAccounts', [
    PROGRAM_ID,
    {
      encoding: 'base64',
      filters: [
        { dataSize: 518 },
        { memcmp: { offset: 8, bytes: wallet } },
      ],
    },
  ]);
  if (!Array.isArray(accounts) || accounts.length === 0) return;
  const savedRows = await sb(
    `multi_bets?wallet_address=eq.${encodeURIComponent(wallet)}&select=multi_address&limit=${PAGE_SIZE}`,
    'GET',
  );
  const savedAddrs = new Set(
    (Array.isArray(savedRows) ? savedRows : []).map((r: any) => r.multi_address),
  );
  for (const account of accounts) {
    const multiAddress = account?.pubkey;
    const dataB64 = account?.account?.data?.[0];
    if (typeof multiAddress !== 'string' || typeof dataB64 !== 'string') continue;
    if (savedAddrs.has(multiAddress)) continue;
    try {
      const multi = decodeMultiBet(dataB64);
      if (bytesToBase58(multi.owner) !== wallet) continue;
      if (multi.legCount < 2 || multi.legCount > 7) continue;
      const stakeUsdc = Number(multi.stake) / 1000000;
      if (!(stakeUsdc >= 1 && stakeUsdc <= 50)) continue;
      const legAddresses = multi.legs.map((leg: any) => bytesToBase58(leg.market));
      const infos = await helius('getMultipleAccounts', [legAddresses, { encoding: 'base64' }]);
      const values = infos?.value;
      if (!Array.isArray(values) || values.length !== legAddresses.length) continue;
      const legs: any[] = [];
      let anySettled = false;
      for (let i = 0; i < legAddresses.length; i += 1) {
        const marketData = values[i]?.data?.[0];
        if (typeof marketData !== 'string') throw new Error('Leg market not found on chain');
        const market = decodeMarket(marketData);
        if (market.status !== 0) anySettled = true;
        legs.push({
          market_address: legAddresses[i],
          market_id: Number(market.marketId),
          asset: market.sourceId || assetForMarketId(Number(market.marketId)),
          series: seriesForMarketId(Number(market.marketId)),
          side: multi.legs[i].side,
          locked_odds_milli: multi.legs[i].lockedOddsMilli > 0 ? multi.legs[i].lockedOddsMilli : null,
          threshold_usd: Number(market.thresholdMicroUsd) / 1000000,
          close_ts: Number(market.closeTs),
        });
      }
      await recordMulti(
        wallet,
        {
          multi_address: multiAddress,
          multi_id: 0,
          stake_usdc: stakeUsdc,
          combined_odds_milli: multi.combinedOddsMilli,
          capped_payout_usdc: Number(multi.cappedPayout) / 1000000,
          legs,
        },
        null,
        multiAddress,
      );
      // A backfilled slip that already has a result, or a settled
      // leg, is refreshed right away so it never sits open in
      // Supabase with the result already on chain.
      if (multi.status !== 0 || anySettled) {
        await refreshMulti(wallet, multiAddress);
      }
    } catch (e) {
      console.error('[Agora] multi backfill failed', multiAddress, e instanceof Error ? e.message : 'unknown error');
    }
  }
}

async function listMultis(wallet: string): Promise<any[]> {
  try {
    await backfillMultisFromChain(wallet);
  } catch (e) {
    console.error('[Agora] multi backfill scan failed', e instanceof Error ? e.message : 'unknown error');
  }
  // Page through, 1000 rows at a time, until there are no more.
  // No row limit: a wallet with 1500 slips gets all 1500.
  const all: any[] = [];
  let offset = 0;
  for (;;) {
    const rows = await sb(
      `multi_bets?wallet_address=eq.${encodeURIComponent(wallet)}&order=created_at.desc&limit=${PAGE_SIZE}&offset=${offset}`,
      'GET',
    );
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const row of rows) {
      const legs = await sb(
        `multi_legs?multi_bet_id=eq.${row.id}&order=leg_index.asc`,
        'GET',
      );
      all.push({ ...row, legs: Array.isArray(legs) ? legs : [] });
    }
    if (rows.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }
  return all;
}

// Count a wallet's totals fresh from the bets and multi_bets
// tables, and write them back to its users row, so the profile
// always matches the bets. Totals are counted, never added up
// step by step, so a slip can never be counted twice. Best
// effort from the caller: if this fails, the profile read counts
// the same totals again.
async function syncUserTotals(wallet: string): Promise<void> {
  let totalBets = 0;
  let totalVolume = 0;
  let totalWins = 0;
  let totalLosses = 0;
  for (const table of ['bets', 'multi_bets']) {
    let offset = 0;
    for (;;) {
      const rows = await sb(
        `${table}?wallet_address=eq.${encodeURIComponent(wallet)}&select=status,stake_usdc&order=id.asc&limit=${PAGE_SIZE}&offset=${offset}`,
        'GET',
      );
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const row of rows) {
        totalBets += 1;
        totalVolume += Number(row.stake_usdc ?? 0);
        if (row.status === 'won' || row.status === 'claimed') totalWins += 1;
        if (row.status === 'lost') totalLosses += 1;
      }
      if (rows.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
    }
  }
  await sb(`users?wallet_address=eq.${encodeURIComponent(wallet)}`, 'PATCH', {
    total_bets: totalBets,
    total_volume_usdc: totalVolume,
    total_wins: totalWins,
    total_losses: totalLosses,
    last_seen: new Date().toISOString(),
  });
}

function validateMultiBet(bet: any): {
  multiAddress: string;
  multiId: number;
  stake: number;
  combinedOddsMilli: number | null;
  cappedPayoutUsdc: number | null;
  legs: any[];
} {
  if (!bet || typeof bet !== 'object') throw new Error('Missing multi bet');
  const multiAddress = bet.multi_address;
  const multiId = Number(bet.multi_id);
  const stake = Number(bet.stake_usdc);
  const legs = Array.isArray(bet.legs) ? bet.legs : [];
  if (typeof multiAddress !== 'string' || !multiAddress) throw new Error('Missing multi bet');
  if (!Number.isFinite(multiId)) throw new Error('Bad multi bet');
  if (!Number.isFinite(stake) || stake < 1 || stake > 50) throw new Error('Bad multi bet stake');
  // Frontend slip cap is 7 picks, 11 Dec 2026. This cap stayed
  // at 6, so every 7-pick slip placed on chain failed to save
  // here and never showed in My bets, Profile or Cash Out.
  if (legs.length < 2 || legs.length > 7) throw new Error('Bad multi bet legs');
  for (const leg of legs) {
    if (typeof leg.market_address !== 'string' || !leg.market_address) throw new Error('Bad multi bet leg');
    if (Number(leg.side) !== 1 && Number(leg.side) !== 2) throw new Error('Bad multi bet leg');
    if (!Number.isFinite(Number(leg.threshold_usd)) || !Number.isFinite(Number(leg.close_ts))) {
      throw new Error('Bad multi bet leg');
    }
  }
  const seen = new Set(legs.map((l: any) => l.market_address));
  if (seen.size !== legs.length) throw new Error('Bad multi bet legs');
  return {
    multiAddress,
    multiId,
    stake,
    combinedOddsMilli: bet.combined_odds_milli === undefined || bet.combined_odds_milli === null
      ? null
      : Number(bet.combined_odds_milli),
    cappedPayoutUsdc: bet.capped_payout_usdc === undefined || bet.capped_payout_usdc === null
      ? null
      : Number(bet.capped_payout_usdc),
    legs,
  };
}

// Chain truth first: the slip must have landed on chain. The
// multi account proves the owner, the stake, the leg count and
// every leg market and side. Locked odds are read back from the
// chain, not taken from the caller.
async function checkMultiOnChain(
  wallet: string,
  checked: ReturnType<typeof validateMultiBet>,
): Promise<{ combinedOddsMilli: number; cappedPayoutUsdc: number; legs: any[] }> {
  const info = await helius('getAccountInfo', [checked.multiAddress, { encoding: 'base64' }]);
  if (!info?.value?.data?.[0]) throw new Error('Multi bet not found on chain');
  const multi = decodeMultiBet(info.value.data[0]);
  if (bytesToBase58(multi.owner) !== wallet) throw new Error('Multi bet is not yours');
  const onChainStake = Number(multi.stake) / 1000000;
  if (Math.abs(onChainStake - checked.stake) > 0.000001) throw new Error('Multi bet stake does not match');
  if (multi.legCount !== checked.legs.length) throw new Error('Multi bet legs do not match');
  const legs = checked.legs.map((leg: any, i: number) => {
    const onChain = multi.legs[i];
    if (!onChain) throw new Error('Multi bet legs do not match');
    if (bytesToBase58(onChain.market) !== leg.market_address) throw new Error('Multi bet legs do not match');
    if (onChain.side !== Number(leg.side)) throw new Error('Multi bet legs do not match');
    return {
      ...leg,
      locked_odds_milli: onChain.lockedOddsMilli > 0 ? onChain.lockedOddsMilli : leg.locked_odds_milli,
    };
  });
  return {
    combinedOddsMilli: multi.combinedOddsMilli,
    cappedPayoutUsdc: Number(multi.cappedPayout) / 1000000,
    legs,
  };
}

async function recordMulti(wallet: string, bet: any, txSignature: unknown, positionAddress: unknown): Promise<any> {
  const checked = validateMultiBet(bet);
  // Chain truth first: the slip must have landed on chain.
  let onChain: { combinedOddsMilli: number; cappedPayoutUsdc: number; legs: any[] } | null = null;
  if (typeof txSignature === 'string' && txSignature) {
    const tx = await helius('getTransaction', [txSignature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]);
    if (!tx || tx.meta?.err) throw new Error('Multi bet transaction did not land');
    const keys: string[] = (tx.transaction?.message?.accountKeys ?? []).map((k: any) => (typeof k === 'string' ? k : k.pubkey));
    if (!keys.includes(wallet) || !keys.includes(checked.multiAddress)) {
      throw new Error('Multi bet transaction is not for this slip');
    }
    onChain = await checkMultiOnChain(wallet, checked);
  } else if (typeof positionAddress === 'string' && positionAddress) {
    if (positionAddress !== checked.multiAddress) throw new Error('Multi bet address does not match');
    onChain = await checkMultiOnChain(wallet, checked);
  } else {
    throw new Error('Missing transaction or multi bet proof');
  }
  // Users row first, the multi_bets table references it.
  await sb('users?on_conflict=wallet_address', 'POST', { wallet_address: wallet }, 'resolution=merge-duplicates');
  // Do not overwrite a slip that already has a result.
  const existing = await sb(
    `multi_bets?wallet_address=eq.${encodeURIComponent(wallet)}&multi_address=eq.${encodeURIComponent(checked.multiAddress)}&limit=1`,
    'GET',
  );
  if (Array.isArray(existing) && existing.length > 0) {
    // A slip saved before the legs fix has no legs, or legs
    // with a wrong detail. The slip is on chain with its legs,
    // so fill them in here instead of returning an empty slip
    // that can never be shared. Results are not passed, so a
    // leg that already won is never reset to pending.
    await ensureLegDetails(existing[0].id, onChain.legs);
    const legs = await sb(
      `multi_legs?multi_bet_id=eq.${existing[0].id}&order=leg_index.asc`,
      'GET',
    );
    return { ...existing[0], legs: Array.isArray(legs) ? legs : [] };
  }
  const row = {
    wallet_address: wallet,
    multi_address: checked.multiAddress,
    multi_id: checked.multiId,
    stake_usdc: checked.stake,
    combined_odds_milli: onChain.combinedOddsMilli,
    capped_payout_usdc: onChain.cappedPayoutUsdc,
    status: 'open',
    payout_usdc: null,
    claimed: false,
  };
  const saved = await sb('multi_bets?on_conflict=wallet_address,multi_address', 'POST', row, MULTI_UPSERT_PREFER);
  const multiBetId = await resolveMultiBetId(saved, checked.multiAddress);
  const savedRow = Array.isArray(saved) && saved[0]?.id
    ? saved[0]
    : await readMultiBetRow(checked.multiAddress);
  await insertMultiLegs(multiBetId, onChain.legs);
  const legs = await sb(
    `multi_legs?multi_bet_id=eq.${multiBetId}&order=leg_index.asc`,
    'GET',
  );
  try {
    await syncUserTotals(wallet);
  } catch {
    // Best effort, the profile read counts the same totals again.
  }
  return { ...savedRow, id: multiBetId, legs: Array.isArray(legs) ? legs : [] };
}

async function refreshMulti(wallet: string, multiAddress: string): Promise<any> {
  if (typeof multiAddress !== 'string' || !multiAddress) throw new Error('Missing multi bet');
  const info = await helius('getAccountInfo', [multiAddress, { encoding: 'base64' }]);
  if (!info?.value?.data?.[0]) throw new Error('Multi bet not found on chain');
  const multi = decodeMultiBet(info.value.data[0]);
  // The saved slip must belong to the caller.
  const rows = await sb(
    `multi_bets?multi_address=eq.${encodeURIComponent(multiAddress)}&limit=1`,
    'GET',
  );
  const saved = Array.isArray(rows) ? rows[0] : null;
  if (!saved || saved.wallet_address !== wallet) throw new Error('Multi bet is not yours');
  // Read every leg market from the chain. A leg is won or lost
  // from its market result, void when its market was cancelled,
  // pending while its market is still open. The slip is only
  // claimable when the last leg closes and every leg has won.
  const legResults: string[] = [];
  const legMeta: any[] = [];
  const wonOdds: number[] = [];
  let anyLost = false;
  let anyPending = false;
  for (const leg of multi.legs) {
    const marketAddress = bytesToBase58(leg.market);
    const marketInfo = await helius('getAccountInfo', [marketAddress, { encoding: 'base64' }]);
    if (!marketInfo?.value?.data?.[0]) throw new Error('Leg market not found on chain');
    const market = decodeMarket(marketInfo.value.data[0]);
    // Full leg detail from the chain, for backfilling a slip
    // that was saved with no legs: market id and series come
    // from the market account, threshold and close from it too.
    legMeta.push({
      market_address: marketAddress,
      market_id: Number(market.marketId),
      asset: market.sourceId || assetForMarketId(Number(market.marketId)),
      series: seriesForMarketId(Number(market.marketId)),
      side: leg.side,
      locked_odds_milli: leg.lockedOddsMilli > 0 ? leg.lockedOddsMilli : null,
      threshold_usd: Number(market.thresholdMicroUsd) / 1000000,
      close_ts: Number(market.closeTs),
    });
    if (market.status === 2) {
      legResults.push('void');
    } else if (market.status === 1) {
      if (Number(market.winningSide) === leg.side) {
        legResults.push('won');
        wonOdds.push(leg.lockedOddsMilli);
      } else {
        legResults.push('lost');
        anyLost = true;
      }
    } else {
      legResults.push('pending');
      anyPending = true;
    }
  }
  // The chain status is the authority for claimed, cashed out
  // and refunded. Otherwise the leg results decide: one loss
  // ends the slip, all legs won means claimable, anything still
  // running means open.
  let status: string = saved.status;
  let payout: number | null = saved.payout_usdc;
  let claimed = false;
  if (multi.status === 2) {
    status = 'claimed';
    claimed = true;
    payout = multiPayoutUsdc(num(saved.stake_usdc), wonOdds);
  } else if (multi.status === 3) {
    status = 'cashed_out';
    claimed = true;
  } else if (multi.status === 4) {
    status = 'refunded';
    claimed = true;
    payout = num(saved.stake_usdc);
  } else if (anyLost) {
    status = 'lost';
    payout = 0;
  } else if (!anyPending) {
    // Every leg settled and none lost. No winning legs left
    // means every leg was void, so the stake comes back.
    if (wonOdds.length === 0) {
      status = 'refunded';
      payout = num(saved.stake_usdc);
    } else {
      status = 'won';
      payout = multiPayoutUsdc(num(saved.stake_usdc), wonOdds);
    }
  } else {
    status = 'open';
  }
  // A cashed out slip is never overwritten. Its payout is the
  // cash out amount, not a full win or a loss.
  if (saved.status === 'cashed_out') {
    status = 'cashed_out';
    payout = saved.payout_usdc;
    claimed = true;
  }
  const patch: Record<string, unknown> = { status, payout_usdc: payout, claimed };
  await sb(`multi_bets?id=eq.${saved.id}`, 'PATCH', patch);
  // Saved legs are made to match the chain, details and
  // results: a slip saved with no legs gets them, and a slip
  // whose legs were backfilled with a wrong detail, for
  // example an empty series, gets it fixed in place.
  await ensureLegDetails(saved.id, legMeta, legResults);
  try {
    await syncUserTotals(wallet);
  } catch {
    // Best effort, the profile read counts the same totals again.
  }
  return { multi_address: multiAddress, status };
}

// Keeper only multi refresh, for one settled market.
// The keeper wallet signs the same short message a wallet
// signs, and the handler checks the signed wallet is exactly
// KEEPER_WALLET before this runs, so no normal user can call
// it, and the owner check in refreshMulti is not weakened for
// normal users: it still runs, per slip, inside refreshMulti.
// Only open slips with a leg on this market are touched, and
// only if the market is settled on chain (status 1 resolved
// or 2 cancelled). A slip that is claimed, cashed out or
// refunded is never touched, and a slip with no leg on this
// market is never touched. The result comes from the chain,
// never from the caller, through refreshMulti, which also
// fills in missing leg rows and syncs the owner's totals.
// Best effort per slip: one slip failing never blocks the
// others, and the caller logs it and moves on.
async function refreshMultisForMarket(marketAddress: string): Promise<any> {
  if (typeof marketAddress !== 'string' || !marketAddress) throw new Error('Missing market');
  const marketInfo = await helius('getAccountInfo', [marketAddress, { encoding: 'base64' }]);
  if (!marketInfo?.value?.data?.[0]) throw new Error('Leg market not found on chain');
  const market = decodeMarket(marketInfo.value.data[0]);
  if (market.status !== 1 && market.status !== 2) throw new Error('Leg market is not settled');
  const legRows = await sb(
    `multi_legs?market_address=eq.${encodeURIComponent(marketAddress)}&select=multi_bet_id&limit=${PAGE_SIZE}`,
    'GET',
  );
  const ids = [...new Set((Array.isArray(legRows) ? legRows : []).map((r: any) => r.multi_bet_id).filter(Boolean))];
  const refreshed: any[] = [];
  const failed: any[] = [];
  for (const id of ids) {
    const rows = await sb(`multi_bets?id=eq.${encodeURIComponent(id)}&limit=1`, 'GET');
    const saved = Array.isArray(rows) ? rows[0] : null;
    if (!saved || saved.status !== 'open') continue;
    try {
      const done = await refreshMulti(saved.wallet_address, saved.multi_address);
      refreshed.push(done);
    } catch (e) {
      failed.push({ multi_address: saved.multi_address, error: e instanceof Error ? e.message : 'Refresh failed' });
    }
  }
  return { market_address: marketAddress, market_status: market.status, refreshed, failed };
}

// Record a cash out. A cash out is a multi bet sold back to the
// house before any leg closes. The program marks the slip cashed
// out and pays the cash out value from the pool. The saved row
// must say so, with the amount, or the profile mis-records it
// later. The multi account must be cashed out on chain. The
// amount, when the caller knows it, must be more than 0 and no
// more than the capped payout. When the caller does not know it,
// the amount stays null and only the status is recorded.
// Idempotent: a row already cashed out is returned as it is.
async function cashOutMulti(
  wallet: string,
  bet: any,
  cashoutUsdc: unknown,
  txSignature: unknown,
  positionAddress: unknown,
): Promise<any> {
  const checked = validateMultiBet(bet);
  if (typeof positionAddress !== 'string' || !positionAddress) {
    throw new Error('Missing multi bet proof');
  }
  if (positionAddress !== checked.multiAddress) throw new Error('Multi bet address does not match');
  const info = await helius('getAccountInfo', [checked.multiAddress, { encoding: 'base64' }]);
  if (!info?.value?.data?.[0]) throw new Error('Multi bet not found on chain');
  const multi = decodeMultiBet(info.value.data[0]);
  if (bytesToBase58(multi.owner) !== wallet) throw new Error('Multi bet is not yours');
  if (multi.status !== 3) throw new Error('Multi bet was not cashed out');
  const onChainStake = Number(multi.stake) / 1000000;
  if (Math.abs(onChainStake - checked.stake) > 0.000001) throw new Error('Multi bet stake does not match');
  if (typeof txSignature === 'string' && txSignature) {
    const tx = await helius('getTransaction', [txSignature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]);
    if (!tx || tx.meta?.err) throw new Error('Cash out transaction did not land');
    const keys: string[] = (tx.transaction?.message?.accountKeys ?? []).map((k: any) => (typeof k === 'string' ? k : k.pubkey));
    if (!keys.includes(wallet) || !keys.includes(checked.multiAddress)) {
      throw new Error('Cash out transaction is not for this slip');
    }
  }
  let amount: number | null = null;
  if (cashoutUsdc !== null && cashoutUsdc !== undefined) {
    amount = Number(cashoutUsdc);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error('Bad cash out amount');
    const maxPay = Number(multi.cappedPayout) / 1000000;
    if (amount > maxPay + 0.000001) throw new Error('Cash out amount is more than the slip could pay');
  }
  await sb('users?on_conflict=wallet_address', 'POST', { wallet_address: wallet }, 'resolution=merge-duplicates');
  const existing = await sb(
    `multi_bets?wallet_address=eq.${encodeURIComponent(wallet)}&multi_address=eq.${encodeURIComponent(checked.multiAddress)}&limit=1`,
    'GET',
  );
  const patch: Record<string, unknown> = {
    status: 'cashed_out',
    payout_usdc: amount,
    cashout_usdc: amount,
    claimed: true,
  };
  if (Array.isArray(existing) && existing.length > 0) {
    const row = existing[0];
    // Legs are made to match the chain, details only, no
    // result passed, so a leg that already won is never reset.
    const onChain = await checkMultiOnChain(wallet, checked);
    if (row.status === 'cashed_out') {
      await ensureLegDetails(row.id, onChain.legs);
      const legs = await sb(
        `multi_legs?multi_bet_id=eq.${row.id}&order=leg_index.asc`,
        'GET',
      );
      return { ...row, legs: Array.isArray(legs) ? legs : [] };
    }
    const updated = await sb(`multi_bets?id=eq.${row.id}`, 'PATCH', patch);
    const savedRow = Array.isArray(updated) ? updated[0] ?? row : row;
    await ensureLegDetails(savedRow.id, onChain.legs);
    const legs = await sb(
      `multi_legs?multi_bet_id=eq.${savedRow.id}&order=leg_index.asc`,
      'GET',
    );
    try {
      await syncUserTotals(wallet);
    } catch {
      // Best effort, the profile read counts the same totals again.
    }
    return { ...savedRow, legs: Array.isArray(legs) ? legs : [] };
  }
  const onChain = await checkMultiOnChain(wallet, checked);
  const row = {
    wallet_address: wallet,
    multi_address: checked.multiAddress,
    multi_id: checked.multiId,
    stake_usdc: checked.stake,
    combined_odds_milli: onChain.combinedOddsMilli,
    capped_payout_usdc: onChain.cappedPayoutUsdc,
    status: 'cashed_out',
    payout_usdc: amount,
    cashout_usdc: amount,
    claimed: true,
  };
  const saved = await sb('multi_bets?on_conflict=wallet_address,multi_address', 'POST', row, MULTI_UPSERT_PREFER);
  const multiBetId = await resolveMultiBetId(saved, checked.multiAddress);
  const savedRow = Array.isArray(saved) && saved[0]?.id
    ? saved[0]
    : await readMultiBetRow(checked.multiAddress);
  await insertMultiLegs(multiBetId, onChain.legs);
  const legs = await sb(
    `multi_legs?multi_bet_id=eq.${multiBetId}&order=leg_index.asc`,
    'GET',
  );
  try {
    await syncUserTotals(wallet);
  } catch {
    // Best effort, the profile read counts the same totals again.
  }
  return { ...savedRow, id: multiBetId, legs: Array.isArray(legs) ? legs : [] };
}

export default async function handler(req: any, res: any): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    json(res, 405, { error: 'POST only' });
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
  const { action } = body as Record<string, unknown>;
  if (typeof action !== 'string' || !['list', 'record', 'refresh', 'refresh-keeper', 'cashout'].includes(action)) {
    json(res, 400, { error: 'Unknown action' });
    return;
  }
  try {
    const { wallet: authedWallet } = await authenticate(body as Record<string, unknown>);
    if (action === 'refresh-keeper') {
      // Keeper only. The signature was already verified by
      // authenticate, for this wallet, in the last 10 minutes.
      // The keeper never signs in through /api/auth, so it has
      // no session token; a token for this wallet cannot exist.
      // Any other wallet, even with a valid signature for its
      // own wallet, is refused here.
      if (authedWallet !== KEEPER_WALLET) throw new Error('Only the keeper can refresh multis');
      const done = await refreshMultisForMarket((body as Record<string, unknown>).market_address as string);
      json(res, 200, done);
      return;
    }
    if (action === 'list') {
      const multis = await listMultis(authedWallet);
      json(res, 200, { multis });
      return;
    }
    if (action === 'record') {
      const saved = await recordMulti(
        authedWallet,
        (body as Record<string, unknown>).bet,
        (body as Record<string, unknown>).tx_signature,
        (body as Record<string, unknown>).position_address,
      );
      json(res, 200, { multi: saved });
      return;
    }
    if (action === 'cashout') {
      const saved = await cashOutMulti(
        authedWallet,
        (body as Record<string, unknown>).bet,
        (body as Record<string, unknown>).cashout_usdc,
        (body as Record<string, unknown>).tx_signature,
        (body as Record<string, unknown>).position_address,
      );
      json(res, 200, { multi: saved });
      return;
    }
    const done = await refreshMulti(
      authedWallet,
      (body as Record<string, unknown>).multi_address as string,
    );
    json(res, 200, done);
  } catch (e) {
    const reason = e instanceof Error ? e.message : 'Request failed';
    // Never leak a key or a stack trace. The message is the plain
    // reason, for example "Sign in expired" or "Supabase not
    // configured".
    json(res, 400, { error: reason });
  }
}
