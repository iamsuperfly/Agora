-- Agora Supabase schema, migration 20261208
-- Profiles, shared Top 20 lock, Tier 2 user markets,
-- tier and CoinGecko id columns, 1000 USDC cap, 12 legs.
-- Project: Agora, regcmnrlrohjnwquatgd
-- https://regcmnrlrohjnwquatgd.supabase.co
-- Region: West EU (Ireland), eu-west-1, Free plan
--
-- This file is the source of truth for the schema. It lives in
-- GitHub first (iamsuperfly/Agora, supabase/migrations/). The
-- Supabase dashboard only runs it, never the other way round.
-- Do not change the schema by clicking in the dashboard without
-- writing the change here first.
--
-- No secrets in this file. No service role key, no anon key, no
-- database password, no username, no wallet private key.
--
-- Why this change exists, decided 8 Dec 2026:
-- - Top 20 lock must be shared, not per browser. The frontend
--   localStorage lock gives every browser its own lock, so the
--   cloud browser, Superfly's phone, and every user can lock a
--   different Top 20 for the same day. top20_locks holds one
--   shared lock per Lagos calendar day, per asset class, written
--   by the server (keeper or Vercel function) at 00:00
--   Africa/Lagos, first minute of the new day. Every client
--   reads the same row. Prices stay live and refresh every
--   10 seconds, only the membership changes at midnight Lagos.
-- - Profiles hold the username a user shares instead of a
--   wallet address. A shareable bet slip image, in the SportyBet
--   style, shows the username, and only shows it if the user
--   allows it. The wallet address stays the key everywhere
--   else, the username is display only, never a secret, and
--   never a substitute for the wallet signature check.
-- - Tier 2 user created markets need their own table. A Tier 2
--   market is winner takes all, pool splits pro rata among the
--   winners, no odds, no cash out, no multi legs. The program
--   cannot check CoinGecko verification or liquidity on chain,
--   so creation is keeper or API gated server side, and this
--   table is the record the server gates against.
-- - Agora limits are 1000 USDC payout cap per slip, single and
--   multi, single max stake 20 USDC, multi max stake 50 USDC,
--   multi up to 12 legs. The multi bets migration was written
--   for Gerda at 100 USDC and 6 legs, and is corrected in its
--   own file before first apply to this project.
--
-- Status: written 8 Dec 2026, NOT applied to Supabase yet.
-- Apply it in the Supabase SQL Editor after the earlier
-- migrations, in date order. Nothing in this file has been
-- applied to project regcmnrlrohjnwquatgd yet.

-- ----------------------------------------------------------------
-- tier and coingecko_id on existing tables.
--
-- tier: 'tier1' for the curated top 20 markets, 'tier2' for a
-- user created market. Default 'tier1', so rows written before
-- Tier 2 existed read back as Tier 1, which is correct.
-- coingecko_id: the CoinGecko id of the asset, for example
-- 'bitcoin', 'ethereum', 'solana', or a token id for Tier 2.
-- It is the ranking, open price, close price, and settlement
-- source id. The old asset column holds 'SOL', 'ETH', or a
-- symbol, it cannot hold 40 assets, so coingecko_id is the
-- identifier the keeper and the frontend share.
-- multi_bets gets tier only, not coingecko_id: a slip spans
-- several assets, one id cannot describe it. Each leg in
-- multi_legs gets its own tier and coingecko_id.
-- ----------------------------------------------------------------
alter table public.bets
  add column if not exists tier text not null default 'tier1';

alter table public.bets
  add column if not exists coingecko_id text;

alter table public.multi_bets
  add column if not exists tier text not null default 'tier1';

alter table public.multi_legs
  add column if not exists tier text not null default 'tier1';

alter table public.multi_legs
  add column if not exists coingecko_id text;

alter table public.share_codes
  add column if not exists tier text not null default 'tier1';

alter table public.share_codes
  add column if not exists coingecko_id text;

alter table public.bets
  drop constraint if exists bets_tier_check;

alter table public.bets
  add constraint bets_tier_check
  check (tier in ('tier1', 'tier2'));

alter table public.multi_bets
  drop constraint if exists multi_bets_tier_check;

