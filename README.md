# Agora

Agora is a prediction market on Solana, built for the Long Tail hackathon, Consumer Apps track. It is a clean rebuild from Gerda code, not a fork of the Gerda repo, with a new program, a new settlement path, and CoinGecko API data at its core.

Data by CoinGecko API.

## What it is

Tier 1: the top 20 crypto by market cap, stablecoins, wrapped tokens and staked tokens filtered out, plus the top 20 stocks by tokenized market cap, in 24 hour markets. Gerda style betting: odds, cash out, and multi bets. One market per asset per day, closing at 00:00 UTC.

Tier 2: any user can create a market on any CoinGecko verified Solana token. Winner takes all. Winners split the pool pro rata to stake. No odds, no cash out, no multi bet legs.

This is a new feature built from 1 Dec 2026, based on Gerda code, with a new program and a new settlement path. Gerda settled on an on-chain oracle. Agora settles on a posted CoinGecko close price.

## Limits

Limits live in a config account on chain, so they can change without a redeploy. Every bet, cash out and multi path in the program reads the limits from that config account, not from constants in the code. The constants in the code are only the defaults used when the config is created. The starting limits are:

- Payout cap: 1000 USDC per slip, single bets and multi bets alike.
- Single bet max stake: 20 USDC.
- Multi bet: up to 12 legs. A multi bet account is 518 bytes, 62 bytes header plus 12 legs at 38 bytes each. The config account limit for max legs is 12. The 12 legs is also the account allocation size, so the config cannot raise it past 12 without a redeploy.
- Aggregate cap: 1500 USDC per asset per side, summed across all four open durations of that asset. The program enforces it on chain as a backstop. The frontend makes a side unpickable once it is 95 percent full, 1425 USDC at the 1500 cap, computed from the config value, with the plain text "Too many bets already on Yes for SOL". No owed or left USDC numbers are shown.
- Tier 2 minimums: 50,000 USDC liquidity and 10,000 USDC 24 hour volume before a user market can be created. The creator cannot bet on their own market.

## How CoinGecko API is used

CoinGecko API data is a core part of the product, not a sticker.

- Ranking: Tier 1 crypto comes from `GET /coins/markets`, market cap order, stablecoins and wrapped or staked tokens filtered out client side. Tier 1 stocks come from `GET /rwas/markets` with `asset_type=stock`, ranked by tokenized market cap, which the API returns. Gold is a commodity, not a stock, and the filter keeps it out. Tokenized market caps are small, Apple is about 37 million USDC tokenized, and the README says so plainly.
- Open price: the CoinGecko price at 00:00 UTC when the market opens.
- Close price: the CoinGecko price at the close time. The close is defined before building, the last market chart point at or before 00:00 UTC, or the daily OHLC close, and the keeper posts that price on chain. The program settles on the posted price.
- Tier 2: the keeper or API server verifies the token on CoinGecko, checks the liquidity and volume floors, and checks the token info, mint authority, freeze authority and holder distribution before a market can be created. Megafilter's no honeypot check is not supported on Solana, so the check uses `checks=good_gt_score` plus token info.
- Live prices in the app come from CoinGecko through the server side API, never with the key in the browser.

Data by CoinGecko API, on every screen that shows CoinGecko data.

## How Solana is used

- A new Solana program on devnet, program ID `8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2`. Not the Gerda program.
- House pool: the House PDA, `84v3rQF92dcP6V57UShUWnce4ESPdQCFucRs5H3EYe5w`, derived from the program ID with the seed `house`.
- Bets, cash out, multi bets and claims are signed Solana transactions. Users connect a wallet, place bets, and claim payouts on chain.
- The keeper creates the daily markets and posts the CoinGecko close price on chain for settlement.
- Settlement trust model, stated plainly: the program trusts the keeper's signature on the posted close price. The close timestamp is bound into the signed payload, so the keeper cannot pick a later favourable price. If the keeper key leaks, the keeper can pick any close price.

## Decisions used as defaults

- Devnet, not mainnet.
- One settle path: posted CoinGecko close price for all 40 Tier 1 assets, not two paths.
- Weekend stocks: 24 hour markets run even on weekends, using the tokenized RWA price trading 24/7. The close is the CoinGecko price at close time.
- Track: Consumer Apps.
- UI: serious SportyBet style layout, Gerda colours only. Black `#050505` and `#0d0d0d`, yellow `#ffd400`, white `#f5f5f0` and `#fff`, green `#22c55e` for Yes, amber `#ffb300` for No.

