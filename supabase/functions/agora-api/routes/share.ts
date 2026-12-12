// Supabase Edge Function route for Agora share codes.
// A share code is a short code for one multi bet slip. A user
// places a slip, gets a code, shares the link
// agora-alpha-nine.vercel.app/bet/<code>, a friend opens it, sees the
// same slip, and can copy it: the same picks and stake, at the
// current odds. The code expires when the last leg closes, after
// that the link shows the result instead of a live slip.
//
// Single bet sharing was removed on 5 Dec 2026, it was of no
// use. No new single codes are made, and copying a single code
// is blocked. Existing single rows are kept in the table, never
// deleted, and resolve still returns them, so the page can say
// single bet sharing is removed instead of pretending the code
// never existed.
//
// This step is copy only. There is no referral recording here and
// no referral payout: referred_by is a per-user code given at
// sign-up, in the user registration step, not from a share code
// copy, and there is no incentive on either code for now. If an
// incentive ever comes back, it will only ever be on the shared
// bet code, never on the sign-up referral code.
//
// The browser never talks to Supabase directly for writes. It
// calls /api/share on the same site, and this function talks to
// Supabase with the service role key, server side only, using the
// Supabase Edge Function secrets SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (no
// VITE_ prefix, so they never land in the browser bundle). The
// keys are never returned, never logged, and never appear in any
// response. Reads of a shared bet are public by design: the
// share_codes table has one anon SELECT policy, and a row holds
// nothing private, market, side, stake, odds and threshold are
// all public on chain anyway.
//
// Actions, all POST with a JSON body:
//   create:  { action, wallet, token, bet, tx_signature }
//            or { action, wallet, message, signature, bet, ... }.
//            Saves a bet only after the bet lands on chain,
//            checked through Helius, then makes a random 6 char
//            code for it, or returns the code already made for
//            this wallet and market. Returns { code, link }.
//   resolve: { action, code } No sign in needed. Returns the
//            shared bet, the market, side, stake, locked odds,
//            threshold, close, bettor, time left, and the result
//            after close, from the chain. Bad code returns 404.
//   copy:    { action, code } No sign in needed. Counts one copy
//            of the shared bet, copied_count goes up by one.
//            Returns { code, copied_count }.
//   list:    { action, wallet, token } or { action, wallet,
//            message, signature } Returns every share code for
//            that wallet, newest first, no row limit. Supabase
//            reads 1000 rows at a time, so this pages through,
//            1000 at a time, until there are no more.
//
// No new dependencies. Global fetch only, plus the global
// WebCrypto for ed25519 signature checks and random codes.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY =
  process.env.AGORA_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const HELIUS_KEY = process.env.HELIUS_API_KEY;
const HELIUS_RPC = 'https://devnet.helius-rpc.com/?api-key=';
const SITE_URL = 'https://agora-alpha-nine.vercel.app';

const PAGE_SIZE = 1000;
const AUTH_WINDOW_SECS = 600;

// Codes are 6 chars, from an alphabet with no lookalikes:
// no 0, no 1, no I, no O, so a code read aloud cannot be misread.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function json(res: any, status: number, body: unknown): void {
  res.setHeader('content-type', 'application/json');
  res.status(status).json(body);
}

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
  if (!res.ok) throw new Error(`Supabase request failed (${res.status})`);
  if (!text) return null;
  return JSON.parse(text);
}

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
// 289, resolved price at 290.
function decodeMarket(dataB64: string): any {
  const bytes = base64Decode(dataB64);
  if (bytes.length < 333) throw new Error('Bad market account');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    status: bytes[288],
    winningSide: bytes[289],
    resolvedPriceMicroUsd: view.getBigInt64(290, true),
  };
}

// MultiBet account layout, 290 bytes. Owner at 8, stake at 40,
// combined odds x 1000 at 48, capped payout at 52, leg count at
// 60, status at 61, legs from 62, 38 bytes each: market 32, side
// 1, locked odds x 1000 4, result 1.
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

function makeCode(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let code = '';
  for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return code;
}

