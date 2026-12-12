// My bets, from Supabase through /api/bets.
// The browser never talks to Supabase directly and never sees a
// Supabase key. It signs a short message with its wallet, sends
// the signature to /api/bets, and the server returns only that
// wallet's bets, all of them, newest first, no row limit. The
// server pages through Supabase 1000 rows at a time in the
// background, so a wallet with more than 1000 bets still gets
// every bet back.
//
// On localhost there is no Vercel function, so these calls return
// null and the page falls back to reading the last markets from
// the chain, the same stopgap it used before Supabase.
import { apiFetch } from './api';
import type { PublicKey } from '@solana/web3.js';

export interface BetRow {
  id: string;
  wallet_address: string;
  market_address: string;
  market_id: number;
  // Asset of the bet, any symbol. Null on rows saved before
  // the asset column existed, which are all SOL.
  asset?: string | null;
  series: string;
  // Mode as stored in Supabase: 1 on every new bet, 0 on old
  // parimutuel rows from before the removal. The frontend never
  // branches on it any more, it is only the stored value.
  mode: number;
  side: number;
  stake_usdc: number;
  locked_odds_milli: number | null;
  threshold_usd: number;
  close_ts: number;
  status: string;
  payout_usdc: number | null;
  claimed: boolean;
  // Cash out amount, only for a cashed out bet. A cashed out
  // bet was sold back to the house before the market closed,
  // so its payout is this amount, not a full win or a loss.
  cashout_usdc: number | null;
  created_at: string;
  updated_at: string;
}

export interface BetAuth {
  wallet: string;
  message: string;
  signature: string;
}

// A long session token, issued at sign-in, valid 30 days, kept
// in localStorage. After sign-in the browser sends this, not a
// fresh signature, so there is no 9 minute re-sign and no per
// tab re-sign. The server checks the token, or a fresh signature
// for callers that have no token yet, like the keeper.
export interface TokenAuth {
  wallet: string;
  token: string;
}

export type ServerAuth = BetAuth | TokenAuth;

export function authMessage(wallet: string, timeSecs: number): string {
  return `Agora sign in\nWallet: ${wallet}\nTime: ${timeSecs}`;
}

function base64Encode(bytes: Uint8Array): string {
  let out = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(out);
}

// Sign the sign in message with the connected wallet. Returns
// null when the wallet cannot sign, so the caller can fall back
// to the chain instead of failing the page.
export async function signAuth(
  wallet: PublicKey,
  signMessage: ((message: Uint8Array) => Promise<Uint8Array>) | undefined,
): Promise<BetAuth | null> {
  if (!signMessage) return null;
  try {
    const timeSecs = Math.floor(Date.now() / 1000);
    const message = authMessage(wallet.toBase58(), timeSecs);
    const signed = await signMessage(new TextEncoder().encode(message));
    return { wallet: wallet.toBase58(), message, signature: base64Encode(signed) };
  } catch {
    return null;
  }
}

