// Supabase Edge Function route for Agora user registration.
// Registration is not just connecting a wallet. Connecting is
// temporary, registering is signing a short message, "Sign in
// to Agora", which proves the wallet is yours. No password, no
// email, no gas, no KYC. The server checks the ed25519 signature,
// then saves the wallet in the Supabase users table, one row per
// wallet, wallet_address is the primary key.
//
// A referral code is one per-user code given at sign-up, distinct
// from the per-bet share codes. It is generated here, on first
// sign-up, stored as users.referral_code, unique. When a new user
// signs up with a referral code, referred_by is recorded on their
// users row, once, at first sign-up, and never changed after.
// Referred_by is never recorded from a share code copy.
//
// There is no incentive. Referral exists, but no payout, no
// 0.5% of win profit, that idea is on hold. If an incentive ever
// comes back, it will only ever be on the shared bet code, never
// on the sign-up referral code, so no referral payout is built
// anywhere here.
//
// The browser never talks to Supabase directly. It calls
// /api/auth on the same site, and this function talks to Supabase
// with the service role key, server side only, using the Vercel
// env vars SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (no VITE_
// prefix, so they never land in the browser bundle). The keys are
// never returned, never logged, and never appear in any response.
// The users table has RLS on and no policies at all, so only this
// function, with the service role key, can read or write it.
//
// The session returned here is a token, not the signature.
// The signed message is only the proof at sign-in, and the
// server only accepts it for 10 minutes. After that check, the
// server issues a session token, random, valid 30 days, stored
// only as a SHA-256 hash in the sessions table, tied to the
// wallet, revocable. The browser keeps the token in
// localStorage, so it lasts across tabs and reloads, and sends
// it on every profile call instead of signing again. After 30
// days it expires and the wallet signs once again for a new
// one. Signing out revokes the token server side and clears it
// locally, the wallet stays registered, it is not deleted.
//
// Actions, all POST with a JSON body:
//   register: { action, wallet, message, signature,
//               referral_code? } Verifies the signature, creates
//               the users row on first sign-up, with a fresh
//               referral code, and records referred_by only when
//               a valid referral code is supplied at first
//               sign-up. On later sign-ins it only updates
//               last_seen, and it never changes referral_code or
//               referred_by. Issues a session token, valid 30
//               days. Returns { profile, session }.
//   profile:  { action, wallet, token } or { action, wallet,
//               message, signature } Returns the profile for
//               that wallet, with totals counted fresh from the
//               bets table, and writes those totals back to the
//               users row, so the stored totals always match the
//               bets. A token call returns the same token back,
//               a signature call issues a fresh token. Returns
//               { profile, session }.
//   signout:  { action, wallet, token } Revokes the session
//               token server side. Returns { signed_out: true }.
//   username: { action, wallet, token, username, show_username }
//               Sets the profile username and whether it shows
//               on a shared slip image. The username is 3 to 30
//               chars, letters, digits and underscores only,
//               unique across wallets. The image itself is never
//               stored here: this only stores the name and the
//               toggle, the image is drawn in the browser.
//               Returns { username, show_username_on_slip }.
//
// Totals are always counted from the bets table, never added up
// step by step, so a bet can never be counted twice: a wallet
// with 3 bets, 2 won and 1 lost, always reads 3, 2, 1, however
// many times the profile is read. A cashed out bet is counted
// separately, never as a win and never as a loss.
//
// No new dependencies. Global fetch only, plus the global
// WebCrypto for ed25519 signature checks and random codes.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY =
  process.env.AGORA_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;

const PAGE_SIZE = 1000;
const AUTH_WINDOW_SECS = 600;