function cleanCode(code: unknown): string {
  if (typeof code !== 'string') throw new Error('Missing share code');
  const upper = code.trim().toUpperCase();
  if (!/^[A-Z0-9]{6,10}$/.test(upper)) throw new Error('Share code not found');
  return upper;
}

function shareLink(code: string): string {
  return `${SITE_URL}/bet/${code}`;
}

function publicShare(row: any): any {
  return {
    code: row.code,
    wallet_address: row.wallet_address,
    market_address: row.market_address,
    market_id: row.market_id,
    side: row.side,
    stake_usdc: row.stake_usdc,
    locked_odds_milli: row.locked_odds_milli,
    threshold_usd: row.threshold_usd,
    close_ts: row.close_ts,
    expires_at: row.expires_at,
    copied_count: row.copied_count,
    link: shareLink(row.code),
    // Multi bet share: one code for a whole slip. The single bet
    // columns above hold the first leg as a summary, the full
    // slip is in legs, and multi_address is the on chain slip.
    is_multi: row.is_multi === true,
    multi_address: row.multi_address ?? null,
    combined_odds_milli: row.combined_odds_milli ?? null,
    capped_payout_usdc: row.capped_payout_usdc ?? null,
    legs: Array.isArray(row.legs) ? row.legs : null,
  };
}

async function findByCode(code: string): Promise<any | null> {
  const rows = await sb(
    `share_codes?code=eq.${encodeURIComponent(code)}&limit=1`,
    'GET',
  );
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return rows[0];
}

