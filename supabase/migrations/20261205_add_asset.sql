-- Agora Supabase schema, migration 20261205, asset column
-- Project: Agora, Supabase project to be created
-- https://AGORA_SUPABASE_PROJECT.supabase.co
--
-- This file is the source of truth for the schema. It lives in
-- GitHub first (iamsuperfly/Agora, supabase/migrations/). The
-- Supabase dashboard only runs it, never the other way round.
-- Do not change the schema by clicking in the dashboard without
-- writing the change here first.
--
-- No secrets in this file.
--
-- Why this change exists: ETH markets, step 6, 5 Dec 2026, ETH
-- first. A bet or a leg needs to say which asset it was on,
-- SOL or ETH, so My bets can show it and the page can price a
-- mixed slip leg by leg. Before this, every row was SOL by
-- assumption, and an ETH bet would have shown as a SOL bet.
--
-- Status: written 5 Dec 2026, NOT applied to Supabase yet.
-- Apply it in the Supabase SQL Editor before ETH bets can be
-- saved with their asset live. Until then, placing an ETH bet
-- works on chain, and the server code falls back to saving the
-- row without the asset column, so SOL recording never breaks
-- between the push and this migration running. Rows saved
-- before it runs read back as SOL, which is correct, because
-- every bet before ETH was SOL.
--
-- Asset rules, decided 5 Dec 2026:
-- - asset is text, 'SOL' or 'ETH', default 'SOL', never null
--   after backfill. Old rows backfill to 'SOL'.
-- - One shared pool for both assets, so no pool column and no
--   per asset totals. The pool does not care which asset a bet
--   was on.
-- - bets.asset is the asset of the single bet. multi_legs.asset
--   is the asset of that pick, so a mixed slip keeps each leg
--   right. share_codes.asset is the asset of the first leg,
--   the summary, the full slip legs live in the legs JSONB.
-- - No check constraint is added on purpose: the server writes
--   only 'SOL' or 'ETH', and a constraint would fail the whole
--   insert on a typo instead of saving the bet. If a bad value
--   ever lands, it reads as SOL in the page, same as a missing
--   value.
-- - Linked picks stay OFF: no rule here blocks same asset same
--   direction overlapping legs. That decision is still open.

alter table public.bets
  add column if not exists asset text not null default 'SOL';

alter table public.multi_legs
  add column if not exists asset text not null default 'SOL';

alter table public.share_codes
  add column if not exists asset text not null default 'SOL';

-- Backfill, for rows written before this column existed. They
-- are all SOL: ETH markets did not exist before 5 Dec 2026.
update public.bets set asset = 'SOL' where asset is null;
update public.multi_legs set asset = 'SOL' where asset is null;
update public.share_codes set asset = 'SOL' where asset is null;

-- Index, so My bets filtered by asset, and any later per asset
-- reporting, does not scan the whole table.
create index if not exists bets_asset_idx on public.bets (asset);
create index if not exists multi_legs_asset_idx on public.multi_legs (asset);
create index if not exists share_codes_asset_idx on public.share_codes (asset);
