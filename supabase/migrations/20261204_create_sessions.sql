-- Agora Supabase sessions, migration 20261204
-- Project: Agora, Supabase project to be created
-- https://AGORA_SUPABASE_PROJECT.supabase.co
--
-- This file is the source of truth for the schema. It lives in
-- GitHub first (iamsuperfly/Agora, supabase/migrations/). The
-- Supabase dashboard only runs it, never the other way round.
-- Do not change the schema by clicking in the dashboard without
-- writing the change here first.
--
-- No secrets in this file. No service role key, no anon key, no
-- database password, and no session token. A token is never
-- stored here at all, only its SHA-256 hash, so a stolen
-- database row cannot be used as a token.
--
-- Why this table exists: sign-in used to use the signature
-- itself as the session proof, and the server only accepted a
-- signature up to 10 minutes old, so the browser had to ask the
-- wallet to sign again every 9 minutes and in every new tab.
-- Now the server issues a session token after checking the
-- signature once at sign-in. The token is random, 32 bytes,
-- valid 30 days, tied to one wallet, and revocable. The browser
-- keeps it in localStorage, so it lasts across tabs and reloads,
-- and sends it on every call instead of signing again. After 30
-- days it expires and the wallet signs once again for a new one.
-- Signing out revokes the token server side.
--
-- token_hash is the SHA-256 hex of the token, unique. The plain
-- token is returned to the browser once, at sign-in, and never
-- written anywhere server side. A token that is revoked has a
-- revoked_at time, an expired token has an expires_at in the
-- past, and either one is rejected. last_used_at moves on every
-- successful token check, so an old unused token can be seen.
create table if not exists public.sessions (
  id uuid primary key default gen_random_uuid(),
  wallet_address text not null references public.users (wallet_address),
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  last_used_at timestamptz not null default now(),
  revoked_at timestamptz
);

create index if not exists sessions_wallet_address_idx
  on public.sessions (wallet_address);
create index if not exists sessions_token_hash_idx
  on public.sessions (token_hash);

-- Row Level Security, closed by default, same as users and bets.
-- No policy at all, so only the Vercel server, with the service
-- role key, can read or write this table. The browser never
-- talks to Supabase directly.
alter table public.sessions enable row level security;

-- Grants are a separate layer from RLS, and a new table starts
-- with no API access at all, for every role, until granted.
-- Supabase stopped auto-granting Data API access to new tables,
-- new projects from 30 May 2026, all projects from 30 Oct 2026,
-- so this grant is in this file, not assumed. Full read and
-- write to service_role only, never GRANT ALL, no grant to anon,
-- no grant to authenticated.
grant select, insert, update, delete
  on public.sessions
  to service_role;
