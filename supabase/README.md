# Agora Supabase

Project: Agora
Project URL: https://regcmnrlrohjnwquatgd.supabase.co
Project ref: regcmnrlrohjnwquatgd
Region: West EU (Ireland), eu-west-1
Plan: Free, Nano
Account: sendamailtosuperfly@gmail.com
Status: project created 8 Dec 2026, schema applied and live.
Apply the migrations in date order before any bet, market,
profile, or Top 20 lock is written, so there is no backfill
later. The cashed out migration and the multi bets migration
are corrected for Agora before first apply: cap 1000 USDC
per slip, multi up to 12 legs, not Gerda's 100 USDC and 6 legs.

## Edge Function API

`functions/agora-api/` serves every Agora `/api` route from
Supabase Edge Functions. The public base is
`https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api`,
so the Market API base is that URL plus `/api/v1`. The Vercel
site is static only. JWT verification is off for this function
because each route runs its own wallet, API key or cron secret
checks. Server secrets live in Edge Function secrets, never in
GitHub: `HELIUS_API_KEY`, `COINGECKO_API_KEY`,
`DEPLOY_WALLET_SECRET`, `CRON_SECRET`, `AGORA_API_BASE` and
`AGORA_SERVICE_ROLE_KEY`. The last one holds the legacy
service role key so Market API keys issued before the move
keep working.

## What lives here

`migrations/` holds the schema, one SQL file per change, in date
order. The file in GitHub is the source of truth. The Supabase
dashboard only runs it, never the other way round. Do not change
the schema by clicking in the dashboard without writing the
change here first.

Current migrations, apply in order:

- `migrations/20261204_create_users_bets_share_codes.sql`
  Creates `users`, `bets`, and `share_codes`, with indexes and
  Row Level Security enabled on all three.
- `migrations/20261204_grant_api_access.sql`
  Grants the Data API roles access to those tables. Without it
  every call fails with 403, "permission denied for table". See
  the grants note below.
- `migrations/20261204_create_sessions.sql`
  Creates `sessions`, one row per sign-in token, with the token
  hash, the wallet, an expiry 30 days out, and a revoked time.
  RLS on, no policies, grant to `service_role` only, in the
  same file. Apply it after the grants file. Without it, sign-in
  works for 10 minutes only, because no token can be stored.
- `migrations/20261204_add_cashed_out.sql`
  Adds status `cashed_out` and a `cashout_usdc` column to
  `bets`. A cash out is a bet sold back to the house before the
  market closes, and its payout is the cash out amount, not a
  full win or a loss. Without it, a later refresh rewrites a
  cashed out bet as a win or a loss. No RLS or grant change:
  `service_role` already has full read and write on `bets`.
  Apply it after the sessions file.
- `migrations/20261204_add_multi_bets.sql`
  Creates `multi_bets` and `multi_legs`, one row per slip and
  one row per pick, and adds `is_multi`, `multi_address`,
  `legs`, `combined_odds_milli` and `capped_payout_usdc` to
  `share_codes`, so one code can share a whole slip. RLS on,
  no policies, grants to `service_role` only, in the same file.
  Agora values, corrected 8 Dec 2026 before first apply: cap
  1000 USDC per slip, 2 to 12 legs per slip, multi max stake
  50 USDC, single max stake 20 USDC. NOT applied yet: apply
  it after the cashed out file, before multi bets can be saved
  or shared live. Until then, placing a multi bet works on
  chain, but My bets will not save the slip and sharing it will
  fail server side.
- `migrations/20261211_tier2_user_markets_columns.sql` and
  `migrations/20261211_tier2_series_columns.sql`
  Long Tail series columns on `user_markets`: series id,
  duration, pool totals and visibility fields.
- `migrations/20261212_long_tail_sells.sql`
  Creates `long_tail_sells`, the Long Tail sell history
  record. One row per sell quote, confirmed in place when the
  SellShares transaction lands. RLS on, no policies, grants to
  `service_role` only, in the same file. Applied 12 Dec 2026.
- `migrations/20261208_add_profiles_top20_locks_user_markets.sql`
  Adds `tier` and `coingecko_id` to `bets`, `multi_bets`,
  `multi_legs`, and `share_codes`, and creates `profiles`,
  `top20_locks`, and `user_markets`. RLS on, no policies,
  grants to `service_role` only, in the same file. NOT applied
  yet: apply it last, after the multi bets file, before any
  profile, Top 20 lock, or Tier 2 market is written.

## What each table is for, in plain language

