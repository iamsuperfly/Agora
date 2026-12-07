-- Agora Supabase schema, migration 20261204, cashed out bets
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
-- Why this change exists: a cash out is a house mode bet sold
-- back to the house before the market closes. The program marks
-- the position claimed and pays the cash out value from the pool.
-- Before this migration the bets table had no status for it, only
-- open, won, lost, claimed, refunded, cancelled, and no column
-- for the amount. When the market later resolved, the refresh
-- wrote the bet as a full win, stake times locked odds, or a
-- loss, even though the bettor had already taken the smaller
-- cash out. The profile then overstated the winnings, or counted
-- a cashed out bet as a plain loss.
--
-- This migration adds status 'cashed_out' and a cashout_usdc
-- column to public.bets. A cashed out row keeps its stake, its
-- locked odds, and the cash out amount in cashout_usdc and in
-- payout_usdc, and claimed true. The refresh never overwrites
-- a cashed out row. Profile totals count a cashed out bet
-- separately, never as a win and never as a loss.
alter table public.bets
  add column if not exists cashout_usdc numeric(18, 6);

alter table public.bets
  drop constraint if exists bets_status_check;

alter table public.bets
  add constraint bets_status_check
  check (status in ('open', 'won', 'lost', 'claimed', 'refunded', 'cancelled', 'cashed_out'));

-- RLS and grants do not change. RLS is already on for bets,
-- with no policies, and service_role already has full read and
-- write on bets from the grants migration, so no new grant is
-- needed for this column.