// Referral codes are 8 chars, from an alphabet with no
// lookalikes: no 0, no 1, no I, no O, so a code read aloud
// cannot be misread. Same alphabet as the share codes.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const REFERRAL_CODE_LEN = 8;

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
): Promise<{ wallet: string; timeSecs: number }> {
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
  return { wallet, timeSecs };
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
  // Note: this file's verifyAuth returns { wallet, timeSecs },
  // unlike api/bets and api/share where it returns the wallet
  // string, so the wallet is taken from the object, not the
  // object itself.
  const verified = await verifyAuth(body.wallet, body.message, body.signature);
  return { wallet: verified.wallet, session: null };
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
    // Never leak Postgres internals into the API response: the
    // PostgREST code/message can carry a constraint name (for
    // example sessions_wallet_address_fkey) and a Postgres code
    // (for example 23503). Log it server side only, and return
    // a generic failure to the caller.
    let detail = '';
    try {
      const parsed = JSON.parse(text);
      const code = typeof parsed.code === 'string' ? parsed.code : '';
      const msg = typeof parsed.message === 'string' ? parsed.message : '';
      detail = [code, msg].filter(Boolean).join(' ');
    } catch {
      detail = '';
    }
    console.error('Supabase request failed', res.status, detail);
    throw new Error(`Supabase request failed (${res.status})`);
  }
  if (!text) return null;
  return JSON.parse(text);
}

function makeReferralCode(): string {
  const bytes = new Uint8Array(REFERRAL_CODE_LEN);
  crypto.getRandomValues(bytes);
  let code = '';
  for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return code;
}

function cleanReferralCode(code: unknown): string | null {
  if (typeof code !== 'string') return null;
  const upper = code.trim().toUpperCase();
  if (!upper) return null;
  if (upper.length !== REFERRAL_CODE_LEN) throw new Error('Referral code not found');
  for (const ch of upper) {
    if (!CODE_ALPHABET.includes(ch)) throw new Error('Referral code not found');
  }
  return upper;
}

function publicProfile(row: any, profileRow?: any | null): any {
  return {
    wallet_address: row.wallet_address,
    first_seen: row.first_seen,
    last_seen: row.last_seen,
    total_bets: Number(row.total_bets ?? 0),
    total_volume_usdc: Number(row.total_volume_usdc ?? 0),
    total_wins: Number(row.total_wins ?? 0),
    total_losses: Number(row.total_losses ?? 0),
    total_cashed_out: Number(row.total_cashed_out ?? 0),
    // USDC won: the payout on won and claimed bets only. It is
    // not stored on the users row, it is counted fresh here, the
    // same way as total_cashed_out.
    total_won_usdc: Number(row.total_won_usdc ?? 0),
    referral_code: row.referral_code ?? null,
    referred_by: row.referred_by ?? null,
    // Username for the shareable slip image, from the profiles
    // table. Null when the user has not set one, or when the
    // profiles table has not been applied yet.
    username: profileRow?.username ?? null,
    show_username_on_slip: profileRow?.show_username_on_slip ?? true,
  };
}

// The profiles row for a wallet, or null. The profiles table
// is new, so a missing table must never break sign-in or the
// profile read: a failed read returns null and the caller
// carries on without a username.
async function findProfile(wallet: string): Promise<any | null> {
  try {
    const rows = await sb(
      `profiles?wallet_address=eq.${encodeURIComponent(wallet)}&limit=1`,
      'GET',
    );
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return rows[0];
  } catch {
    return null;
  }
}

function cleanUsername(username: unknown): string {
  if (typeof username !== 'string') throw new Error('Pick a username, 3 to 30 letters, digits or underscores');
  const name = username.trim();
  if (name.length < 3 || name.length > 30 || !/^[A-Za-z0-9_]+$/.test(name)) {
    throw new Error('Pick a username, 3 to 30 letters, digits or underscores');
  }
  return name;
}

// Set the username and the show-on-slip toggle for one wallet.
// The username is unique: another wallet with the same name
// fails with a plain message, never a database error.
async function setUsername(
  wallet: string,
  usernameRaw: unknown,
  showRaw: unknown,
): Promise<{ username: string; show_username_on_slip: boolean }> {
  const username = cleanUsername(usernameRaw);
  const show = typeof showRaw === 'boolean' ? showRaw : true;
  const taken = await sb(
    `profiles?username=eq.${encodeURIComponent(username)}&limit=1`,
    'GET',
  );
  const takenRow = Array.isArray(taken) ? taken[0] : null;
  if (takenRow && takenRow.wallet_address !== wallet) {
    throw new Error('That username is taken, pick another one');
  }
  const existing = await findProfile(wallet);
  const body = { wallet_address: wallet, username, show_username_on_slip: show };
  if (existing) {
    await sb(`profiles?wallet_address=eq.${encodeURIComponent(wallet)}`, 'PATCH', body);
  } else {
    await sb('profiles', 'POST', body);
  }
  return { username, show_username_on_slip: show };
}