- `users`: one row per wallet that has signed in to Agora. The
  wallet address is the key. It keeps when Agora first saw the
  wallet, when it was last seen, how many bets it placed, how
  much it staked in total, how many wins and losses, and its
  referral code.
- `bets`: one row per single bet, saved by the server after the
  bet lands on chain. This is the record My bets reads, so the
  site does not have to scan the chain for past markets. One row
  per wallet and market, because the program allows one position
  per bettor per market. It keeps the market, the time frame
  (30m, 1h, 4h, 1d), the mode (parimutuel or house), the side
  (Yes or No), the stake, the locked odds, the threshold, the
  close time, the result, and whether it was claimed. A bet sold
  back to the house before close has status `cashed_out` and its
  amount in `cashout_usdc`, so a later refresh never rewrites it
  as a full win or a loss.
- `sessions`: one row per sign-in token. The plain token is
  never stored, only its SHA-256 hash, so a stolen row cannot
  be used as a token. A token is valid 30 days, tied to one
  wallet, and revocable: signing out sets `revoked_at`, and a
  revoked or expired token is rejected. The browser keeps the
  token in localStorage and sends it instead of signing again.
- `share_codes`: one row per shared bet. A user places a bet,
  gets a short code, shares it, and a friend opens the link,
  sees the same bet, and can copy it. The code is the key. It
  keeps the market, side, stake, odds, threshold, and close
  time, and it expires at market close. A multi bet share is
  the same shape: one code for a whole slip, the full slip in
  `legs`, the first leg as a summary in the single bet columns,
  and the code expires when the last leg closes.
- `multi_bets`: one row per multi bet slip, saved by the server
  after the slip lands on chain. It keeps the slip account, the
  slip id, the stake, the combined odds, the capped payout, the
  status, and the payout. One row per wallet and slip account.
- `multi_legs`: one row per pick in a slip, 2 to 12 per slip. It
  keeps the market, the time frame, the side, the locked odds,
  the threshold, the close time, and the result, pending, won,
  lost or void. A leg is void when its market was cancelled.
- `profiles`: one row per wallet, with the username the user
  shares instead of the wallet address, and
  `show_username_on_slip`, true by default. The shareable bet
  slip image shows the username only if the user allows it, and
  never shows the wallet address as a fallback.
- `top20_locks`: one shared Top 20 lock per Lagos calendar day,
  per asset class, crypto or stocks. One row per day per class,
  members is the locked list of 20, prices is the last known
  snapshot. This replaces the per browser localStorage lock.
- `user_markets`: one row per Tier 2 user created market, with
  creator wallet, CoinGecko id, token mint, direction, threshold,
  close time, status, and pool totals per side. Winner takes all,
  pool splits pro rata among the winners.
- `long_tail_sells`: one row per Long Tail sell. A full sell
  leaves a zero position, which the profile position list
  drops, so without this table the sell showed nowhere.
  `prepare-sell` writes status `quoted` with the exact shares,
  live price, win chance, pool split and sell fee from the
  co-signed quote. `record-sell` verifies the landed
  SellShares transaction on chain, seller signer, market,
  side, stake, quote time, live price and the program payout
  log, then flips the row to `confirmed` with the real payout,
  sell price per share, transaction signature and sold time.
  `sell-history` reads confirmed rows for a wallet, newest
  first, and first backfills any unrecorded sell by scanning
  recent wallet transactions, so sells placed before this
  table existed still land in profile history. An abandoned
  quote stays `quoted` and never shows as a sell. The chain
  transaction is the authority for seller, stake and payout,
  never the caller.

What is NOT in this migration, on purpose:
- ETH and BTC: a future migration only. Adding ETH and BTC needs
  an asset column on bets and share codes, plus separate
  CoinGecko source ids in the program.

## How the tables are protected

Row Level Security is on for all three tables, and the policies
are closed by default. With RLS on and no policy allowing an
action, that action is denied.

- `users`: no direct access for anyone using the anon key. No
  SELECT, INSERT, UPDATE, or DELETE policy. The Vercel server,
  with the service role key, is the only reader and writer.
- `bets`: same, no direct access for anyone using the anon key.
  The server is the only reader and writer.
- `share_codes`: one public read only, anon SELECT by code, so
  a shared link works without signing in. No anon INSERT,
  UPDATE, or DELETE. Writes are server side only. Honest limit:
  RLS cannot tell whether the caller filtered by code, so the
  SELECT policy also technically allows listing codes. That is
  accepted because a share code row holds nothing private: the
  market, side, stake, odds, and threshold are all public on
  chain anyway, the code is random, and there is no personal
  data in the row.

