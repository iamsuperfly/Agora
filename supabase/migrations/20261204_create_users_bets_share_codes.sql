-- Agora Supabase schema, migration 20261204
-- Project: Agora, Supabase project to be created
-- https://AGORA_SUPABASE_PROJECT.supabase.co
-- Region: West EU (Ireland), eu-west-1, Free plan
--
-- This file is the source of truth for the schema. It lives in
-- GitHub first (iamsuperfly/Agora, supabase/migrations/). The
-- Supabase dashboard only runs it, never the other way round.
-- Do not change the schema by clicking in the dashboard without
-- writing the change here first.
--
-- No secrets in this file. No service role key, no anon key, no
-- database password. The anon key is public by design, it is meant
-- to be in the browser, and it is not a secret. The protection is
-- the Row Level Security policies below, not the key.
--
-- Lesson from IPIN: the IPIN Supabase pots table had RLS on but
-- its policies were open to anonymous read and insert, so anyone
-- who opened the site could read every pot and plant a fake pot
-- row. Money was safe, the contract checked the owner, but the
-- table was exposed. Agora does the opposite: RLS is on and the
-- policies are closed by default. Direct writes from the browser
-- are denied. Writes go through Vercel server functions
-- (api/auth, api/bets, api/share) using the service role key,
-- which lives server side only, in Vercel env vars, never in the
-- browser and never in this repo.

-- Enable pgcrypto for gen_random_uuid(), if it is not already on.
create extension if not exists "pgcrypto";

-- ----------------------------------------------------------------
-- users: one row per wallet that has signed in to Agora.
-- wallet_address is the primary key, lowercase Solana address.
-- first_seen is when Agora first saw this wallet, last_seen is
-- the last time it signed in or bet. Totals are kept here so the
-- profile page does not have to scan the bets table every time.
-- referral_code is the short code this user shares, referred_by
-- is the wallet that referred them, if any.
-- ----------------------------------------------------------------
create table if not exists public.users (
  wallet_address text primary key,
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  total_bets integer not null default 0,
  total_volume_usdc numeric(18, 6) not null default 0,
  total_wins integer not null default 0,
  total_losses integer not null default 0,
  referral_code text unique,
  referred_by text
);

-- ----------------------------------------------------------------
-- bets: one row per single bet, saved by the server after the
-- bet lands on chain. This is the record My bets reads, so the
-- frontend does not have to scan the chain for past markets.
-- One position per bettor per market on chain, so one row per
-- wallet and market here too, enforced by the unique index.
-- mode: 0 parimutuel, 1 house.
-- side: 1 Yes, 2 No.
-- locked_odds_milli: odds x 1000, for example 2810 for 2.81x,
-- house mode only, null for parimutuel bets.
-- status: open, won, lost, claimed, refunded, cancelled.
-- payout_usdc: what the bet paid, or will pay, null until known.
-- claimed: true after the user claims, so My bets can show it.
-- ----------------------------------------------------------------
create table if not exists public.bets (
  id uuid primary key default gen_random_uuid(),
  wallet_address text not null references public.users (wallet_address),
  market_address text not null,
  market_id bigint not null,
  series text not null,
  mode smallint not null,
  side smallint not null,
  stake_usdc numeric(18, 6) not null,
  locked_odds_milli integer,
  threshold_usd numeric(18, 6) not null,
  close_ts bigint not null,
  status text not null default 'open',
  payout_usdc numeric(18, 6),
  claimed boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint bets_side_check check (side in (1, 2)),
  constraint bets_mode_check check (mode in (0, 1)),
  constraint bets_status_check check (status in ('open', 'won', 'lost', 'claimed', 'refunded', 'cancelled')),
  constraint bets_stake_check check (stake_usdc > 0)
);

-- One position per bettor per market, matching the program.
create unique index if not exists bets_wallet_market_unique
  on public.bets (wallet_address, market_address);

create index if not exists bets_wallet_address_idx
  on public.bets (wallet_address);
create index if not exists bets_market_id_idx
  on public.bets (market_id);
create index if not exists bets_status_idx
  on public.bets (status);
create index if not exists bets_created_at_idx
  on public.bets (created_at);