## Status

Clean rebuild pushed as the first commit. The program is deployed on devnet, program ID `8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2`, upgraded 8 Dec 2026 to the config-only limits build, commit `6ff265120d3f435d7b259fd7712944966899f45d`, upgrade signature `4P8LRcyFkbXQu2Bget6rw9RpReDQJzYn6ieHm2DuPHR1ocPrNP6tirUwGiHvhAdh1fdDsJ1FofJKD8CSM1Uzn4Aa`. The frontend is live at `https://agora-alpha-nine.vercel.app`, and the Supabase project exists with the schema applied.

Config account created 8 Dec 2026, tx `3WeLSE7ZMYNfkWjavajz399sdJsEqRjj9htygYTjzL6HDKbRr1RG7aeWJ8HPTsdyysiZ374DV3oqUhVTHR4exs6H`, config PDA `D1uHXxFMw1fELVdaRPw2HQauX4YNcbJKMUtYugoow2ww`, limits read back from chain: payout cap 1000 USDC, single max stake 20 USDC, multi 12 legs, multi max stake 50 USDC, aggregate cap 1500 USDC. House pool created the same day, tx `4wyFGgB4ezbhyv5nQRkMt77LYCpQhiKwCdg9yefub1DURAs4wfbzTm9EBayTgbPe62NKrV7S3E8oxqNtSnConpkm`, funded with 1000 USDC, tx `5nzqW5CxBKMEGFaGaNwLcXSjLkMHSgMVVL9juWx4uA81vVwEG9KYyzhTNoEnhfmWQwimTM5Bu1K234PATEsXzA31`, pool `84v3rQF92dcP6V57UShUWnce4ESPdQCFucRs5H3EYe5w`.

First markets created 8 Dec 2026 by the keeper: SOL, ETH and BTC, 30m, 1h, 4h and 1d each, 12 markets. The 1d markets close 9 Dec 2026 00:00 UTC. Thresholds from CoinGecko at creation: SOL $60.00, ETH $1446.43, BTC $47650.

Live bet test 8 Dec 2026, bettor wallet `Ak1xi5xqaEA6XKad1tujvqZEPF2A7MZ7a4LsWdBvE4pD`: single bet 2 USDC Yes on SOL 30m at 1.905x, tx `46UVJkjA1GEbGk3JqRLfcR42Uu8Y6DCbxFeAeWHFZT6HgJY5AseY5joVk6e3uUdwWYTwviANkrnA2ahn5w52P9VA`; multi bet 2 USDC, SOL 30m Yes 1.815x plus ETH 30m Yes 1.860x, combined 3.375x, capped payout 6.7518 USDC, tx `2wYNKJkbwGAiuUMpwK1qzNVvDkJ1Yajb2jKxKM7Z7AB2FLHBwzNak69VNh1FWJax8pWcTV4vm3bbpAmVASoSE572`; cash out test on SOL 1d, 1 USDC in, 0.95 USDC back, tx `2WhM9EygkB3c6xJM4sWBeH5eBDkYKFVMdVhZvupak8e4cWuqcbRcWvERHyHfjLvxjjyBwWUmJxuPj3eMJi4KXfFE`. The 30m markets closed 14:00 UTC: SOL closed $59.8306, below the $60 threshold, winning side No, so the single Yes bet and the multi (SOL leg lost, ETH leg won) both lost, no claim. ETH 30m won Yes, BTC 30m won No. Bettor USDC 253.762379 before the test, 249.712379 after, pool 1004.05 USDC, which reconciles exactly: 1000 plus 2 plus 2 plus 1 minus 0.95 cash out.

Top 20 lock: new server route `api/top20.ts` reads the shared lock from Supabase `top20_locks` and builds it from CoinGecko when today has no row, and the frontend reads the shared lock first, falling back to localStorage. Not verified live yet: the `20261208` migration that creates `top20_locks` says it is not applied to Supabase yet, and the Supabase connector credential returns 401, so no live row could be checked. The route answers 503 when the table is missing, so the frontend keeps working on localStorage until the migration is applied and the route is deployed.

UI fixes 8 Dec 2026: the single bet slip now always shows "Max stake at these odds: X USDC. A win pays at most 1000 USDC." when house odds are known, and the Cash Out tab shows "No open bets to cash out right now." instead of a blank panel when there is nothing to cash out.

