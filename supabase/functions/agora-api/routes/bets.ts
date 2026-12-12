// Supabase Edge Function route for My bets, backed by Supabase.
// The browser never talks to Supabase directly. It calls /api/bets
// on the same site, and this function talks to Supabase with the
// service role key, server side only, using the Supabase Edge Function secrets
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (no VITE_ prefix, so
// they never land in the browser bundle). The keys are never
// returned, never logged, and never appear in any response.
//
// Row Level Security is closed by default: users, bets and
// sessions have no policies at all, so only this function, with
// the service role key, can read or write them. A caller proves
// they own a wallet by sending a session token, issued at
// sign-in and valid 30 days, or by signing a short message with
// it, and this function checks the token or the ed25519
// signature server side before returning or saving anything for
// that wallet. A caller can only ever see or save their own bets.
//
// Actions, all POST with a JSON body:
//   list:    { action, wallet, token } or { action, wallet,
//            message, signature } returns every bet for that
//            wallet, newest first, no row limit. Supabase reads
//            1000 rows at a time, so this pages through, 1000 at
//            a time, until there are no more.
//   record:  { action, wallet, token, bet, tx_signature } or
//            { action, wallet, message, signature, bet, ... }.
//            Saves one bet after the bet lands on chain. The
//            server checks the transaction or the position account
//            on chain first, through the Helius RPC, so a bet
//            that never landed cannot be saved. A bet already
//            saved is not overwritten once it has a result.
//   refresh: { action, wallet, token, market_address,
//            position_address? } or the same with a signature.
//            Reads the market from the chain
//            and updates the saved bets for that market to won,
//            lost, claimed or cancelled, with the payout. A
//            cancelled market refunds the stake, saved as
//            cancelled with payout equal to the stake.
//            The result comes from the chain, never from the
//            caller, so any wallet can trigger a refresh and the
//            answer is still true. The keeper calls this after it
//            settles a market, with its own signed message. Refresh
//            pages through every bet for that market, 1000 rows
//            at a time, until none are left, so no row limit: a
//            market with 2500 bettors updates all 2500, not just
//            the first 1000.
//   cashout: { action, wallet, token, bet, cashout_usdc,
//            tx_signature?, position_address } or the same with a
//            signature. Records a cash out: the market must still
//            be open and the position claimed on chain, which is
//            what the cash out does. Sets the saved bet to
//            cashed_out with the cash out amount, so a later
//            refresh never rewrites it as a win or a loss.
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

// Supabase REST, PostgREST, with the service role key. Only this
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

function makeSessionToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString('base64url');
}

async function createSession(wallet: string): Promise<{ token: string; expires_at: string }> {
  const token = makeSessionToken();
  const hash = await tokenHash(token);
  const expiresAt = new Date(Date.now() + SESSION_SECS * 1000).toISOString();
  await sb('sessions', 'POST', {
    wallet_address: wallet,
    token_hash: hash,
    expires_at: expiresAt,
  });
  return { token, expires_at: expiresAt };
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

async function revokeSession(wallet: string, token: string): Promise<void> {
  const hash = await tokenHash(token);
  await sb(
    `sessions?token_hash=eq.${encodeURIComponent(hash)}&wallet_address=eq.${encodeURIComponent(wallet)}`,
    'PATCH',
    { revoked_at: new Date().toISOString() },
  );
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
    // Include what PostgREST actually said, so a failure is
    // diagnosable instead of a bare status. The body holds only a
    // Postgres code and message, for example 42501, "permission
    // denied for table bets", never a key. Before this, a missing
    // GRANT surfaced as just "Supabase request failed (403)" and
    // looked like an RLS or key problem when it was neither.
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

// Asset of a bet, any symbol. Old callers send none, which
// means SOL, the old behaviour.
function assetOf(bet: any): string {
  if (typeof bet?.asset === 'string') {
    const symbol = bet.asset.trim().toUpperCase();
    if (symbol && symbol.length <= 32) return symbol;
  }
  return 'SOL';
}

// Insert a row that carries the asset column, falling back to
// the row without it when the migration has not run yet, so SOL
// recording never breaks between the push and the migration run.
// PostgREST reports an unknown column as PGRST204, "Could not
// find the 'asset' column". Any other failure is rethrown, and
// the retry without asset surfaces the real error then.
async function sbInsertWithAsset(path: string, row: Record<string, unknown>, prefer?: string): Promise<any> {
  try {
    return await sb(path, 'POST', row, prefer);
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (!msg.includes('asset')) throw e;
    const { asset: _asset, ...withoutAsset } = row;
    return await sb(path, 'POST', withoutAsset, prefer);
  }
}

// Helius devnet RPC, server side, with the key from the env var.
// Used only to check chain truth: a transaction landed, a market
// account, a position account. The key never leaves the server.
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
    // the asset symbol. Empty on markets created before the
    // 8 Dec 2026 redeploy.
    sourceId: new TextDecoder().decode(bytes.slice(208, 240)).replace(/\0+$/, ''),
  };
}