-- ----------------------------------------------------------------
-- share_codes: one row per shared bet. A user places a bet, gets
-- a short code, shares it, a friend opens the link, sees the same
-- bet, and can copy it. The code is the key, the bet lives here.
-- code: 6 to 10 chars, random, generated server side.
-- expires_at: market close, after that the code shows the result
-- instead of a live bet. copied_count: how many times it was copied.
-- ----------------------------------------------------------------
create table if not exists public.share_codes (
  code text primary key,
  wallet_address text not null references public.users (wallet_address),
  market_address text not null,
  market_id bigint not null,
  side smallint not null,
  stake_usdc numeric(18, 6) not null,
  locked_odds_milli integer,
  threshold_usd numeric(18, 6) not null,
  close_ts bigint not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  copied_count integer not null default 0,
  constraint share_codes_side_check check (side in (1, 2)),
  constraint share_codes_code_check check (char_length(code) >= 6 and char_length(code) <= 10),
  constraint share_codes_stake_check check (stake_usdc > 0)
);

create index if not exists share_codes_wallet_address_idx
  on public.share_codes (wallet_address);
create index if not exists share_codes_market_address_idx
  on public.share_codes (market_address);

-- ----------------------------------------------------------------
-- Row Level Security, closed by default.
--
-- RLS is enabled on all three tables. With RLS on and no policy
-- allowing an action, that action is denied. That is the point.
-- Direct access from the browser, using the anon key, is denied
-- for users and bets entirely. Share codes allow one anon read,
-- SELECT by code, and nothing else. Writes go through Vercel
-- server functions using the service role key, which bypasses RLS
-- server side, and the server checks the signed wallet message
-- before writing anything. The service role key never reaches
-- the browser.
--
-- Why no direct anon SELECT on users and bets, even for the owner?
-- Without Supabase Auth, there is no way for the database to know
-- who the caller is. An anon key is the same for everyone, so a
-- policy that says "only your own rows" cannot be enforced on it.
-- Any SELECT policy on the anon role would be open to everyone.
-- So the rule is simple: the browser does not read these tables
-- directly at all. The server reads them and returns only the
-- caller's own rows, after checking the wallet signature.
-- ----------------------------------------------------------------
alter table public.users enable row level security;
alter table public.bets enable row level security;
alter table public.share_codes enable row level security;

-- users: no direct access for anon or authenticated roles.
-- No SELECT, no INSERT, no UPDATE, no DELETE policies are created
-- here on purpose. The Vercel server, with the service role key,
-- is the only writer and reader.
-- (No policy means denied, that is the closed default.)

-- bets: same, no direct access for anon or authenticated roles.
-- No SELECT, no INSERT, no UPDATE, no DELETE policies are created
-- here on purpose. The server is the only writer and reader.

-- share_codes: one public read, nothing else.
-- Anyone with a code can read that one code, so a shared link
-- works without signing in. No anon INSERT, UPDATE, or DELETE:
-- writes are server side only.
-- The policy below allows anon SELECT. The frontend resolves a
-- shared link by filtering on the code (eq code), so it only ever
-- asks for the one code in the link. Honest limit: RLS cannot
-- tell whether the caller filtered by code, so this policy also
-- technically allows listing codes if someone queries without a
-- filter. That is accepted here because a share code row holds
-- nothing private: market, side, stake, odds and threshold are
-- all public on chain anyway, the code itself is random, and
-- there is no wallet secret or personal data in the row.
-- If that ever changes, remove this policy and resolve codes
-- through the Vercel server function instead.
--
-- Fix, 4 Dec 2026 evening: the first apply failed with
-- ERROR 42710, policy already exists, because the SQL Editor
-- paste ran the policy block twice. This migration is now
-- idempotent: DROP POLICY IF EXISTS first, so running it
-- again, in full or in part, does not fail. Tables and
-- indexes already used IF NOT EXISTS, and enabling RLS
-- twice is harmless, so the whole file is now safe to
-- re-run whether the first apply created everything,
-- created only some tables, or created nothing.
drop policy if exists share_codes_anon_select_by_code
  on public.share_codes;
create policy share_codes_anon_select_by_code
  on public.share_codes
  for select
  to anon
  using (true);

-- Note on future changes: if a direct read is ever needed, add
-- one narrow policy for it, name it, and write the reason in
-- this file first. Never add a blanket policy such as
-- "for all using (true)" for anon, that is exactly how the IPIN
-- pots table was exposed.

-- ----------------------------------------------------------------
-- What is NOT in this migration, on purpose.
-- Multi bets: a future migration only. A multi bet needs its own
-- table, or a group id on bets, plus a new program instruction.
-- Do not add multi bet columns here.
-- ETH/BTC: a future migration only. Adding ETH and BTC needs an
-- asset column on bets and share_codes, plus separate CoinGecko
-- source ids in the program. Do not add an asset column here.
-- ----------------------------------------------------------------