alter table public.multi_bets
  add constraint multi_bets_tier_check
  check (tier in ('tier1', 'tier2'));

alter table public.multi_legs
  drop constraint if exists multi_legs_tier_check;

alter table public.multi_legs
  add constraint multi_legs_tier_check
  check (tier in ('tier1', 'tier2'));

alter table public.share_codes
  drop constraint if exists share_codes_tier_check;

alter table public.share_codes
  add constraint share_codes_tier_check
  check (tier in ('tier1', 'tier2'));

create index if not exists bets_tier_idx on public.bets (tier);
create index if not exists bets_coingecko_id_idx on public.bets (coingecko_id);
create index if not exists multi_legs_coingecko_id_idx on public.multi_legs (coingecko_id);
create index if not exists share_codes_coingecko_id_idx on public.share_codes (coingecko_id);

-- ----------------------------------------------------------------
-- profiles: one row per wallet, with the username the user
-- shares instead of the wallet address.
--
-- wallet_address is the primary key, lowercase Solana address,
-- and references users, so a profile cannot exist for a wallet
-- Agora has never seen. username is unique, 3 to 30 chars,
-- letters, digits, and underscore only, no spaces, no em dash.
-- The server should store it lowercase and check uniqueness
-- before writing, because Postgres unique is case sensitive.
-- show_username_on_slip is true by default: the shareable bet
-- slip image shows the username. If false, the slip shows no
-- username at all, never the wallet address as a fallback.
-- created_at and updated_at are server times. No personal data
-- beyond the username the user chose: no email, no real name.
-- ----------------------------------------------------------------
create table if not exists public.profiles (
  wallet_address text primary key references public.users (wallet_address) on delete cascade,
  username text unique,
  show_username_on_slip boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint profiles_username_check check (
    username is null
    or (char_length(username) >= 3 and char_length(username) <= 30 and username ~ '^[A-Za-z0-9_]+$')
  )
);

create index if not exists profiles_username_idx
  on public.profiles (username);

-- ----------------------------------------------------------------
-- top20_locks: one shared Top 20 lock per Lagos calendar day,
-- per asset class. NOT per browser, NOT per user.
--
-- lock_date is the Lagos calendar day, date only, for example
-- 2026-12-08. asset_class is 'crypto' or 'stocks'. The primary
-- key is (lock_date, asset_class), so crypto and stocks each
-- have their own row for the same day. One row per day per
-- class, written by the server at 00:00 Africa/Lagos.
-- members is the locked list, JSONB, an array of 20 objects
-- with id, symbol, and name, in rank order. Only a full list
-- of exactly 20 may be written: a truncated fetch must never
-- lock a wrong membership for a whole day.
-- prices is the last known prices, JSONB, an object keyed by
-- CoinGecko id, each with priceUsd, change24h, and
-- marketCapUsd. Prices refresh live every 10 seconds in the
-- frontend, this column is only the last known snapshot, so a
-- client that loads with no fresh fetch still shows something
-- real, never a made up price.
-- created_at is when the lock was first written, updated_at
-- moves when prices are refreshed for that lock.
-- ----------------------------------------------------------------
create table if not exists public.top20_locks (
  lock_date date not null,
  asset_class text not null,
  members jsonb not null,
  prices jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (lock_date, asset_class),
  constraint top20_locks_asset_class_check check (asset_class in ('crypto', 'stocks')),
  constraint top20_locks_members_check check (jsonb_array_length(members) = 20)
);

create index if not exists top20_locks_date_idx
  on public.top20_locks (lock_date);