// Position account layout, 94 bytes. Side at 72, claimed at 73,
// amounts at 74 and 82, locked odds x 1000 at 90.
function decodePosition(dataB64: string): any {
  const bytes = base64Decode(dataB64);
  if (bytes.length < 82) throw new Error('Bad position account');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u64 = (off: number): bigint => view.getBigUint64(off, true);
  return {
    market: bytes.slice(8, 40),
    bettor: bytes.slice(40, 72),
    side: bytes[72],
    claimed: bytes[73] !== 0,
    amountYes: u64(74),
    amountNo: u64(82),
    lockedOddsMilli: bytes.length >= 94 ? view.getUint32(90, true) : 0,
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

// Payout for one bet, from the locked odds on the row.
// House only: stake times locked odds, capped at 1000 USDC.
// A row with no locked odds is an old parimutuel row, which
// keeps its saved payout, it is never recomputed from pot
// maths, which no longer exists. A loser gets 0 even if nobody
// bet the winning side: the house pays winners from the pool,
// losing stakes stay in the pool.
function payoutForBet(bet: any, market: any): { status: string; payoutUsdc: number } {
  const stake = num(bet.stake_usdc);
  const won = bet.side === market.winningSide;
  if (!won) return { status: 'lost', payoutUsdc: 0 };
  if (bet.locked_odds_milli) {
    // House payout is capped at 1000 USDC, the only safety,
    // no matter the stake and the odds, like the program.
    return { status: 'won', payoutUsdc: Math.min((stake * bet.locked_odds_milli) / 1000, 1000) };
  }
  return { status: 'won', payoutUsdc: num(bet.payout_usdc) };
}

async function listBets(wallet: string): Promise<any[]> {
  // Page through, 1000 rows at a time, until there are no more.
  // No row limit: a wallet with 1500 bets gets all 1500, not 1000.
  const all: any[] = [];
  let offset = 0;
  for (;;) {
    const rows = await sb(
      `bets?wallet_address=eq.${encodeURIComponent(wallet)}&order=created_at.desc&limit=${PAGE_SIZE}&offset=${offset}`,
      'GET',
    );
    if (!Array.isArray(rows) || rows.length === 0) break;
    all.push(...rows);
    if (rows.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }
  return all;
}

async function recordBet(wallet: string, bet: any, txSignature: unknown, positionAddress: unknown): Promise<any> {
  if (!bet || typeof bet !== 'object') throw new Error('Missing bet');
  const marketAddress = bet.market_address;
  const marketId = Number(bet.market_id);
  const side = Number(bet.side);
  // Mode is always 1, house odds. The frontend no longer sends
  // it, so a missing mode is 1. An explicit mode 0 is a
  // parimutuel bet and is refused.
  const mode = bet.mode === undefined || bet.mode === null ? 1 : Number(bet.mode);
  const stake = Number(bet.stake_usdc);
  const threshold = Number(bet.threshold_usd);
  const closeTs = Number(bet.close_ts);
  if (typeof marketAddress !== 'string' || !marketAddress) throw new Error('Missing market');
  if (!Number.isFinite(marketId) || (side !== 1 && side !== 2) || mode !== 1) {
    throw new Error('Bad bet');
  }
  if (!Number.isFinite(stake) || stake <= 0 || !Number.isFinite(threshold) || !Number.isFinite(closeTs)) {
    throw new Error('Bad bet');
  }
  // Chain truth first: the bet must have landed on chain.
  let lockedOddsMilli: number | null = bet.locked_odds_milli === undefined ? null : Number(bet.locked_odds_milli);
  if (typeof txSignature === 'string' && txSignature) {
    const tx = await helius('getTransaction', [txSignature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]);
    if (!tx || tx.meta?.err) throw new Error('Bet transaction did not land');
    const keys: string[] = (tx.transaction?.message?.accountKeys ?? []).map((k: any) => (typeof k === 'string' ? k : k.pubkey));
    if (!keys.includes(wallet) || !keys.includes(marketAddress)) {
      throw new Error('Bet transaction is not for this market');
    }
  } else if (typeof positionAddress === 'string' && positionAddress) {
    const info = await helius('getAccountInfo', [positionAddress, { encoding: 'base64' }]);
    if (!info?.value?.data?.[0]) throw new Error('Position not found on chain');
    const pos = decodePosition(info.value.data[0]);
    if (bytesToBase58(pos.bettor) !== wallet) throw new Error('Position is not yours');
    if (bytesToBase58(pos.market) !== marketAddress) throw new Error('Position is not for this market');
    if (pos.side !== side) throw new Error('Position side does not match');
    const onChainStake = Number(pos.amountYes + pos.amountNo) / 1000000;
    if (Math.abs(onChainStake - stake) > 0.000001) throw new Error('Position stake does not match');
    if (pos.lockedOddsMilli > 0) lockedOddsMilli = pos.lockedOddsMilli;
  } else {
    throw new Error('Missing transaction or position proof');
  }
  // Users row first, the bets table references it.
  await sb('users?on_conflict=wallet_address', 'POST', { wallet_address: wallet }, 'return=representation, resolution=merge-duplicates');
  // Do not overwrite a bet that already has a result.
  const existing = await sb(
    `bets?wallet_address=eq.${encodeURIComponent(wallet)}&market_address=eq.${encodeURIComponent(marketAddress)}&limit=1`,
    'GET',
  );
  if (Array.isArray(existing) && existing.length > 0) return existing[0];
  const row = {
    wallet_address: wallet,
    market_address: marketAddress,
    market_id: marketId,
    asset: assetOf(bet),
    series: typeof bet.series === 'string' ? bet.series : '',
    mode,
    side,
    stake_usdc: stake,
    locked_odds_milli: lockedOddsMilli,
    threshold_usd: threshold,
    close_ts: closeTs,
    status: 'open',
    payout_usdc: null,
    claimed: false,
  };
  const saved = await sbInsertWithAsset('bets?on_conflict=wallet_address,market_address', row, 'return=representation, resolution=merge-duplicates');
  const savedBet = Array.isArray(saved) ? saved[0] ?? row : row;
  // A bet placed by a registered user updates their totals.
  // Counted fresh from the bets table, so it cannot double count.
  try {
    await syncUserTotals(wallet);
  } catch {
    // Best effort, the profile read counts the same totals again.
  }
  return savedBet;
}

async function fetchAllBetsForMarket(marketAddress: string, status?: string): Promise<any[]> {
  // Page through, 1000 rows at a time, until there are no more.
  // No row limit, same pattern as listBets. All rows are fetched
  // before any of them are patched, so patching one page cannot
  // shift the rows of the next page: for the cancelled branch the
  // query filters status=open, and a patched row leaves that set,
  // so offset paging over a live set would skip rows. Fetching
  // the full set first, then patching, avoids that entirely.
  // Order by id so paging is deterministic.
  const all: any[] = [];
  let offset = 0;
  for (;;) {
    const statusFilter = status ? `&status=eq.${encodeURIComponent(status)}` : '';
    const rows = await sb(
      `bets?market_address=eq.${encodeURIComponent(marketAddress)}${statusFilter}&order=id.asc&limit=${PAGE_SIZE}&offset=${offset}`,
      'GET',
    );
    if (!Array.isArray(rows) || rows.length === 0) break;
    all.push(...rows);
    if (rows.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }
  return all;
}

// Count a wallet's totals fresh from the bets table, and write
// them back to its users row, so the profile always matches the
// bets. Totals are counted, never added up step by step, so a bet
// can never be counted twice. Best effort from the caller: if
// this fails, the profile read counts the same totals again.
async function syncUserTotals(wallet: string): Promise<void> {
  let totalBets = 0;
  let totalVolume = 0;
  let totalWins = 0;
  let totalLosses = 0;
  let offset = 0;
  for (;;) {
    const rows = await sb(
      `bets?wallet_address=eq.${encodeURIComponent(wallet)}&select=status,stake_usdc&order=id.asc&limit=${PAGE_SIZE}&offset=${offset}`,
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
  await sb(`users?wallet_address=eq.${encodeURIComponent(wallet)}`, 'PATCH', {
    total_bets: totalBets,
    total_volume_usdc: totalVolume,
    total_wins: totalWins,
    total_losses: totalLosses,
    last_seen: new Date().toISOString(),
  });
}

// Record a cash out. A cash out is a house mode bet sold back
// to the house before the market closes. The program marks the
// position claimed and pays the cash out value from the pool.
// The saved row must say so, with the amount, or the profile
// mis-records it later: when the market resolves, refresh would
// otherwise write a full win, stake times locked odds, or a loss,
// even though the bettor already took the smaller cash out.
// The market must still be open here, and the position must be
// claimed on chain. A claim also marks the position claimed, but
// a claim can only happen after the market resolves, so claimed
// plus open can only be a cash out. The amount, when the caller
// knows it, must be more than 0 and no more than the most the
// bet could ever pay, stake times locked odds. When the caller
// does not know it, for example a bet found by the backfill long
// after it was cashed out, the amount stays null and only the
// status is recorded. Idempotent: a row already cashed out is
// returned as it is.
async function cashOutBet(
  wallet: string,
  bet: any,
  cashoutUsdc: unknown,
  txSignature: unknown,
  positionAddress: unknown,
): Promise<any> {
  if (!bet || typeof bet !== 'object') throw new Error('Missing bet');
  const marketAddress = bet.market_address;
  const marketId = Number(bet.market_id);
  const side = Number(bet.side);
  // Mode is always 1, house odds. The frontend no longer sends
  // it, so a missing mode is 1.
  const mode = bet.mode === undefined || bet.mode === null ? 1 : Number(bet.mode);
  const stake = Number(bet.stake_usdc);
  const threshold = Number(bet.threshold_usd);
  const closeTs = Number(bet.close_ts);
  if (typeof marketAddress !== 'string' || !marketAddress) throw new Error('Missing market');
  if (!Number.isFinite(marketId) || (side !== 1 && side !== 2) || mode !== 1) {
    throw new Error('Bad bet');
  }
  if (!Number.isFinite(stake) || stake <= 0 || !Number.isFinite(threshold) || !Number.isFinite(closeTs)) {
    throw new Error('Bad bet');
  }
  let lockedOddsMilli: number | null = bet.locked_odds_milli === undefined ? null : Number(bet.locked_odds_milli);
  // Chain truth first: the market must still be open, and the
  // position must be claimed, which is what the cash out does.
  const marketInfo = await helius('getAccountInfo', [marketAddress, { encoding: 'base64' }]);
  if (!marketInfo?.value?.data?.[0]) throw new Error('Market not found on chain');
  const market = decodeMarket(marketInfo.value.data[0]);
  if (market.status !== 0) throw new Error('Market is no longer open');
  if (typeof positionAddress !== 'string' || !positionAddress) {
    throw new Error('Missing position proof');
  }
  const posInfo = await helius('getAccountInfo', [positionAddress, { encoding: 'base64' }]);
  if (!posInfo?.value?.data?.[0]) throw new Error('Position not found on chain');
  const pos = decodePosition(posInfo.value.data[0]);
  if (bytesToBase58(pos.bettor) !== wallet) throw new Error('Position is not yours');
  if (bytesToBase58(pos.market) !== marketAddress) throw new Error('Position is not for this market');
  if (!pos.claimed) throw new Error('Position was not cashed out');
  if (pos.side !== side) throw new Error('Position side does not match');
  const onChainStake = Number(pos.amountYes + pos.amountNo) / 1000000;
  if (Math.abs(onChainStake - stake) > 0.000001) throw new Error('Position stake does not match');
  if (pos.lockedOddsMilli > 0) lockedOddsMilli = pos.lockedOddsMilli;
  if (typeof txSignature === 'string' && txSignature) {
    const tx = await helius('getTransaction', [txSignature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]);
    if (!tx || tx.meta?.err) throw new Error('Cash out transaction did not land');
    const keys: string[] = (tx.transaction?.message?.accountKeys ?? []).map((k: any) => (typeof k === 'string' ? k : k.pubkey));
    if (!keys.includes(wallet) || !keys.includes(marketAddress)) {
      throw new Error('Cash out transaction is not for this market');
    }
  }
  let amount: number | null = null;
  if (cashoutUsdc !== null && cashoutUsdc !== undefined) {
    amount = Number(cashoutUsdc);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error('Bad cash out amount');
    const maxPay = lockedOddsMilli ? (stake * lockedOddsMilli) / 1000 : stake;
    if (amount > maxPay + 0.000001) throw new Error('Cash out amount is more than the bet could pay');
  }
  await sb('users?on_conflict=wallet_address', 'POST', { wallet_address: wallet }, 'return=representation, resolution=merge-duplicates');
  const existing = await sb(
    `bets?wallet_address=eq.${encodeURIComponent(wallet)}&market_address=eq.${encodeURIComponent(marketAddress)}&limit=1`,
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
    if (row.status === 'cashed_out') return row;
    const updated = await sb(`bets?id=eq.${row.id}`, 'PATCH', patch);
    const savedBet = Array.isArray(updated) ? updated[0] ?? row : row;
    try {
      await syncUserTotals(wallet);
    } catch {
      // Best effort, the profile read counts the same totals again.
    }
    return savedBet;
  }
  const row = {
    wallet_address: wallet,
    market_address: marketAddress,
    market_id: marketId,
    asset: assetOf(bet),
    series: typeof bet.series === 'string' ? bet.series : '',
    mode,
    side,
    stake_usdc: stake,
    locked_odds_milli: lockedOddsMilli,
    threshold_usd: threshold,
    close_ts: closeTs,
    status: 'cashed_out',
    payout_usdc: amount,
    cashout_usdc: amount,
    claimed: true,
  };
  const saved = await sbInsertWithAsset('bets?on_conflict=wallet_address,market_address', row, 'return=representation, resolution=merge-duplicates');
  const savedBet = Array.isArray(saved) ? saved[0] ?? row : row;
  try {
    await syncUserTotals(wallet);
  } catch {
    // Best effort, the profile read counts the same totals again.
  }
  return savedBet;
}

async function refreshMarket(wallet: string, marketAddress: string, positionAddress: unknown): Promise<any> {
  if (typeof marketAddress !== 'string' || !marketAddress) throw new Error('Missing market');
  const info = await helius('getAccountInfo', [marketAddress, { encoding: 'base64' }]);
  if (!info?.value?.data?.[0]) throw new Error('Market not found on chain');
  const market = decodeMarket(info.value.data[0]);
  // Cancelled markets refund everyone. Open markets have no result yet.
  if (market.status === 2) {
    const rows = await fetchAllBetsForMarket(marketAddress, 'open');
    for (const row of rows) {
      await sb(`bets?id=eq.${row.id}`, 'PATCH', { status: 'cancelled', payout_usdc: num(row.stake_usdc) });
    }
    for (const w of [...new Set(rows.map((r: any) => r.wallet_address as string))]) {
      try {
        await syncUserTotals(w);
      } catch {
        // Best effort, the profile read counts the same totals again.
      }
    }
    return { market_address: marketAddress, status: 'cancelled' };
  }
  if (market.status !== 1) return { market_address: marketAddress, status: 'open' };
  // Resolved: the result comes from the chain, not the caller.
  // Claimed is only set here when the caller passes their own
  // position address, which the bettor does after a claim. The
  // keeper never sends one, it settles markets for everyone, so
  // a keeper refresh leaves a claimed win as won. That is the
  // choice, not a bug: won is the final saved status for a
  // keeper refresh, the totals count won and claimed the same,
  // and the page reads claimed live from the chain position
  // anyway, so My bets still shows Claimed. Reading every
  // bettor's position account server side would need the
  // program PDA derivation, which this file does not have.
  const rows = await fetchAllBetsForMarket(marketAddress);
  let claimedForCaller: boolean | null = null;
  if (typeof positionAddress === 'string' && positionAddress) {
    const posInfo = await helius('getAccountInfo', [positionAddress, { encoding: 'base64' }]);
    if (posInfo?.value?.data?.[0]) {
      const pos = decodePosition(posInfo.value.data[0]);
      if (bytesToBase58(pos.bettor) === wallet && bytesToBase58(pos.market) === marketAddress) {
        claimedForCaller = pos.claimed;
      }
    }
  }
  for (const row of rows ?? []) {
    // A cashed out bet is never overwritten. Its payout is the
    // cash out amount, not a full win or a loss, and the market
    // resolving later must not change it.
    if (row.status === 'cashed_out') continue;
    const result = payoutForBet(row, market);
    const patch: Record<string, unknown> = { status: result.status, payout_usdc: result.payoutUsdc };
    if (result.status === 'won' && row.wallet_address === wallet && claimedForCaller === true) {
      patch.status = 'claimed';
      patch.claimed = true;
    } else if (result.status === 'lost' && row.wallet_address === wallet && claimedForCaller === true) {
      // A losing bet cannot be claimed, only cashed out, and a
      // cash out marks the position claimed before the market
      // closes. So a lost bet with a claimed position was cashed
      // out, not lost. The user 5 USDC bet on 30m market 5998008
      // is the case: Yes at 3.624x, market resolved No, position
      // claimed, cash out tx 26TajKFoZ8Q2XWe72acjPCvNQxSSbgkPQWFxAwoAbL2GPDEQpyGrm46HWEzyrKJq6iy8SkVzbNnCtAEDUJBGkz2e
      // paid 7.309553 USDC on 4 Dec 2026 21:10 WAT. Before this,
      // a refresh wrote it as lost with payout 0, because the
      // cash out check only ran while the market was still open.
      // The cash out amount is not on chain, only the fact of
      // it, so the payout stays null here, the status is what
      // the profile counts, and a manual Supabase update can
      // set the exact 7.309553 USDC amount on that row.
      patch.status = 'cashed_out';
      patch.payout_usdc = null;
      patch.claimed = true;
    }
    // A claimed bet stays claimed, never move a finished bet
    // back to open.
    if (row.status === 'claimed') continue;
    await sb(`bets?id=eq.${row.id}`, 'PATCH', patch);
  }
  for (const w of [...new Set(rows.map((r: any) => r.wallet_address as string))]) {
    try {
      await syncUserTotals(w);
    } catch {
      // Best effort, the profile read counts the same totals again.
    }
  }
  return { market_address: marketAddress, status: 'resolved', winning_side: market.winningSide };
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
  if (typeof action !== 'string' || !['list', 'record', 'refresh', 'cashout'].includes(action)) {
    json(res, 400, { error: 'Unknown action' });
    return;
  }
  try {
    const { wallet: authedWallet } = await authenticate(body as Record<string, unknown>);
    if (action === 'list') {
      const bets = await listBets(authedWallet);
      json(res, 200, { bets });
      return;
    }
    if (action === 'record') {
      const saved = await recordBet(
        authedWallet,
        (body as Record<string, unknown>).bet,
        (body as Record<string, unknown>).tx_signature,
        (body as Record<string, unknown>).position_address,
      );
      json(res, 200, { bet: saved });
      return;
    }
    if (action === 'cashout') {
      const saved = await cashOutBet(
        authedWallet,
        (body as Record<string, unknown>).bet,
        (body as Record<string, unknown>).cashout_usdc,
        (body as Record<string, unknown>).tx_signature,
        (body as Record<string, unknown>).position_address,
      );
      json(res, 200, { bet: saved });
      return;
    }
    const done = await refreshMarket(
      authedWallet,
      (body as Record<string, unknown>).market_address as string,
      (body as Record<string, unknown>).position_address,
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
