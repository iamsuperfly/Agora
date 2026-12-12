// User registration, through /api/auth.
// Registration is not just connecting a wallet. Connecting is
// temporary, registering is signing a short message, "Sign in to
// Agora", which proves the wallet is yours. No password, no email,
// no gas, no KYC.
//
// The signed message is only the proof at sign-in. After that
// check, the server issues a session token, random, valid 30
// days, stored only as a hash server side, tied to the wallet,
// revocable. The browser keeps the token in localStorage, so it
// lasts across tabs and reloads, and sends it on every call
// instead of signing again. There is no 9 minute re-sign and no
// per tab re-sign. After 30 days the token expires and the wallet
// signs once again for a new one. Signing out revokes the token
// server side and clears it locally, the wallet stays registered,
// it is not deleted.
//
// A referral code is one per-user code given at sign-up, distinct
// from the per-bet share codes. A new user can sign up with one,
// it is recorded once, at first sign-up, and never changed after.
// There is no incentive on it, and no referral payout anywhere.
//
// On localhost there is no Vercel function, so these calls return
// null and the page carries on without registration.
import { apiFetch } from './api';
import type { BetAuth, ServerAuth } from './mybets';

export interface Profile {
  wallet_address: string;
  first_seen: string;
  last_seen: string;
  total_bets: number;
  total_volume_usdc: number;
  total_wins: number;
  total_losses: number;
  // Cashed out bets, counted separately, never as a win and
  // never as a loss.
  total_cashed_out: number;
  // USDC won: the payout on won and claimed bets only, from
  // Supabase, counted fresh on every profile read. A cashed out
  // bet adds nothing here, its cash out amount is not a win.
  total_won_usdc: number;
  referral_code: string | null;
  referred_by: string | null;
  // Username for the shareable slip image, from the profiles
  // table in Supabase. Null when the user has not set one.
  // The image is drawn in the browser and never stored, this
  // is only the name and the toggle.
  username: string | null;
  show_username_on_slip: boolean;
}

export interface Session {
  wallet: string;
  token: string;
  expires_at: string;
}

export interface SignedIn {
  profile: Profile;
  session: Session;
  auth: BetAuth | null;
}

const SESSION_KEY = 'agora.session.v1';
const USERNAME_KEY = 'agora.username.v1';
const SHOW_USERNAME_KEY = 'agora.show_username.v1';

// Username saved on this device, as a fallback until the
// profiles table in Supabase is applied and the server can
// store it. The server is the source of truth once it answers,
// this device copy only fills the gap before then. The image
// itself is never stored anywhere, only the name.
export function loadLocalUsername(): { username: string; showUsername: boolean } {
  if (typeof window === 'undefined') return { username: '', showUsername: true };
  try {
    return {
      username: window.localStorage.getItem(USERNAME_KEY) ?? '',
      showUsername: window.localStorage.getItem(SHOW_USERNAME_KEY) !== 'false',
    };
  } catch {
    return { username: '', showUsername: true };
  }
}

export function saveLocalUsername(username: string, showUsername: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(USERNAME_KEY, username);
    window.localStorage.setItem(SHOW_USERNAME_KEY, showUsername ? 'true' : 'false');
  } catch {
    // Storage is best effort, the name still shows this session.
  }
}

// Save the username and toggle on the server, in the profiles
// table. Returns the saved values, or null when the server
// cannot save them yet, for example before the profiles table
// is applied. The caller keeps the local copy in that case.
export async function updateUsername(
  auth: Session | ServerAuth,
  username: string,
  showUsername: boolean,
): Promise<{ username: string; show_username_on_slip: boolean } | null> {
  const body =
    'token' in auth
      ? { action: 'username', wallet: auth.wallet, token: auth.token, username, show_username_on_slip: showUsername }
      : { action: 'username', ...auth, username, show_username_on_slip: showUsername };
  const data = await callAuth(body);
  if (!data || typeof data.username !== 'string') return null;
  return { username: data.username, show_username_on_slip: data.show_username_on_slip !== false };
}

async function callAuth(body: Record<string, unknown>): Promise<any | null> {
  if (typeof window === 'undefined') return null;
  try {
    const res = await apiFetch(
      '/api/auth',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      12_000,
      // Reading the profile is safe to retry once. Register
      // and username writes only get the timeout.
      { retry: body.action === 'profile' },
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function storeSession(signedIn: SignedIn): void {
  try {
    window.localStorage.setItem(SESSION_KEY, JSON.stringify(signedIn));
  } catch {
    // Storage is best effort, the sign-in still stands.
  }
}

// Sign in, or sign up on first sign-in. The referral code is
// optional, and only counts on a first sign-up. A bad code fails
// the sign-up, so a mistyped code is never silently dropped.
export async function signIn(auth: BetAuth, referralCode?: string): Promise<SignedIn | null> {
  const code = typeof referralCode === 'string' && referralCode.trim() ? referralCode.trim() : undefined;
  const data = await callAuth({
    action: 'register',
    ...auth,
    referral_code: code ?? null,
  });
  if (!data || !data.profile || !data.session || !data.session.token) return null;
  const signedIn: SignedIn = { profile: data.profile as Profile, session: data.session as Session, auth };
  storeSession(signedIn);
  return signedIn;
}

// Refresh the profile with the session token, no fresh sign
// needed. A token that has expired or been revoked returns null.
// A fresh signature works too, for a wallet that has no token
// yet, and the server issues a token for it in return.
export async function fetchProfile(auth: Session | ServerAuth): Promise<SignedIn | null> {
  const body =
    'token' in auth
      ? { action: 'profile', wallet: auth.wallet, token: auth.token }
      : { action: 'profile', ...auth };
  const data = await callAuth(body);
  if (!data || !data.profile || !data.session || !data.session.token) return null;
  const signedIn: SignedIn = { profile: data.profile as Profile, session: data.session as Session, auth: null };
  storeSession(signedIn);
  return signedIn;
}

// The stored sign-in, from localStorage, while the token is
// still valid. A stored signature from the old 9 minute session
// has no token, so it is ignored and the wallet signs once more.
export function storedSignIn(wallet: string): SignedIn | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SignedIn;
    if (!parsed || !parsed.profile || !parsed.session || !parsed.session.token) return null;
    if (parsed.session.wallet !== wallet) return null;
    if (new Date(parsed.session.expires_at).getTime() <= Date.now()) return null;
    return { ...parsed, auth: null };
  } catch {
    return null;
  }
}

// Sign out: revoke the token server side, then clear it locally.
export async function signOut(session?: Session | null): Promise<void> {
  if (typeof window === 'undefined') return;
  if (session?.token) {
    try {
      await apiFetch(
        '/api/auth',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'signout', wallet: session.wallet, token: session.token }),
        },
        8_000,
      );
    } catch {
      // The token is cleared locally below either way.
    }
  }
  try {
    window.localStorage.removeItem(SESSION_KEY);
  } catch {
    // Nothing stored, nothing to clear.
  }
}
