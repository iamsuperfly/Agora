-- Agora Supabase schema, migration 20261211
-- Tier 2 user_markets columns for the token check and markets
-- API (api/tier2-check.ts, api/tier2-markets.ts).
-- Project: Agora, regcmnrlrohjnwquatgd
--
-- Written 11 Dec 2026, NOT applied yet. Run it in the Supabase
-- SQL Editor after 20261208_add_profiles_top20_locks_user_markets.sql.
-- The Tier 2 API endpoints need these columns, they will answer
-- with a plain retry reason until this runs. No secrets here.
--
-- What was missing from user_markets:
-- - market_id: the on chain Tier 2 market id, u64.
-- - market_address: the on chain market PDA, unique, so the
--   same market can never be recorded twice.
-- - token_name, token_symbol, token_image: display fields from
--   CoinGecko at creation, so the site does not refetch them
--   for every list render.
-- - create_tx: the create transaction signature, for proof.
-- Start price reuses threshold_usd: a Tier 2 market asks will
-- the price close above the starting price, direction 'yes',
-- threshold is the starting price. No new column needed.
-- Status gains 'void': the Tier 2 program voids a market on a
-- rug or dead feed and refunds everyone, distinct from the
-- Tier 1 cancelled and refunded states.
-- One live market per token is enforced in the database too,
-- not only in the API: a partial unique index on token_mint
-- where status is 'open'. The API checks first and answers in
-- plain words, the index is the backstop against a race.

alter table public.user_markets
  add column if not exists market_id bigint;

alter table public.user_markets
  add column if not exists market_address text;

alter table public.user_markets
  add column if not exists token_name text;

alter table public.user_markets
  add column if not exists token_symbol text;

alter table public.user_markets
  add column if not exists token_image text;

alter table public.user_markets
  add column if not exists create_tx text;

create unique index if not exists user_markets_market_address_idx
  on public.user_markets (market_address)
  where market_address is not null;

create unique index if not exists user_markets_one_live_per_token_idx
  on public.user_markets (token_mint)
  where status = 'open';

create index if not exists user_markets_market_id_idx
  on public.user_markets (market_id);

alter table public.user_markets
  drop constraint if exists user_markets_status_check;

alter table public.user_markets
  add constraint user_markets_status_check
  check (status in ('open', 'resolved', 'cancelled', 'refunded', 'void'));