-- ----------------------------------------------------------------
-- user_markets: one row per Tier 2 user created market.
--
-- creator_wallet is the wallet that created the market, and
-- references users, so a market cannot be created by a wallet
-- Agora has never seen. The creator cannot bet on their own
-- market: that check is enforced server side and on chain,
-- not by this table alone.
-- coingecko_id is the CoinGecko id of the token, token_mint
-- is the Solana mint address. Both are stored, because the
-- id is the price source and the mint is the on chain token.
-- direction is the winning direction the market asks about,
-- 'yes' or 'no', for example will the token close above the
-- threshold. threshold_usd is the price to beat, close_ts is
-- the close time in seconds. status is open, resolved,
-- cancelled, or refunded. A market with no bets on one side,
-- or a token whose CoinGecko price disappears, is cancelled
-- or refunded, never settled on a guessed price.
-- pool_yes_usdc and pool_no_usdc are the staked totals per
-- side, total_pool_usdc is their sum. Winner takes all: the
-- pool splits pro rata among the winners, losers get nothing.
-- winner_side is 1 Yes or 2 No, set at resolve, null until
-- then. close_price_usd is the CoinGecko close price the
-- keeper posted, null until resolve. resolved_at is the
-- resolve time, null until then.
-- Payout cap 1000 USDC per slip applies to Tier 2 too, and
-- single max stake is 20 USDC. Those limits are enforced
-- server side and on chain, not by a check here, because a
-- slip can span several markets.
-- ----------------------------------------------------------------
create table if not exists public.user_markets (
  id uuid primary key default gen_random_uuid(),
  creator_wallet text not null references public.users (wallet_address),
  coingecko_id text not null,
  token_mint text not null,
  direction text not null,
  threshold_usd numeric(18, 6) not null,
  close_ts bigint not null,
  status text not null default 'open',
  pool_yes_usdc numeric(18, 6) not null default 0,
  pool_no_usdc numeric(18, 6) not null default 0,
  total_pool_usdc numeric(18, 6) not null default 0,
  winner_side smallint,
  close_price_usd numeric(18, 6),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  resolved_at timestamptz,
  constraint user_markets_direction_check check (direction in ('yes', 'no')),
  constraint user_markets_status_check check (status in ('open', 'resolved', 'cancelled', 'refunded')),
  constraint user_markets_threshold_check check (threshold_usd > 0),
  constraint user_markets_close_check check (close_ts > 0),
  constraint user_markets_winner_check check (winner_side is null or winner_side in (1, 2)),
  constraint user_markets_pool_check check (pool_yes_usdc >= 0 and pool_no_usdc >= 0 and total_pool_usdc >= 0)
);

create index if not exists user_markets_creator_idx
  on public.user_markets (creator_wallet);
create index if not exists user_markets_coingecko_id_idx
  on public.user_markets (coingecko_id);
create index if not exists user_markets_token_mint_idx
  on public.user_markets (token_mint);
create index if not exists user_markets_status_idx
  on public.user_markets (status);
create index if not exists user_markets_close_ts_idx
  on public.user_markets (close_ts);
create index if not exists user_markets_created_at_idx
  on public.user_markets (created_at);

-- ----------------------------------------------------------------
-- Row Level Security, closed by default, same as users and bets.
--
-- RLS is enabled on profiles, top20_locks, and user_markets.
-- With RLS on and no policy allowing an action, that action
-- is denied. Direct access from the browser, using the anon
-- key, is denied for all three tables entirely. No SELECT,
-- INSERT, UPDATE, or DELETE policy is created here on purpose.
-- Writes go through Vercel server functions using the service
-- role key, which lives server side only, in Vercel env vars,
-- never in the browser and never in this repo. The server
-- checks the signed wallet message before writing anything,
-- checks the creator is not betting on their own market, and
-- checks the Tier 2 token on CoinGecko before a market exists.
-- The username is public by the user's own choice, but it is
-- still read through the server, never by a direct anon read,
-- so a blanket anon policy is never needed.
-- ----------------------------------------------------------------
alter table public.profiles enable row level security;
alter table public.top20_locks enable row level security;
alter table public.user_markets enable row level security;

-- ----------------------------------------------------------------
-- Grants. A new table starts with no API access at all, for
-- every role, until granted explicitly. The service role key
-- bypasses RLS but does NOT bypass Postgres privilege checks,
-- so without these grants every PostgREST call fails with
-- 42501, permission denied for table. Grant read and write to
-- service_role only, never to anon, never GRANT ALL, no grant
-- to authenticated (Agora does not use Supabase Auth).
-- ----------------------------------------------------------------
grant select, insert, update, delete
  on public.profiles
  to service_role;

grant select, insert, update, delete
  on public.top20_locks
  to service_role;

grant select, insert, update, delete
  on public.user_markets
  to service_role;