async function findUser(wallet: string): Promise<any | null> {
  const rows = await sb(
    `users?wallet_address=eq.${encodeURIComponent(wallet)}&limit=1`,
    'GET',
  );
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return rows[0];
}

async function findByReferralCode(code: string): Promise<any | null> {
  const rows = await sb(
    `users?referral_code=eq.${encodeURIComponent(code)}&limit=1`,
    'GET',
  );
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return rows[0];
}

// Count totals fresh from the bets and multi_bets tables, so
// a bet can never be counted twice, and write them back to the
// users row. A cashed out bet is counted separately, never as a
// win and never as a loss. It is not written back: the users
// table has no total_cashed_out column, the count is only in
// the profile reply, so the profile read below overrides it
// from here. A multi bet slip counts as one bet, with its one
// stake, same as a single bet. USDC won is the payout_usdc on
// won and claimed rows only: a cashed out row also carries a
// payout_usdc, but that is the cash out amount, not a win, and
// a refunded or cancelled row carries the stake back, also not
// a win, so neither is added. A won bet whose payout is not
// known yet, payout_usdc null, counts as a win and adds 0
// until a refresh sets the payout.
async function syncTotals(wallet: string): Promise<{ totalBets: number; totalVolume: number; totalWins: number; totalLosses: number; totalCashedOut: number; totalWonUsdc: number }> {
  let totalBets = 0;
  let totalVolume = 0;
  let totalWins = 0;
  let totalLosses = 0;
  let totalCashedOut = 0;
  let totalWonUsdc = 0;
  for (const table of ['bets', 'multi_bets']) {
    let offset = 0;
    for (;;) {
      const rows = await sb(
        `${table}?wallet_address=eq.${encodeURIComponent(wallet)}&select=status,stake_usdc,payout_usdc&order=id.asc&limit=${PAGE_SIZE}&offset=${offset}`,
        'GET',
      );
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const row of rows) {
        totalBets += 1;
        totalVolume += Number(row.stake_usdc ?? 0);
        if (row.status === 'won' || row.status === 'claimed') {
          totalWins += 1;
          totalWonUsdc += Number(row.payout_usdc ?? 0);
        }
        if (row.status === 'lost') totalLosses += 1;
        if (row.status === 'cashed_out') totalCashedOut += 1;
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
  return { totalBets, totalVolume, totalWins, totalLosses, totalCashedOut, totalWonUsdc };
}

async function register(
  wallet: string,
  referralCodeRaw: unknown,
): Promise<any> {
  const now = new Date().toISOString();
  const existing = await findUser(wallet);
  if (existing) {
    // Already registered. Only last_seen moves, and a referral
    // code is generated only if this row never got one, for
    // example a row first made by a bet record before sign-up.
    // Referred_by is never changed after first sign-up, and a
    // referral code supplied now is ignored.
    const patch: Record<string, unknown> = { last_seen: now };
    let row = existing;
    if (!existing.referral_code) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const code = makeReferralCode();
        if (await findByReferralCode(code)) continue;
        patch.referral_code = code;
        break;
      }
      if (patch.referral_code) {
        const updated = await sb(
          `users?wallet_address=eq.${encodeURIComponent(wallet)}`,
          'PATCH',
          patch,
        );
        row = Array.isArray(updated) ? updated[0] ?? existing : existing;
      }
    } else {
      await sb(`users?wallet_address=eq.${encodeURIComponent(wallet)}`, 'PATCH', patch);
    }
    const counts = await syncTotals(wallet);
    const fresh = await findUser(wallet);
    const profileRow = await findProfile(wallet);
    const shown = publicProfile(fresh ?? row, profileRow);
    // Same as profile(): the reply uses the counts just made,
    // not a re-read that may lag the PATCH.
    shown.total_bets = counts.totalBets;
    shown.total_volume_usdc = counts.totalVolume;
    shown.total_wins = counts.totalWins;
    shown.total_losses = counts.totalLosses;
    shown.total_cashed_out = counts.totalCashedOut;
    shown.total_won_usdc = counts.totalWonUsdc;
    return shown;
  }
  // First sign-up. A referral code is only accepted here, never
  // on a later sign-in, and never from a share code copy.
  const referralCode = cleanReferralCode(referralCodeRaw);
  let referredBy: string | null = null;
  if (referralCode) {
    const referrer = await findByReferralCode(referralCode);
    if (!referrer) throw new Error('Referral code not found');
    if (referrer.wallet_address === wallet) throw new Error('You cannot use your own referral code');
    referredBy = referrer.wallet_address;
  }
  // Fresh referral code for this user, retry on collision.
  let myCode: string | null = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = makeReferralCode();
    if (await findByReferralCode(code)) continue;
    myCode = code;
    break;
  }
  if (!myCode) throw new Error('Could not make a referral code, try again');
  const row = {
    wallet_address: wallet,
    first_seen: now,
    last_seen: now,
    total_bets: 0,
    total_volume_usdc: 0,
    total_wins: 0,
    total_losses: 0,
    referral_code: myCode,
    referred_by: referredBy,
  };
  const saved = await sb('users', 'POST', row);
  const savedRow = Array.isArray(saved) ? saved[0] ?? row : row;
  return publicProfile(savedRow);
}

