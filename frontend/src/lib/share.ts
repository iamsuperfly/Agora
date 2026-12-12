// Share codes, through /api/share.
// The browser never talks to Supabase directly and never sees a
// Supabase key. Creating a code needs a session token or a signed
// wallet message, the same sign in as My bets. Opening a shared link needs no
// sign in at all, anyone with the code can see the bet, because
// a shared bet holds nothing private: market, side, stake, odds
// and threshold are all public on chain anyway.
//
// A share code is for copying one multi bet slip, nothing else.
// Single bet sharing was removed on 5 Dec 2026. There is no
// referral recording here: referred_by is a per-user code given
// at sign-up, in the user registration step, and there is no
// incentive on either code for now.
//
// On localhost there is no Vercel function, so these calls return
// null and the page carries on without share codes.
import { apiFetch } from './api';
import type { MultiBetInput, ServerAuth } from './mybets';

export interface ShareRow {
  code: string;
  wallet_address: string;
  market_address: string;
  market_id: number;
  side: number;
  stake_usdc: number;
  locked_odds_milli: number | null;
  threshold_usd: number;
  close_ts: number;
  expires_at: string;
  copied_count: number;
  link: string;
  expired?: boolean;
  market_status?: number | null;
  winning_side?: number | null;
  resolved_price_usd?: number | null;
  // Multi bet share: one code for a whole slip. The single bet
  // columns above hold the first leg as a summary, the full slip
  // is in legs, and multi_address is the on chain slip account.
  is_multi?: boolean;
  multi_address?: string | null;
  combined_odds_milli?: number | null;
  capped_payout_usdc?: number | null;
  legs?: {
    market_address: string;
    market_id: number;
    // Asset of the leg, 'SOL', 'ETH' or 'BTC'. Null on codes shared
    // before the asset column existed, which are all SOL.
    asset?: string | null;
    series: string;
    side: number;
    locked_odds_milli: number | null;
    threshold_usd: number;
    close_ts: number;
  }[];
}

async function callShare(body: Record<string, unknown>): Promise<any | null> {
  if (typeof window === 'undefined') return null;
  try {
    const res = await apiFetch(
      '/api/share',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      12_000,
      { retry: body.action === 'resolve' || body.action === 'list' },
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// Same call, but keeps the server reason instead of swallowing
// it. The old callShare returns null on any failure, so the
// page could only say "Could not make a share link, try again"
// and never say why. A multi share that fails because the slip
// was saved with no picks, for example, comes back as Bad bet,
// and the page should say that in plain words instead.
export async function callShareDetailed(
  body: Record<string, unknown>,
): Promise<{ data: any | null; error: string | null }> {
  if (typeof window === 'undefined') return { data: null, error: 'Share is not available here.' };
  try {
    const res = await apiFetch(
      '/api/share',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      12_000,
      { retry: body.action === 'resolve' || body.action === 'list' },
    );
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const reason = typeof data?.error === 'string' && data.error ? data.error : 'Share failed.';
      return { data: null, error: reason };
    }
    return { data, error: null };
  } catch {
    return { data: null, error: 'Share failed, check the connection and try again.' };
  }
}

// Share a whole multi bet slip with one code. The link is the
// same shape, /bet/<code>, and Copy this slip fills the whole
// slip, not one bet. No referral recording here either: a share
// code only copies a bet, referred_by is given at sign-up, and
// there is no incentive on either code for now.
export async function createMultiShare(
  auth: ServerAuth,
  bet: MultiBetInput,
  txSignature?: string,
): Promise<ShareRow | null> {
  const data = await callShare({
    action: 'create',
    ...auth,
    bet_kind: 'multi',
    bet,
    tx_signature: txSignature ?? null,
    position_address: bet.multi_address,
  });
  if (!data || !data.share) return null;
  return data.share as ShareRow;
}

// Book Bet, 10 Dec 2026: a code for the current unplaced slip,
// so a friend can load the same picks onto their slip and place
// it themselves. Unlike a multi share, nothing is on chain yet,
// so there is no multi address and no transaction, only the
// picks, the stake and the preview odds. The server saves it as
// a booking, multi_address null, and the friend loads it through
// the same shared bet view and the same Copy this slip.
export interface BookingBetInput {
  stake_usdc: number;
  combined_odds_milli: number | null;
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

export async function createBookingShareDetailed(
  auth: ServerAuth,
  bet: BookingBetInput,
): Promise<{ share: ShareRow | null; error: string | null }> {
  const { data, error } = await callShareDetailed({
    action: 'create',
    ...auth,
    bet_kind: 'booking',
    bet,
    tx_signature: null,
    position_address: null,
  });
  if (!data || !data.share) return { share: null, error: error ?? 'Share failed.' };
  return { share: data.share as ShareRow, error: null };
}

// Book Bet without a wallet, 10 Dec 2026: a booking is only a
// saved slip, no money and no chain state, so it needs no
// wallet. The server saves it under the anonymous user row.
export async function createBookingShareAnonymous(
  bet: BookingBetInput,
): Promise<{ share: ShareRow | null; error: string | null }> {
  const { data, error } = await callShareDetailed({
    action: 'create',
    bet_kind: 'booking',
    bet,
    tx_signature: null,
    position_address: null,
  });
  if (!data || !data.share) return { share: null, error: error ?? 'Share failed.' };
  return { share: data.share as ShareRow, error: null };
}

// Multi share with the server reason kept, so the page can say
// why it failed instead of only "Could not make a share link".
export async function createMultiShareDetailed(
  auth: ServerAuth,
  bet: MultiBetInput,
  txSignature?: string,
): Promise<{ share: ShareRow | null; error: string | null }> {
  const { data, error } = await callShareDetailed({
    action: 'create',
    ...auth,
    bet_kind: 'multi',
    bet,
    tx_signature: txSignature ?? null,
    position_address: bet.multi_address,
  });
  if (!data || !data.share) return { share: null, error: error ?? 'Share failed.' };
  return { share: data.share as ShareRow, error: null };
}

// Pull a share code out of what a user pastes: a code on its own
// like VKXBRS, or a full link like
// https://agora-alpha-nine.vercel.app/bet/VKXBRS, or the same link
// without https. Case does not matter, spaces around it do not
// matter. Returns null when nothing in the text looks like a
// 6 to 10 char code.
export function extractShareCode(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const afterBet = trimmed.split(/\/bet\//i);
  const raw = afterBet.length > 1
    ? afterBet[afterBet.length - 1]
    : trimmed.split('/').filter(Boolean).pop() ?? trimmed;
  const segment = raw.split(/[?#]/)[0].trim();
  const code = segment.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (/^[A-Z0-9]{6,10}$/.test(code)) return code;
  return null;
}

export async function resolveShare(code: string): Promise<ShareRow | null> {
  const data = await callShare({ action: 'resolve', code });
  if (!data || !data.share) return null;
  return data.share as ShareRow;
}

export async function copyShare(code: string): Promise<number | null> {
  const data = await callShare({ action: 'copy', code });
  if (!data || typeof data.copied_count !== 'number') return null;
  return data.copied_count;
}