Known limit: the program only knows SOL, ETH and BTC market ids (`source_id_for_market_id` in `program/src/state.rs`), so the full 40 asset Tier 1 (top 20 crypto plus top 20 stocks) cannot be created without a program change and redeploy. That is not authorised yet. The 3 asset Tier 1 above is live and bet on.

## Program verification

The program is NOT officially verified yet. What is proven so far is a dump match, not the Explorer Verified badge:

- Local binary sha256: `4db69b5913c45aeb55240848a704a75c5c88f73e203fd7ec0e37d77d52d2c992`, 208,968 bytes.
- On-chain binary sha256, from `solana program dump` after the upgrade: `4db69b5913c45aeb55240848a704a75c5c88f73e203fd7ec0e37d77d52d2c992`, 208,968 bytes, executable true.
- The two hashes match, so the bytes on chain are the bytes built from this source. That is a dump match only. It is NOT the Explorer Verified badge, and this README does not claim it is.
- The GitHub Action workflow at `.github/workflows/verify-program.yml` was pushed 8 Dec 2026 (commit `34ae5ff`) and its first run (48015170946) rebuilt the program in the 4.4.2 verifiable build image and reported "Program hash matches": repo hash and on-chain hash both `0b5ab8ebc616204649f6394f6b696c7e900a98637010197fb31882892f528fe6`. That run was marked Failure only because `solana-verify` then asked interactively "Do you want to upload the program verification to the Solana Blockchain? (y/n)" and CI had no input, exit 101.
- The verification PDA was uploaded on chain 8 Dec 2026 by the Agora deploy wallet (the program upgrade authority, `H9WXQz3gKVg2SPWRvyHYtwogVSRRh3tVvFkvLDey78J9`), using `solana-verify verify-from-repo --skip-build` with the same commit, library, mount path and base image as the Action, so no local Docker rebuild was needed: the hash match was already proven by the Action run. Upload transaction `4sUwbCHq4rZNxo4xShNB8rLWTe6wvi3Kq9NKjwEh8erbGXn8yYDKgxPHh2xxNzMVaReHrshgEg92k41yynUdk4RN`, verification PDA `AHQyf8d8KF1HW5apnZWMaLPNjY4ctCEguta69UXBV88a`, cost 0.00112225 SOL. The PDA records git URL `https://github.com/iamsuperfly/Agora`, commit `34ae5ffa85a326e3d7035e2c7fd790d039872976`, deployed slot 530712718.
- The program is still NOT Explorer verified: the OtterSec remote job (1ccabb85-c40e-43de-80ba-61ed3cbf1680) failed after its build finished, with no hash in its log, and the OtterSec status API reports `is_verified: false` with an empty executable hash. Until a remote job reports a match, this README does not claim the Explorer Verified badge.

## Ready to deploy (bundled, NOT live yet)

- Dedicated `InvalidSourceId` error, code 37, 8 Dec 2026: a bad source id in `CreateMarket` now returns `InvalidSourceId` (37) instead of reusing `PostedPriceInvalid` (9). Change is in `program/src/errors.rs` (one-line enum addition) and `program/src/instructions.rs` (one-line handler change). `cargo test` passes, 19 passed, 0 failed.
- Do NOT redeploy alone for this. Bundle it with the next program redeploy. The live program still returns `PostedPriceInvalid` (9) for a bad source id until that redeploy lands.

## Setup

1. Copy `.env.example` to `.env` and fill in your own values. Never commit `.env`, never commit a real key.
2. Copy `frontend/.env.example` to `frontend/.env` and set `VITE_PROGRAM_ID` to the program ID above.
3. Install dependencies: `npm install` at the root, in `frontend/`, and in `keeper/`.
4. Build the program: `cd program && cargo build-sbf` (or `cargo build` for tests).
5. Build the frontend: `cd frontend && npm run build`.
6. Set the Vercel env vars from `.env.example` in the Vercel dashboard, then deploy.

## Environment variables

See `.env.example` at the repo root. Server side keys only, no `VITE_` prefix on secret keys, so they never land in the browser bundle. The CoinGecko API key is server side only, in `COINGECKO_API_KEY`. A leaked key takes the entry out of the running.

## Demo video

Not recorded yet. Maximum 3 minutes, public link, to be added here before submission.

## Submission

Long Tail, CoinGecko API x Superteam Solana Hackathon, Consumer Apps track. Submission deadline Mon 15 Dec 2026 23:59 UTC.

## Team

Superfly, @iamsuperflly on X.