Why this is closed: the anon key is public by design, it is
meant to be in the browser, and it is not a secret. The
protection is the policies, not the key. IPIN's pots table had
RLS on but its policies were open to anonymous read and insert,
so anyone who opened the site could read every pot and plant a
fake pot row. Agora does the opposite: closed by default, and
the server checks the signed wallet message before writing
anything.

The service role key, the anon key, and the database password
are never in this repo, never in the SQL, and never in this
README. The service role key lives server side only, in Supabase Edge
Function secrets. `long_tail_sells` follows the same rule: RLS
on, no policies, `service_role` grant only, and the tier2 Edge
Function route is the only reader and writer.

## Grants: why the tables need them, not just RLS

Grants and RLS are separate layers. A grant decides whether a
role can touch a table at all. RLS decides which rows it sees.
The service role key bypasses RLS, but it does NOT bypass
Postgres privilege checks, so without a grant even the service
role gets 42501, "permission denied for table".

Supabase stopped auto-granting Data API access to new tables:
new projects from 30 May 2026, all projects from 30 Oct 2026.
A new table in `public` now starts with no API access at all,
for every role, until it is granted explicitly. The Agora
project was created in December 2026 and the tables were
created 4 Dec 2026, after that change, so none of them had
any grant. That is why the keeper's post-settle refresh failed
on 4 Dec 2026 at 20:30 WAT with 403 on both resolved markets,
and why a plain list call failed the same way: the signature
checked out, the chain read worked, and the first Supabase
call failed. An RLS denial would look different, an empty
result, or "new row violates row-level security policy", not
"permission denied".

The grants in `20261204_grant_api_access.sql` are narrow on
purpose: full read and write on all three tables to
`service_role` only, and SELECT on `share_codes` only to
`anon`, so the one anon SELECT policy can actually run. No
grant to `anon` on `users` or `bets`, no grant to
`authenticated` (Agora does not use Supabase Auth), never
GRANT ALL. RLS stays on exactly as before.

## How to apply

Apply the migrations in order, all of them, none applied yet
to this project. The 4 Dec 2026 apply dates in the Gerda copy
were for Gerda, not for Agora project regcmnrlrohjnwquatgd.
Order: create users, bets, share codes, then grants, then
sessions, then cashed out, then multi bets, then the asset
column, then 20261208 profiles, Top 20 locks, user markets.
Grants take effect immediately, no Vercel redeploy is needed
for them.

Option 1, dashboard (simplest, no install):

1. Open the project dashboard.
2. Open the SQL Editor.
3. Open `migrations/20261204_create_users_bets_share_codes.sql`
   from this repo, copy the whole file, paste it into the SQL
   Editor, and run it.
4. Then open `migrations/20261204_grant_api_access.sql`, copy
   the whole file, paste it into a new query, and run it.
5. Then open `migrations/20261204_create_sessions.sql`, copy
   the whole file, paste it into a new query, and run it.
6. Then open `migrations/20261204_add_cashed_out.sql`, copy
   the whole file, paste it into a new query, and run it.
7. Then open `migrations/20261204_add_multi_bets.sql`, copy
   the whole file, paste it into a new query, and run it.
8. Then open `migrations/20261205_add_asset.sql`, copy the
   whole file, paste it into a new query, and run it.
9. Then open `migrations/20261208_add_profiles_top20_locks_user_markets.sql`,
   copy the whole file, paste it into a new query, and run it.
10. Check the Tables page: `users`, `bets`, `share_codes`,
   `sessions`, `multi_bets`, `multi_legs`, `profiles`,
   `top20_locks`, and `user_markets` should all be there, with
   RLS enabled, and `bets` should have `cashout_usdc`,
   `tier`, and `coingecko_id` columns.

Option 2, Supabase CLI:

1. Install the Supabase CLI and link the project.
2. Put this file in `supabase/migrations/` (it is already there
   in the repo).
3. Run the migration with the CLI. Do not edit the file after
   it has been applied; write a new migration file instead.

After applying, verify in the dashboard: nine tables, RLS on
for each, one policy only, `share_codes_anon_select_by_code`
on `share_codes`, no policies on `users`, `bets`,
`sessions`, `multi_bets`, `multi_legs`, `profiles`,
`top20_locks`, or `user_markets`, and the indexes listed in the migration files. Then
verify live: a signed call to `/api/bets` list must return 200,
not 403, and a sign-in must return a session token that still
works for a profile call the next day, with no fresh sign.