async function profile(wallet: string): Promise<any> {
  const existing = await findUser(wallet);
  if (!existing) throw new Error('Not signed up yet, sign in first');
  const counts = await syncTotals(wallet);
  const fresh = await findUser(wallet);
  const profileRow = await findProfile(wallet);
  const shown = publicProfile(fresh ?? existing, profileRow);
  // The reply uses the counts just made, not the stored row:
  // the PATCH above writes them back, but a re-read that lags
  // or fails must never show stale totals for this request.
  shown.total_bets = counts.totalBets;
  shown.total_volume_usdc = counts.totalVolume;
  shown.total_wins = counts.totalWins;
  shown.total_losses = counts.totalLosses;
  shown.total_cashed_out = counts.totalCashedOut;
  shown.total_won_usdc = counts.totalWonUsdc;
  return shown;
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
  if (typeof action !== 'string' || !['register', 'profile', 'signout', 'username'].includes(action)) {
    json(res, 400, { error: 'Unknown action' });
    return;
  }
  try {
    const record = body as Record<string, unknown>;
    if (action === 'signout') {
      if (typeof record.wallet !== 'string' || typeof record.token !== 'string') {
        throw new Error('Missing wallet or session');
      }
      await verifyToken(record.wallet, record.token);
      await revokeSession(record.wallet, record.token);
      json(res, 200, { signed_out: true });
      return;
    }
    const { wallet, session: tokenSession } = await authenticate(record);
    if (action === 'username') {
      // Username only: no session is created here, the caller
      // already has one. The profiles table may not be applied
      // yet, then this fails with a plain message and the
      // browser keeps the name on the device instead.
      let saved: { username: string; show_username_on_slip: boolean };
      try {
        saved = await setUsername(wallet, record.username, record.show_username_on_slip);
      } catch (e) {
        const reason = e instanceof Error ? e.message : 'Could not save the username';
        if (reason.startsWith('Supabase request failed')) {
          json(res, 400, { error: 'Username is not available yet, it will sync when Supabase is set up' });
          return;
        }
        throw e;
      }
      json(res, 200, saved);
      return;
    }
    // Register / profile first, session second. The users row
    // must exist before a session row can reference it:
    // sessions.wallet_address has a foreign key to users, so
    // creating the session first made every first-time sign-up
    // fail with a 409 foreign key error, while a wallet that
    // had placed a bet first worked, because recordBet upserts
    // the users row first. A failed register / profile now also
    // leaves no orphan session row behind.
    let user: any;
    if (action === 'register') {
      user = await register(wallet, record.referral_code);
    } else {
      user = await profile(wallet);
    }
    const session = tokenSession ?? (await createSession(wallet));
    const sessionOut = { wallet, token: session.token, expires_at: session.expires_at };
    json(res, 200, { profile: user, session: sessionOut });
    return;
  } catch (e) {
    const reason = e instanceof Error ? e.message : 'Request failed';
    // Never leak a key or a stack trace. The message is the plain
    // reason, for example "Sign in expired" or "Referral code not found".
    if (reason === 'Not signed up yet, sign in first') {
      json(res, 404, { error: reason });
      return;
    }
    json(res, 400, { error: reason });
  }
}