async function createShare(wallet: string, bet: any, txSignature: unknown, positionAddress: unknown, betKind?: unknown): Promise<any> {
  // Book Bet, 10 Dec 2026: a code for the current unplaced slip,
  // so a friend can load the same picks onto their slip and place
  // it themselves. Nothing is on chain yet, so there is no chain
  // check and no multi address. The slip can hold 1 to 7 picks,
  // one side per market, one stake. The code expires when the
  // last leg closes. A fresh code every time, no dedupe. The
  // single bet columns hold the first leg as a summary, the full
  // slip is in legs, multi_address stays null until the slip is
  // placed, which is how a booking is told apart from a placed
  // slip. The friend loads it through the same shared bet view
  // and the same Copy this slip, which needs no change.
  if (betKind === 'booking') {
    if (!bet || typeof bet !== 'object') throw new Error('Missing bet');
    const stake = Number(bet.stake_usdc);
    const legs = Array.isArray(bet.legs) ? bet.legs : [];
    if (!Number.isFinite(stake) || stake <= 0) throw new Error('Bad bet');
    if (legs.length < 1 || legs.length > 7) throw new Error('Bad bet');
    for (const leg of legs) {
      if (typeof leg.market_address !== 'string' || !leg.market_address) throw new Error('Bad bet');
      if (Number(leg.side) !== 1 && Number(leg.side) !== 2) throw new Error('Bad bet');
      if (!Number.isFinite(Number(leg.threshold_usd)) || !Number.isFinite(Number(leg.close_ts))) {
        throw new Error('Bad bet');
      }
    }
    const seen = new Set(legs.map((l: any) => l.market_address));
    if (seen.size !== legs.length) throw new Error('Bad bet');
    const legsWithOdds = legs.map((leg: any) => ({
      market_address: leg.market_address,
      market_id: Number(leg.market_id),
      asset: typeof leg.asset === 'string' && leg.asset ? leg.asset : 'SOL',
      series: typeof leg.series === 'string' ? leg.series : '',
      side: Number(leg.side),
      locked_odds_milli: Number.isFinite(Number(leg.locked_odds_milli)) ? Math.round(Number(leg.locked_odds_milli)) : null,
      threshold_usd: Number(leg.threshold_usd),
      close_ts: Number(leg.close_ts),
    }));
    // Users row first, the share_codes table references it.
    await sb('users?on_conflict=wallet_address', 'POST', { wallet_address: wallet }, 'resolution=merge-duplicates');
    const first = legsWithOdds[0];
    const lastClose = Math.max(...legsWithOdds.map((l: any) => l.close_ts));
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const code = makeCode();
      if (await findByCode(code)) continue;
      const row = {
        code,
        wallet_address: wallet,
        market_address: first.market_address,
        market_id: first.market_id,
        asset: first.asset ?? 'SOL',
        side: first.side,
        stake_usdc: stake,
        locked_odds_milli: first.locked_odds_milli,
        threshold_usd: first.threshold_usd,
        close_ts: first.close_ts,
        expires_at: new Date(lastClose * 1000).toISOString(),
        copied_count: 0,
        is_multi: true,
        multi_address: null,
        combined_odds_milli: Number.isFinite(Number(bet.combined_odds_milli)) ? Math.round(Number(bet.combined_odds_milli)) : null,
        capped_payout_usdc: null,
        legs: legsWithOdds,
      };
      // The asset column needs the migration. Before it runs,
      // retry without it, so booking never breaks between the
      // push and the migration run. The legs JSONB already
      // carries each leg asset either way.
      let saved;
      try {
        saved = await sb('share_codes', 'POST', row);
      } catch (e) {
        const msg = e instanceof Error ? e.message : '';
        if (!msg.includes('asset')) throw e;
        const { asset: _asset, ...withoutAsset } = row;
        saved = await sb('share_codes', 'POST', withoutAsset);
      }
      const savedRow = Array.isArray(saved) ? saved[0] ?? row : row;
      return publicShare(savedRow);
    }
    throw new Error('Could not make a share code, try again');
  }
  // Multi bet share: one code for a whole slip. The slip must
  // have landed on chain, checked through Helius, same as a
  // single bet. One code per wallet and slip, making one twice
  // returns the first code. The code expires when the last leg
  // closes. The single bet columns hold the first leg as a
  // summary, the full slip is in legs, the multi account is in
  // multi_address. No referral recording here: a share code only
  // copies a bet, referred_by is given at sign-up, and there is
  // no incentive on either code for now.
  if (betKind === 'multi') {
    if (!bet || typeof bet !== 'object') throw new Error('Missing bet');
    const multiAddress = bet.multi_address;
    const stake = Number(bet.stake_usdc);
    const legs = Array.isArray(bet.legs) ? bet.legs : [];
    if (typeof multiAddress !== 'string' || !multiAddress) throw new Error('Missing multi bet');
    if (!Number.isFinite(stake) || stake <= 0) throw new Error('Bad bet');
    if (legs.length < 2 || legs.length > 7) throw new Error("Bad bet");
    for (const leg of legs) {
      if (typeof leg.market_address !== 'string' || !leg.market_address) throw new Error('Bad bet');
      if (Number(leg.side) !== 1 && Number(leg.side) !== 2) throw new Error('Bad bet');
      if (!Number.isFinite(Number(leg.threshold_usd)) || !Number.isFinite(Number(leg.close_ts))) {
        throw new Error('Bad bet');
      }
    }
    const seen = new Set(legs.map((l: any) => l.market_address));
    if (seen.size !== legs.length) throw new Error('Bad bet');
    // Chain truth first: the slip must have landed on chain.
    let lockedByMarket: Record<string, number> = {};
    let combinedOddsMilli: number | null = null;
    let cappedPayoutUsdc: number | null = null;
    if (typeof txSignature === 'string' && txSignature) {
      const tx = await helius('getTransaction', [txSignature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]);
      if (!tx || tx.meta?.err) throw new Error('Bet transaction did not land');
      const keys: string[] = (tx.transaction?.message?.accountKeys ?? []).map((k: any) => (typeof k === 'string' ? k : k.pubkey));
      if (!keys.includes(wallet) || !keys.includes(multiAddress)) {
        throw new Error('Bet transaction is not for this slip');
      }
    } else if (typeof positionAddress !== 'string' || !positionAddress) {
      throw new Error('Missing transaction or multi bet proof');
    }
    const info = await helius('getAccountInfo', [multiAddress, { encoding: 'base64' }]);
    if (!info?.value?.data?.[0]) throw new Error('Multi bet not found on chain');
    const multi = decodeMultiBet(info.value.data[0]);
    if (bytesToBase58(multi.owner) !== wallet) throw new Error('Multi bet is not yours');
    const onChainStake = Number(multi.stake) / 1000000;
    if (Math.abs(onChainStake - stake) > 0.000001) throw new Error('Multi bet stake does not match');
    if (multi.legCount !== legs.length) throw new Error('Multi bet legs do not match');
    for (let i = 0; i < legs.length; i += 1) {
      const onChain = multi.legs[i];
      if (!onChain) throw new Error('Multi bet legs do not match');
      if (bytesToBase58(onChain.market) !== legs[i].market_address) throw new Error('Multi bet legs do not match');
      if (onChain.side !== Number(legs[i].side)) throw new Error('Multi bet legs do not match');
      if (onChain.lockedOddsMilli > 0) lockedByMarket[legs[i].market_address] = onChain.lockedOddsMilli;
    }
    combinedOddsMilli = multi.combinedOddsMilli;
    cappedPayoutUsdc = Number(multi.cappedPayout) / 1000000;
    const legsWithOdds = legs.map((leg: any) => ({
      market_address: leg.market_address,
      market_id: Number(leg.market_id),
      asset: typeof leg.asset === 'string' && (leg.asset === 'ETH' || leg.asset === 'BTC') ? leg.asset : 'SOL',
      series: typeof leg.series === 'string' ? leg.series : '',
      side: Number(leg.side),
      locked_odds_milli: lockedByMarket[leg.market_address] ?? leg.locked_odds_milli ?? null,
      threshold_usd: Number(leg.threshold_usd),
      close_ts: Number(leg.close_ts),
    }));
    // Users row first, the share_codes table references it.
    await sb('users?on_conflict=wallet_address', 'POST', { wallet_address: wallet }, 'resolution=merge-duplicates');
    const existingMulti = await sb(
      `share_codes?wallet_address=eq.${encodeURIComponent(wallet)}&multi_address=eq.${encodeURIComponent(multiAddress)}&limit=1`,
      'GET',
    );
    if (Array.isArray(existingMulti) && existingMulti.length > 0) return publicShare(existingMulti[0]);
    const first = legsWithOdds[0];
    const lastClose = Math.max(...legsWithOdds.map((l: any) => l.close_ts));
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const code = makeCode();
      if (await findByCode(code)) continue;
      const row = {
        code,
        wallet_address: wallet,
        market_address: first.market_address,
        market_id: first.market_id,
        asset: first.asset ?? 'SOL',
        side: first.side,
        stake_usdc: stake,
        locked_odds_milli: first.locked_odds_milli,
        threshold_usd: first.threshold_usd,
        close_ts: first.close_ts,
        expires_at: new Date(lastClose * 1000).toISOString(),
        copied_count: 0,
        is_multi: true,
        multi_address: multiAddress,
        combined_odds_milli: combinedOddsMilli,
        capped_payout_usdc: cappedPayoutUsdc,
        legs: legsWithOdds,
      };
      // The asset column needs the migration. Before it runs,
      // retry without it, so sharing never breaks between the
      // push and the migration run. The legs JSONB already
      // carries each leg asset either way.
      let saved;
      try {
        saved = await sb('share_codes', 'POST', row);
      } catch (e) {
        const msg = e instanceof Error ? e.message : '';
        if (!msg.includes('asset')) throw e;
        const { asset: _asset, ...withoutAsset } = row;
        saved = await sb('share_codes', 'POST', withoutAsset);
      }
      const savedRow = Array.isArray(saved) ? saved[0] ?? row : row;
      return publicShare(savedRow);
    }
    throw new Error('Could not make a share code, try again');
  }
  // Single bet sharing is removed. Share codes are only for
  // multi bet slips now, so no new single code is ever made.
  throw new Error('Single bet sharing is removed. Share codes are only for multi bet slips.');
}

