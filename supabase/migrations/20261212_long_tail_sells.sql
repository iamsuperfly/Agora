-- Long Tail sell history, 12 Dec 2026.
--
-- A sell burns stake from a position, so a full sell leaves a
-- zero position and the profile position list correctly drops
-- it. Without this table the sell then shows nowhere: no
-- profile history, no record of shares sold or payout, only
-- the chain transaction. One row per sell quote, confirmed in
-- place when the SellShares transaction lands.
--
-- prepare-sell writes status 'quoted' with the exact shares,
-- live price, win chance and fee from the quote the recorder
-- co-signed. record-sell verifies the landed transaction on
-- chain (instruction 13, seller signer, market, side, stake,
-- quote time, live price and the program payout log) and
-- flips the matching row to 'confirmed' with the real payout
-- and transaction signature. A sell with no quote row, for
-- example one placed before this table existed, is backfilled
-- from chain by sell-history with status 'confirmed' and
-- shares_sold null when the exact quote shares are unknown.
-- History reads confirmed rows only, so an abandoned quote
-- never shows as a sell.
--
-- RLS on, no policies, grants to service_role only, same as
-- user_markets. The browser never talks to Supabase directly:
-- the tier2 Edge Function route is the only reader and writer.

create table if not exists public.long_tail_sells (
  id bigint generated always as identity primary key,
  wallet_address text not null,
  market_address text not null,
  market_id bigint,
  series_id bigint,
  token_mint text,
  coingecko_id text,
  token_symbol text,
  token_name text,
  token_image text,
  duration_secs integer,
  side smallint not null check (side in (1, 2)),
  stake_usdc numeric(20, 6) not null check (stake_usdc > 0),
  shares_sold numeric(24, 8) check (shares_sold is null or shares_sold > 0),
  payout_usdc numeric(20, 6) check (payout_usdc is null or payout_usdc >= 0),
  min_payout_usdc numeric(20, 6) check (min_payout_usdc is null or min_payout_usdc >= 0),
  sell_price_cents numeric(20, 8) check (sell_price_cents is null or sell_price_cents >= 0),
  pool_split_percent numeric(8, 4) check (pool_split_percent is null or (pool_split_percent >= 0 and pool_split_percent <= 100)),
  win_probability numeric(10, 8) check (win_probability is null or (win_probability >= 0 and win_probability <= 1)),
  sell_fee_bps integer check (sell_fee_bps is null or (sell_fee_bps >= 0 and sell_fee_bps < 10000)),
  live_price_usd numeric(30, 12) check (live_price_usd is null or live_price_usd > 0),
  live_price_micro_usd bigint check (live_price_micro_usd is null or live_price_micro_usd > 0),
  quote_ts bigint check (quote_ts is null or quote_ts > 0),
  status text not null default 'quoted' check (status in ('quoted', 'confirmed')),
  tx_signature text unique,
  sold_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint long_tail_sells_confirmed_check check (
    status <> 'confirmed' or (tx_signature is not null and payout_usdc is not null and sold_at is not null)
  )
);

-- One quote row per exact co-signed quote, so a retried
-- prepare-sell cannot duplicate it and record-sell can match
-- the landed instruction back to its quote.
create unique index if not exists long_tail_sells_quote_key_idx
  on public.long_tail_sells (wallet_address, market_address, side, stake_usdc, quote_ts, live_price_micro_usd)
  where quote_ts is not null and live_price_micro_usd is not null;

create index if not exists long_tail_sells_wallet_sold_idx
  on public.long_tail_sells (wallet_address, sold_at desc)
  where status = 'confirmed';

create index if not exists long_tail_sells_market_idx
  on public.long_tail_sells (market_address);

alter table public.long_tail_sells enable row level security;

grant select, insert, update, delete on public.long_tail_sells to service_role;
grant usage, select on sequence public.long_tail_sells_id_seq to service_role;