async function callBets(body: Record<string, unknown>): Promise<any | null> {
  if (typeof window === 'undefined') return null;
  try {
    const res = await apiFetch(
      '/api/bets',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      12_000,
      // Listing bets is a read, safe to retry once. Recording
      // is a write and only gets the timeout.
      { retry: body.action === 'list' },
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function fetchMyBets(auth: ServerAuth): Promise<BetRow[] | null> {
  const data = await callBets({ action: 'list', ...auth });
  if (!data || !Array.isArray(data.bets)) return null;
  return data.bets as BetRow[];
}

export interface BetInput {
  market_address: string;
  market_id: number;
  asset?: string;
  series: string;
  side: number;
  stake_usdc: number;
  locked_odds_milli: number | null;
  threshold_usd: number;
  close_ts: number;
}

export async function recordBet(
  auth: ServerAuth,
  bet: BetInput,
  txSignature?: string,
  positionAddress?: string,
): Promise<BetRow | null> {
  const data = await callBets({
    action: 'record',
    ...auth,
    bet,
    tx_signature: txSignature ?? null,
    position_address: positionAddress ?? null,
  });
  if (!data || !data.bet) return null;
  return data.bet as BetRow;
}

export async function refreshMarket(
  auth: ServerAuth,
  marketAddress: string,
  positionAddress?: string,
): Promise<boolean> {
  const data = await callBets({
    action: 'refresh',
    ...auth,
    market_address: marketAddress,
    position_address: positionAddress ?? null,
  });
  return data !== null;
}

// Record a cash out. The server checks the market is still open
// and the position claimed on chain, so a cash out cannot be
// faked, and it sets the saved bet to cashed_out with the amount.
// The amount may be null when the cash out was found by the
// backfill long after it happened, then only the status is saved.
export async function recordCashOut(
  auth: ServerAuth,
  bet: BetInput,
  cashoutUsdc: number | null,
  txSignature?: string,
  positionAddress?: string,
): Promise<BetRow | null> {
  const data = await callBets({
    action: 'cashout',
    ...auth,
    bet,
    cashout_usdc: cashoutUsdc,
    tx_signature: txSignature ?? null,
    position_address: positionAddress ?? null,
  });
  if (!data || !data.bet) return null;
  return data.bet as BetRow;
}

// Multi bets, through /api/multi. One row per slip, with its legs,
// saved by the server after the slip lands on chain. The browser
// never talks to Supabase directly. Same sign in as My bets, a
// session token or a signed wallet message. On localhost there is
// no Vercel function, so these calls return null and the page
// carries on without saved multi bets.
export interface MultiLegRow {
  market_address: string;
  market_id: number;
  // Asset of the leg, any symbol. Null on rows saved before
  // the asset column existed, which are all SOL.
  asset?: string | null;
  series: string;
  side: number;
  locked_odds_milli: number | null;
  threshold_usd: number;
  close_ts: number;
  result: string;
}

export interface MultiBetRow {
  id: string;
  wallet_address: string;
  multi_address: string;
  multi_id: number;
  stake_usdc: number;
  combined_odds_milli: number | null;
  capped_payout_usdc: number | null;
  status: string;
  payout_usdc: number | null;
  cashout_usdc: number | null;
  claimed: boolean;
  created_at: string;
  updated_at: string;
  legs: MultiLegRow[];
}

export interface MultiBetInput {
  multi_address: string;
  multi_id: number;
  stake_usdc: number;
  combined_odds_milli: number | null;
  capped_payout_usdc: number | null;
  legs: {
    market_address: string;
    market_id: number;
    asset?: string;
    series: string;
    side: number;
    locked_odds_milli: number | null;
    threshold_usd: number;
    close_ts: number;
  }[];
}

async function callMulti(body: Record<string, unknown>): Promise<any | null> {
  if (typeof window === 'undefined') return null;
  try {
    const res = await apiFetch(
      '/api/multi',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      12_000,
      { retry: body.action === 'list' },
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function fetchMyMultiBets(auth: ServerAuth): Promise<MultiBetRow[] | null> {
  const data = await callMulti({ action: 'list', ...auth });
  if (!data || !Array.isArray(data.multis)) return null;
  return data.multis as MultiBetRow[];
}

export async function recordMultiBet(
  auth: ServerAuth,
  bet: MultiBetInput,
  txSignature?: string,
): Promise<MultiBetRow | null> {
  const data = await callMulti({
    action: 'record',
    ...auth,
    bet,
    tx_signature: txSignature ?? null,
    position_address: bet.multi_address,
  });
  if (!data || !data.multi) return null;
  return data.multi as MultiBetRow;
}

export async function refreshMultiBet(
  auth: ServerAuth,
  multiAddress: string,
): Promise<boolean> {
  const data = await callMulti({
    action: 'refresh',
    ...auth,
    multi_address: multiAddress,
  });
  return data !== null;
}

export async function recordMultiCashOut(
  auth: ServerAuth,
  bet: MultiBetInput,
  cashoutUsdc: number | null,
  txSignature?: string,
): Promise<MultiBetRow | null> {
  const data = await callMulti({
    action: 'cashout',
    ...auth,
    bet,
    cashout_usdc: cashoutUsdc,
    tx_signature: txSignature ?? null,
    position_address: bet.multi_address,
  });
  if (!data || !data.multi) return null;
  return data.multi as MultiBetRow;
}