async function resolveShare(codeRaw: unknown): Promise<any> {
  const code = cleanCode(codeRaw);
  const row = await findByCode(code);
  if (!row) throw new Error('Share code not found');
  const out = publicShare(row);
  const nowSecs = Math.floor(Date.now() / 1000);
  // A multi code expires when the last leg closes, which is
  // what expires_at holds. A single code expires at market close.
  out.expired = row.is_multi === true && row.expires_at
    ? nowSecs >= Math.floor(new Date(row.expires_at).getTime() / 1000)
    : nowSecs >= Number(row.close_ts);
  out.market_status = null;
  out.winning_side = null;
  out.resolved_price_usd = null;
  try {
    const info = await helius('getAccountInfo', [row.market_address, { encoding: 'base64' }]);
    if (info?.value?.data?.[0]) {
      const market = decodeMarket(info.value.data[0]);
      out.market_status = market.status;
      if (market.status === 1) {
        out.winning_side = market.winningSide;
        out.resolved_price_usd = Number(market.resolvedPriceMicroUsd) / 1000000;
      }
    }
  } catch {
    // The market read failed, the shared bet is still shown.
    // The page reads the market from the chain itself as well.
  }
  return out;
}

async function copyShare(codeRaw: unknown): Promise<any> {
  const code = cleanCode(codeRaw);
  const row = await findByCode(code);
  if (!row) throw new Error('Share code not found');
  // Single bet sharing is removed, so a single code cannot be
  // copied any more, even though its row is still in the table.
  if (row.is_multi !== true) throw new Error('Share code not found');
  const next = Number(row.copied_count ?? 0) + 1;
  await sb(`share_codes?code=eq.${encodeURIComponent(code)}`, 'PATCH', { copied_count: next });
  return { code, copied_count: next };
}

