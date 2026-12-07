-- Agora Supabase grants, migration 20261204 (second file)
-- Project: Agora, Supabase project to be created
-- https://AGORA_SUPABASE_PROJECT.supabase.co
--
-- Why this file exists: the first migration created the tables with
-- RLS and policies but no GRANTs, and every call from /api/bets
-- failed with 403, "permission denied for table bets".
--
-- Supabase stopped auto-granting Data API access to new tables:
-- new projects from 30 May 2026, all projects from 30 Oct 2026.
-- A new table in public now starts with no API access at all, for
-- every role, until it is granted explicitly. The Agora project was
-- created in December 2026 and the tables were created 4 Dec 2026,
-- so none of them had any grant.
--
-- Grants and RLS are separate layers. A grant decides whether a
-- role can touch a table at all. RLS decides which rows it sees.
-- The service role key bypasses RLS, but it does NOT bypass
-- Postgres privilege checks, so without a grant even the service
-- role gets 42501, "permission denied for table". An RLS denial
-- would look different: an empty result, or "new row violates
-- row-level security policy", not "permission denied".
--
-- Narrow grants only, never GRANT ALL, never to anon on user data.
-- RLS stays on, exactly as in the first migration, and the one
-- anon SELECT policy on share_codes stays the only anon policy.

-- The server, /api/bets and /api/share, talks to Supabase with the
-- service role key, server side only. It needs full read and write
-- on all three tables, and nothing else.
grant select, insert, update, delete on public.users to service_role;
grant select, insert, update, delete on public.bets to service_role;
grant select, insert, update, delete on public.share_codes to service_role;

-- Anon needs SELECT on share_codes only, so the one anon SELECT
-- policy, read a shared bet by code, can actually run. Without
-- this grant the policy never gets a chance to run and the API
-- returns 403. No anon grant on users or bets: those stay closed,
-- reads and writes go through the Vercel server only.
grant select on public.share_codes to anon;

-- No grant to authenticated: Agora does not use Supabase Auth,
-- there is no signed-in Supabase user, so that role needs nothing.
