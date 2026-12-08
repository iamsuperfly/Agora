-- Agora Supabase schema, migration 20261204, multi bets
-- Project: Agora, regcmnrlrohjnwquatgd
-- https://regcmnrlrohjnwquatgd.supabase.co
--
-- This file is the source of truth for the schema. It lives in
-- GitHub first (iamsuperfly/Agora, supabase/migrations/). The
-- Supabase dashboard only runs it, never the other way round.
-- Do not change the schema by clicking in the dashboard without
-- writing the change here first.
--
-- No secrets in this file.
--
-- Why this change exists: a multi bet is one slip with several
-- picks, one stake, combined odds that multiply, and a max payout
-- of 1000 USDC per slip. A single bet row cannot hold it, because
-- a slip spans several markets. So a multi bet gets its own
-- tables, multi_bets with one row per slip and multi_legs with
-- one row per pick, and share_codes gets columns so one code can
-- share a whole slip.
--
-- Status: written 4 Dec 2026 for Gerda, corrected 8 Dec 2026
-- for Agora before first apply: cap 100 USDC to 1000 USDC,
-- legs 6 to 12. NOT applied to Supabase yet.
-- Apply it in the Supabase SQL Editor before multi bets can be
-- saved or shared live. Until then, placing a multi bet works on
-- chain, but My bets will not save the slip and sharing it will
-- fail server side.
--
-- Multi bet rules, decided 4 Dec 2026:
-- - 2 to 12 legs per slip, one pick per market, one stake.
-- - Combined odds multiply, payout is stake x combined odds,
--   capped at 1000 USDC per slip. The cap is per slip, it is not
--   the pool target: the house pool has no target.
-- - All legs must win. One loss ends the slip, the stake stays
--   in the house pool. Claim only when every leg has won.
-- - A leg on a cancelled market is void and removed from the
--   maths. All legs void means a full stake refund.
-- - Cash out sells the whole slip back before any leg closes,
--   at the current combined odds, minus a 5 percent cut.
-- - No referral incentive: no payout, no 0.5 percent, that idea
--   is on hold. An incentive, if it ever comes back, will only
--   ever be on the shared bet code, never on the sign-up
--   referral code.

-- ----------------------------------------------------------------
-- multi_bets: one row per slip, saved by the server after the
-- slip lands on chain. This is the record My bets reads for
-- multi bets, so the frontend does not have to scan the chain
-- for past slips.
-- multi_address is the on chain MultiBet account, one per slip.
-- multi_id is the slip id the bettor passed at placement.
-- combined_odds_milli: combined odds x 1000, for example 4815
-- for 4.82x. capped_payout_usdc: the most the slip can pay,
-- stake x combined odds capped at 1000 USDC.
-- status: open, won, lost, claimed, refunded, cashed_out.
-- payout_usdc: what the slip paid, or will pay, null until known.
-- claimed: true after the user claims or cashes out, so My bets
-- can show it.
-- ----------------------------------------------------------------
create table if not exists public.multi_bets (
  id uuid primary key default gen_random_uuid(),
  wallet_address text not null references public.users (wallet_address),
  multi_address text not null,
  multi_id bigint not null,
  stake_usdc numeric(18, 6) not null,
  combined_odds_milli integer,
  capped_payout_usdc numeric(18, 6),
  status text not null default 'open',
  payout_usdc numeric(18, 6),
  cashout_usdc numeric(18, 6),
  claimed boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint multi_bets_status_check check (status in ('open', 'won', 'lost', 'claimed', 'refunded', 'cashed_out')),
  constraint multi_bets_stake_check check (stake_usdc >= 1 and stake_usdc <= 50),
  constraint multi_bets_payout_check check (capped_payout_usdc is null or capped_payout_usdc <= 1000)
);

-- One slip per wallet and multi account, matching the program:
-- the multi PDA is one per bettor and slip id.
create unique index if not exists multi_bets_wallet_multi_unique
  on public.multi_bets (wallet_address, multi_address);

create index if not exists multi_bets_wallet_address_idx
  on public.multi_bets (wallet_address);
create index if not exists multi_bets_status_idx
  on public.multi_bets (status);
create index if not exists multi_bets_created_at_idx
  on public.multi_bets (created_at);

-- ----------------------------------------------------------------
-- multi_legs: one row per pick in a slip, 2 to 12 per slip.
-- result: pending, won, lost, void. A leg is void when its
-- market was cancelled. The server updates each leg result from
-- the chain when the slip is refreshed.
-- ----------------------------------------------------------------
create table if not exists public.multi_legs (
  id uuid primary key default gen_random_uuid(),
  multi_bet_id uuid not null references public.multi_bets (id) on delete cascade,
  leg_index smallint not null,
  market_address text not null,
  market_id bigint not null,
  series text not null,
  side smallint not null,
  locked_odds_milli integer,
  threshold_usd numeric(18, 6) not null,
  close_ts bigint not null,
  result text not null default 'pending',
  created_at timestamptz not null default now(),
  constraint multi_legs_side_check check (side in (1, 2)),
  constraint multi_legs_result_check check (result in ('pending', 'won', 'lost', 'void'))
);

create unique index if not exists multi_legs_bet_leg_unique
  on public.multi_legs (multi_bet_id, leg_index);

create index if not exists multi_legs_market_address_idx
  on public.multi_legs (market_address);

-- ----------------------------------------------------------------
-- share_codes: one code can now share a whole multi bet slip.
-- is_multi: true for a slip, false for a single bet.
-- multi_address: the on chain MultiBet account, for a slip.
-- legs: the full slip as JSON, one object per leg with market,
-- side, locked odds, threshold and close.
-- combined_odds_milli and capped_payout_usdc: the slip totals.
-- For a multi row, the single bet columns hold the first leg as
-- a summary, so an old reader still sees a real market, side,
-- stake, odds and threshold. The legs column holds the full slip.
-- expires_at for a multi row is the last leg close, not the first.
-- ----------------------------------------------------------------
alter table public.share_codes
  add column if not exists is_multi boolean not null default false;

alter table public.share_codes
  add column if not exists multi_address text;

alter table public.share_codes
  add column if not exists legs jsonb;

alter table public.share_codes
  add column if not exists combined_odds_milli integer;

alter table public.share_codes
  add column if not exists capped_payout_usdc numeric(18, 6);

create index if not exists share_codes_multi_address_idx
  on public.share_codes (multi_address);

-- ----------------------------------------------------------------
-- Row Level Security, closed by default, same as bets.
--
-- RLS is enabled on both new tables. With RLS on and no policy
-- allowing an action, that action is denied. Direct access from
-- the browser, using the anon key, is denied for multi_bets and
-- multi_legs entirely. Writes go through the Vercel server
-- function (api/multi) using the service role key, which lives
-- server side only, in Vercel env vars, never in the browser and
-- never in this repo. No policy is created here on purpose.
-- ----------------------------------------------------------------
alter table public.multi_bets enable row level security;
alter table public.multi_legs enable row level security;

-- ----------------------------------------------------------------
-- Grants. A new table starts with no API access at all, for
-- every role, until granted explicitly. The service role key
-- bypasses RLS but does NOT bypass Postgres privilege checks,
-- so without these grants every PostgREST call fails with
-- 42501, permission denied for table. Grant read and write to
-- service_role only, never to anon, never GRANT ALL.
-- No grant change for share_codes: service_role already has
-- full read and write on it from the grants migration, and the
-- new columns need no new grant.
-- ----------------------------------------------------------------
grant select, insert, update, delete
  on public.multi_bets
  to service_role;

grant select, insert, update, delete
  on public.multi_legs
  to service_role;
