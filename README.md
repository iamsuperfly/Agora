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

Clean rebuild pushed as the first commit. The program is deployed on devnet, program ID `8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2`, upgraded 8 Dec 2026 to the config-only limits build, commit `6ff265120d3f435d7b259fd7712944966899f45d`, upgrade signature `4P8LRcyFkbXQu2Bget6rw9RpReDQJzYn6ieHm2DuPHR1ocPrNP6tirUwGiHvhAdh1fdDsJ1FofJKD8CSM1Uzn4Aa`. The frontend is live at `https://agora-alpha-nine.vercel.app`, and the Supabase project exists with the schema applied. The config account and the first markets are still to be created.

## Program verification

The program is NOT officially verified yet. What is proven so far is a dump match, not the Explorer Verified badge:

- Local binary sha256: `4db69b5913c45aeb55240848a704a75c5c88f73e203fd7ec0e37d77d52d2c992`, 208,968 bytes.
- On-chain binary sha256, from `solana program dump` after the upgrade: `4db69b5913c45aeb55240848a704a75c5c88f73e203fd7ec0e37d77d52d2c992`, 208,968 bytes, executable true.
- The two hashes match, so the bytes on chain are the bytes built from this source. That is a dump match only. It is NOT the Explorer Verified badge, and this README does not claim it is.
- Local `solana-verify` could not be run in the build VM: the binary is not installed, and installing it needed an approval the task could not give. A GitHub Action workflow is prepared at `.github/workflows/verify-program.yml` to run `solana-verify verify-from-repo` in CI on every push that touches the program, using the 4.4.2 verifiable build image, but it could not be pushed with the current GitHub access: the connected GitHub App does not have the Workflows write permission, so pushing any file under `.github/workflows/` is refused with 403. Until that file is in the repo and the Action reports a match, the program stays unverified in the official sense. Note the deployed binary was built locally with `cargo build-sbf`, not in the Docker verifiable build image, so the Action may report a mismatch even though the dump hashes match. A mismatch there means the build is not reproducible from source in the Docker image, and the fix is to deploy a binary built with `solana-verify build` and re-verify, not to edit this section.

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