async function listShares(wallet: string): Promise<any[]> {
  // Page through, 1000 rows at a time, until there are no more.
  // No row limit: a wallet with 1500 shared bets gets all 1500.
  const all: any[] = [];
  let offset = 0;
  for (;;) {
    const rows = await sb(
      `share_codes?wallet_address=eq.${encodeURIComponent(wallet)}&order=created_at.desc&limit=${PAGE_SIZE}&offset=${offset}`,
      'GET',
    );
    if (!Array.isArray(rows) || rows.length === 0) break;
    all.push(...rows.map(publicShare));
    if (rows.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }
  return all;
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
  if (typeof action !== 'string' || !['create', 'resolve', 'copy', 'list'].includes(action)) {
    json(res, 400, { error: 'Unknown action' });
    return;
  }
  try {
    // Resolve and copy are public: anyone with a code can open
    // the link and count a copy, no sign in needed.
    if (action === 'resolve') {
      const shared = await resolveShare((body as Record<string, unknown>).code);
      json(res, 200, { share: shared });
      return;
    }
    if (action === 'copy') {
      const done = await copyShare((body as Record<string, unknown>).code);
      json(res, 200, done);
      return;
    }
    // Create and list need a session token or a signed wallet
    // message, the same sign in as My bets, so a caller can only
    // ever share or list their own bets. One exception, 10 Dec
    // 2026: Book Bet works without a wallet, because a booking
    // is only a saved slip, no money and no chain state. A
    // booking with no auth is saved under the anonymous user
    // row, so the share_codes wallet column, which cannot be
    // null, still has a value. The booking branch upserts that
    // row. Every other create still needs auth.
    const bodyRec = body as Record<string, unknown>;
    const isAnonymousBooking =
      bodyRec.bet_kind === 'booking' &&
      typeof bodyRec.token !== 'string' &&
      typeof bodyRec.signature !== 'string';
    const { wallet: authedWallet } = isAnonymousBooking
      ? { wallet: 'anonymous' }
      : await authenticate(body as Record<string, unknown>);
    if (action === 'create') {
      const shared = await createShare(
        authedWallet,
        (body as Record<string, unknown>).bet,
        (body as Record<string, unknown>).tx_signature,
        (body as Record<string, unknown>).position_address,
        (body as Record<string, unknown>).bet_kind,
      );
      json(res, 200, { share: shared });
      return;
    }
    const shares = await listShares(authedWallet);
    json(res, 200, { shares });
  } catch (e) {
    const reason = e instanceof Error ? e.message : 'Request failed';
    // Never leak a key or a stack trace. A bad code returns the
    // same plain reason as any other failure, "Share code not found".
    if (reason === 'Share code not found') {
      json(res, 404, { error: reason });
      return;
    }
    json(res, 400, { error: reason });
  }
}
