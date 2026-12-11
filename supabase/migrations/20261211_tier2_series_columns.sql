-- Agora Supabase schema, migration 20261211
-- Tier 2 Long Tail series columns on user_markets.
--
-- Written 11 Dec 2026, NOT applied yet. Run it in the Supabase
-- SQL Editor after 20261211_tier2_user_markets_columns.sql.
-- No secrets here, and no seed or fee amounts: seed, fees and
-- leg durations live in the Tier 2 program config account and
-- are read live at creation, never hardcoded here.
--
-- Series design: the creator pastes a token only, never a
-- duration. Agora opens one series for that token, one leg
-- per duration held in program config, read live when the
-- series is created. Each leg is its own user_markets row
-- with its own pool, close time and settlement, so legs
-- settle one by one as each leg closes.
--
-- New columns:
-- - series_id: groups the legs opened together in one
--   series, so the site and the API can list, count and
--   aggregate a series as one thing.
-- - duration_secs: the leg duration in seconds, copied from
--   program config at creation. It is deliberately not
--   constrained to a list of values here: config can change
--   the durations without a database migration.
--
-- One live series per token is enforced by the API, not by
-- the database alone. The unique partial index below stops
-- two open legs for the same token and duration, but it
-- cannot stop a second series once the short legs of the
-- first series have resolved while a longer leg is still
-- open. The API therefore checks for any live series on the
-- token before creating, and shows the live series instead
-- of opening a duplicate. The index is the backstop against
-- a race creating the same leg twice.
--
-- At most 3 live series per wallet is also enforced by the
-- API, counting distinct series_id values with open legs for
-- the creator wallet. The creator and status index below
-- supports that count, and the series_id index supports
-- grouping legs by series.
--
-- The old one live market per token index is dropped: a
-- series is several open rows for the same token at
-- different durations, which that index would refuse.
--
-- Legacy rows stay valid. The ANSEM test market row predates
-- series, so its series_id and duration_secs stay null. The
-- unique partial index only covers rows with a duration, so
-- the legacy row is outside it, and the keeper keeps
-- settling it from its recorded close time as before.

alter table public.user_markets
  add column if not exists series_id text;

alter table public.user_markets
  add column if not exists duration_secs integer;

drop index if exists public.user_markets_one_live_per_token_idx;

create unique index if not exists user_markets_one_live_leg_per_token_duration_idx
  on public.user_markets (token_mint, duration_secs)
  where status = 'open' and duration_secs is not null;

create index if not exists user_markets_series_id_idx
  on public.user_markets (series_id);

create index if not exists user_markets_creator_status_idx
  on public.user_markets (creator_wallet, status);
