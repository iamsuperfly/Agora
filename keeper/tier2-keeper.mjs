// Agora Tier 2 keeper, devnet only, no real money.
//
// Settles recorded Long Tail series legs at each leg close,
// voids dead legs, claims the house seed share back into the
// seed vault, and keeps the Supabase user_markets row for
// each leg in step with chain state. One pass per run, then
// exit. Schedule it every 5 minutes.
//
// A series is the set of legs Agora opens together for one
// token: the creator pastes the token only, never a
// duration, and the leg durations come from program config,
// read live by the API at creation. This keeper needs no
// series logic of its own. Every leg is a recorded market
// with its own close time, so settling each recorded market
// at its close settles the series leg by leg as each leg
// closes. Seed and fee amounts also live in program config
// and are never hardcoded here: the creation fee is charged
// once per series at creation, while the creator share of
// the pool fee is paid per leg, inside Resolve, as each leg
// resolves.
//
// Safety rule, agreed 11 Dec 2026: the keeper only settles
// legs recorded in Supabase user_markets. Creation also
// requires the recorder signature held in program config,
// given by the API only after the token checks pass, so a
// leg created by calling the program directly cannot exist.
// If a recorded leg is still unresolved after its close
// plus the grace window in config, anyone can void that leg
// on chain and every stake in it refunds, so funds never
// lock.
//
// Close price: the first CoinGecko market_chart/range point
// in [close_ts, close_ts + 300], with that point time sent
// to Resolve as price_ts. The program checks the time
// against the same window and stores it in the market
// reserved bytes, next to the start price time recorded at
// creation. A live price is never substituted: when no chart
// point in the window is available yet, the leg is skipped
// and retried next pass, however late the keeper arrives.
// Legs close on UTC epoch boundaries for their nominal
// duration, so the boundary chart point is the close price.
// The program compares it with the start price recorded at
// creation: above means Yes wins, at or below means No
// wins. The pool fee comes out of that leg pool inside
// Resolve, house share and creator share alike, so the
// creator fee is earned per leg and aggregates across the
// series.
//
// Void thresholds, documented here because they are keeper
// policy, not program rules. A rug or a dead feed voids the
// affected leg only: the other legs in the series keep
// running and settle or void on their own close and their
// own checks.
// - Rug: onchain DEX liquidity below 5,000 USD at settle time
//   voids the leg. Creation required at least 50,000, so
//   under 5,000 means the pool collapsed, the close price can
//   be pushed by one wallet, and refunds are the fair outcome.
// - Dead feed: no CoinGecko chart point in the close window
//   more than 1 hour after the leg close voids the leg.
//   Before that hour the pass skips with a logged reason and
//   retries next pass, so a short CoinGecko outage never
//   voids a live leg.
// A void refunds every stake in that leg in full, house seed
// included, and takes no fee from that leg. Bettors claim
// their own refunds on the site; this keeper only claims the
// house seed share.
//
// Supabase access: the local keeper holds no service role key,
// same as the Tier 1 keeper. It reads the recorded market list
// from GET /api/tier2?action=markets and syncs a row after
// settling through POST /api/tier2?action=refresh, signed with
// the keeper wallet, and the API re-reads the market account
// and writes chain truth into the row. If a service role key
// is ever placed in SUPABASE_SERVICE_ROLE_KEY or
// hidden_files/supabase-service-key.txt, the keeper uses
// Supabase REST directly instead. Either way the row is only
// ever synced from chain state, never from keeper opinion.
//
// Run: node tier2-keeper.mjs [--dry-run]. Dry run reads only
// and prints what it would do.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { ed25519 } from '@noble/curves/ed25519';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Helius RPC through the Secure Vault surrogate, same route as
// recurring.mjs: the real key never sits in a file or a log.
function heliusSurrogate() {
  try {
    const out = execFileSync('python3', [path.join(__dirname, 'get-helius-surrogate.py')], { encoding: 'utf8', timeout: 10000 }).trim();
    return out.startsWith('hsurr:') ? out : '';
  } catch { return ''; }
}
const HELIUS_API_KEY = process.env.HELIUS_API_KEY || heliusSurrogate() || (() => {
  try {
    const p = path.join(__dirname, '..', 'hidden_files', 'helius-rpc-url.txt');
    return fs.readFileSync(p, 'utf8').trim();
  } catch { return ''; }
})();
const RPC_URL = HELIUS_API_KEY
  ? `https://devnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : 'https://api.devnet.solana.com';

const PROGRAM_ID = new PublicKey('AupCJcRQi26yVHebP2HnMxWxoyRMrvhuhUedRW4md3nL');
const USDC_MINT = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const HOUSE_WALLET = new PublicKey('H9WXQz3gKVg2SPWRvyHYtwogVSRRh3tVvFkvLDey78J9');
const HOUSE_USDC_ATA = new PublicKey('A15fANPqjDWWEaKDqBU5eRGaFHrv4cYC92GdVuxGeDhA');
const KEYPAIR_PATH = path.join(__dirname, '..', 'hidden_files', 'agora-wallet.json');
const SITE_URL = process.env.AGORA_API_BASE || 'https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api';

// Void policy thresholds. See the header comment.
const RUG_LIQUIDITY_USD = 5000;
const DEAD_FEED_SECS = 3600;
// Close price window the program enforces on price_ts: the
// first chart point at or after close, at most this many
// seconds after it.
const CLOSE_PRICE_WINDOW_SECS = 300;
// House seed claims are swept for markets closed inside this
// window, so a missed claim is retried for a week, not forever.
const CLAIM_SWEEP_SECS = 7 * 24 * 3600;

const COINGECKO_API_KEY = process.env.COINGECKO_API_KEY || (() => {
  try {
    const p = path.join(__dirname, '..', 'hidden_files', 'coingecko-api-key.txt');
    return fs.readFileSync(p, 'utf8').trim();
  } catch { return ''; }
})();
const COINGECKO_PRO_BASE = 'https://pro-api.coingecko.com/api/v3';
const COINGECKO_PUBLIC_BASE = 'https://api.coingecko.com/api/v3';

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://regcmnrlrohjnwquatgd.supabase.co';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || (() => {
  try {
    const p = path.join(__dirname, '..', 'hidden_files', 'supabase-service-key.txt');
    return fs.readFileSync(p, 'utf8').trim();
  } catch { return ''; }
})();

const DRY_RUN = process.argv.includes('--dry-run');

function log(obj) {
  console.log(JSON.stringify({ at: new Date().toISOString(), ...obj }));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Retry a single RPC call on 429 or a transient fetch failure,
// same helper as recurring.mjs.
async function withRpcRetry(fn, label, attempts = 5) {
  let delayMs = 500;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      const retryable = msg.includes('429') || msg.includes('fetch failed')
        || msg.includes('Too Many Requests') || msg.includes('ECONNRESET')
        || msg.includes('timed out') || msg.includes('ETIMEDOUT');
      if (!retryable || i === attempts - 1) throw e;
      log({ action: 'rpc retry', label, attempt: i + 1, error: msg.slice(0, 200) });
      await sleep(delayMs);
      delayMs = Math.min(delayMs * 2, 8000);
    }
  }
}

// Format a transaction error so the program error code
// survives: { InstructionError: [0, { Custom: 8 }] } becomes
// 'custom program error: 0x8'. Same helper as recurring.mjs.
function formatTxErr(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  if (err.InstructionError) {
    const [idx, inner] = err.InstructionError;
    if (inner && typeof inner === 'object' && 'Custom' in inner) {
      return `custom program error: 0x${Number(inner.Custom).toString(16)}`;
    }
    return `InstructionError [${idx}, ${JSON.stringify(inner)}]`;
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

// A send that fails simulation with 'Blockhash not found' is
// retried with a fresh blockhash, same fix as recurring.mjs:
// web3.js caches the blockhash for 30 seconds, so one bad
// blockhash fails every send in that window. A failed
// simulation never submits, so the retry cannot double send.
function isBlockhashNotFound(e) {
  const msg = String(e && e.message ? e.message : e).toLowerCase();
  return msg.includes('blockhash not found');
}

async function sendWithFreshBlockhash(connection, tx, signers, label) {
  const latest = await withRpcRetry(
    () => connection.getLatestBlockhash('confirmed'),
    `${label} fresh blockhash`,
  );
  tx.recentBlockhash = latest.blockhash;
  tx.lastValidBlockHeight = latest.lastValidBlockHeight;
  tx.sign(...signers);
  const wire = tx.serialize();
  return withRpcRetry(
    () => connection.sendRawTransaction(wire),
    `${label} send retry`,
  );
}

async function sendAndConfirmHttps(connection, tx, signers, label) {
  let sig;
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await sleep(attempt === 1 ? 1000 : 2000);
      log({ action: 'blockhash retry', label, attempt: attempt + 1, error: String(lastErr && lastErr.message ? lastErr.message : lastErr).slice(0, 200) });
    }
    try {
      sig = attempt === 0
        ? await withRpcRetry(
          () => connection.sendTransaction(tx, signers),
          `${label} send`,
        )
        : await sendWithFreshBlockhash(connection, tx, signers, label);
      break;
    } catch (e) {
      if (!isBlockhashNotFound(e) || attempt === 2) throw e;
      lastErr = e;
    }
  }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    let status = null;
    try {
      status = await connection.getSignatureStatus(sig, { searchTransactionHistory: true });
    } catch {
      await sleep(1000);
      continue;
    }
    const result = status?.value;
    if (result?.confirmationStatus === 'confirmed' || result?.confirmationStatus === 'finalized') {
      if (result.err) throw new Error(`${label} failed on chain: ${formatTxErr(result.err)}`);
      return sig;
    }
    if (result?.err) throw new Error(`${label} failed on chain: ${formatTxErr(result?.err)}`);
    await sleep(400);
  }
  throw new Error(`${label} sent but not confirmed in time`);
}

// CoinGecko fetch with one retry, same helper as recurring.mjs.
async function coingeckoFetch(path) {
  const headers = { accept: 'application/json' };
  let base = COINGECKO_PUBLIC_BASE;
  if (COINGECKO_API_KEY) {
    base = COINGECKO_PRO_BASE;
    headers['x-cg-pro-api-key'] = COINGECKO_API_KEY;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const timeoutMs = attempt === 0 ? 8000 : 5000;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(`${base}${path}`, { headers, signal: ctrl.signal });
        if (!res.ok) {
          if (attempt === 0) await sleep(1000);
          continue;
        }
        return await res.json();
      } finally {
        clearTimeout(t);
      }
    } catch {
      if (attempt === 0) await sleep(1000);
    }
  }
  return null;
}

// First chart point inside [closeTs, closeTs + 300] from one
// market_chart/range response, or null when the response has
// none. Points are [millisecond time, price] pairs. The
// earliest point in the window wins, whatever order the
// response lists them in.
function firstClosePoint(data, closeTs) {
  const prices = Array.isArray(data?.prices) ? data.prices : [];
  let best = null;
  for (const point of prices) {
    const tsMs = Number(point?.[0]);
    const price = Number(point?.[1]);
    if (!Number.isFinite(tsMs) || !Number.isFinite(price) || price <= 0) continue;
    const priceTs = Math.floor(tsMs / 1000);
    if (priceTs < closeTs || priceTs > closeTs + CLOSE_PRICE_WINDOW_SECS) continue;
    if (!best || priceTs < best.priceTs) best = { priceUsd: price, priceTs };
  }
  return best;
}

// Close price from CoinGecko market_chart/range, narrow range
// first, then wide, same pattern as the Tier 1 keeper. One
// range alone is not trusted: a short span can return no
// points at all for some coins right after close, while the
// same close over a wider span returns the boundary point,
// and the wide span has also been seen to lag behind the
// narrow one. The narrow range runs from close, the wide
// range from 30 minutes before close, both to close plus
// 600 seconds so the endpoint returns points through the
// window, and only points inside [close, close + 300] are
// taken. When the narrow range already holds the boundary
// point itself nothing earlier can exist, so the wide range
// is skipped. Otherwise both answers are compared and the
// earliest point in the window settles the leg. Null means
// no point in the window is available yet: the caller skips
// and retries, and never falls back to a live price.
async function fetchClosePrice(coingeckoId, closeTs) {
  if (!coingeckoId || !Number.isFinite(closeTs)) return null;
  const id = encodeURIComponent(coingeckoId);
  const to = closeTs + 600;
  const narrow = await coingeckoFetch(
    `/coins/${id}/market_chart/range?vs_currency=usd&from=${closeTs}&to=${to}`,
  );
  const narrowPoint = firstClosePoint(narrow, closeTs);
  if (narrowPoint && narrowPoint.priceTs === closeTs) {
    return { ...narrowPoint, source: 'narrow' };
  }
  const wide = await coingeckoFetch(
    `/coins/${id}/market_chart/range?vs_currency=usd&from=${closeTs - 1800}&to=${to}`,
  );
  const widePoint = firstClosePoint(wide, closeTs);
  if (narrowPoint && widePoint) {
    return widePoint.priceTs < narrowPoint.priceTs
      ? { ...widePoint, source: 'wide' }
      : { ...narrowPoint, source: 'narrow' };
  }
  if (widePoint) return { ...widePoint, source: 'wide' };
  if (narrowPoint) return { ...narrowPoint, source: 'narrow' };
  return null;
}

// DEX liquidity for the rug check, from the CoinGecko onchain
// token endpoint, total_reserve_in_usd. Null means the read
// failed, which is not proof of a rug: the caller only voids
// on a number below the threshold.
async function fetchLiquidityUsd(mint) {
  if (!mint) return null;
  const data = await coingeckoFetch(`/onchain/networks/solana/tokens/${encodeURIComponent(mint)}`);
  const liq = data?.data?.attributes?.total_reserve_in_usd;
  const n = typeof liq === 'string' ? Number(liq) : liq;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

// Recorded markets. Direct Supabase REST when a service key is
// present, otherwise the site API list, which returns live
// markets plus everything that closed in the last 7 days in
// any status, so due open markets and unclaimed house seeds
// are both visible.
async function loadRecordedMarkets(now) {
  if (SUPABASE_SERVICE_KEY) {
    const select = 'market_id,market_address,token_mint,coingecko_id,creator_wallet,threshold_usd,close_ts,status,winner_side,close_price_usd';
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/user_markets?close_ts=lte.${now}&close_ts=gt.${now - CLAIM_SWEEP_SECS}&select=${select}&order=close_ts.asc&limit=200`,
      { headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` } },
    );
    if (!res.ok) throw new Error(`Supabase list failed (${res.status})`);
    const rows = await res.json();
    return rows.map((row) => ({
      marketId: row.market_id === null ? null : Number(row.market_id),
      address: row.market_address,
      mint: row.token_mint,
      coingeckoId: row.coingecko_id,
      creator: row.creator_wallet,
      startPriceUsd: row.threshold_usd === null ? null : Number(row.threshold_usd),
      closeTs: Number(row.close_ts),
      status: row.status,
    })).filter((m) => m.address);
  }
  const res = await fetch(`${SITE_URL}/api/tier2?action=markets`);
  if (!res.ok) throw new Error(`Tier 2 markets list failed (${res.status})`);
  const data = await res.json();
  const rows = [...(data.live || []), ...(data.recentlyClosed || [])];
  return rows
    .filter((m) => m.address && Number(m.closeTs) <= now)
    .map((m) => ({
      marketId: m.marketId === null ? null : Number(m.marketId),
      address: m.address,
      mint: m.mint,
      coingeckoId: m.coingeckoId,
      creator: m.creator,
      startPriceUsd: m.startPriceUsd,
      closeTs: Number(m.closeTs),
      status: m.status,
    }));
}

// Sync the Supabase row from chain state after a settle, void
// or race discovery. Direct REST with a service key, otherwise
// the keeper-signed refresh action on the site API, which
// re-reads the market account and writes chain truth. A sync
// failure never undoes the chain action: it is logged with the
// exact error and the next pass retries, because the market
// stays in the closed list until the row matches.
async function syncSupabaseRow(keeper, market, chain) {
  try {
    if (SUPABASE_SERVICE_KEY) {
      const status = chain.status === 1 ? 'resolved' : chain.status === 2 ? 'void' : 'open';
      const body = {
        status,
        winner_side: chain.status === 1 ? chain.winningSide : null,
        close_price_usd: chain.status === 1 ? chain.closePriceMicroUsd / 1e6 : null,
        resolved_at: chain.resolvedTs > 0 ? new Date(chain.resolvedTs * 1000).toISOString() : null,
        pool_yes_usdc: Number(chain.yesTotal) / 1e6,
        pool_no_usdc: Number(chain.noTotal) / 1e6,
        total_pool_usdc: Number(chain.yesTotal + chain.noTotal) / 1e6,
      };
      const res = await fetch(
        `${SUPABASE_URL}/rest/v1/user_markets?market_address=eq.${encodeURIComponent(market.address)}`,
        {
          method: 'PATCH',
          headers: {
            apikey: SUPABASE_SERVICE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
            'content-type': 'application/json',
            Prefer: 'return=minimal',
          },
          body: JSON.stringify(body),
        },
      );
      if (!res.ok) throw new Error(`Supabase update failed (${res.status})`);
      log({ action: 'supabase synced', marketId: market.marketId, status });
      return true;
    }
    const timeSecs = Math.floor(Date.now() / 1000);
    const message = `Agora sign in\nWallet: ${keeper.publicKey.toBase58()}\nTime: ${timeSecs}`;
    const signature = ed25519.sign(new TextEncoder().encode(message), keeper.secretKey.slice(0, 32));
    const res = await fetch(`${SITE_URL}/api/tier2?action=refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        wallet: keeper.publicKey.toBase58(),
        message,
        signature: Buffer.from(signature).toString('base64'),
        market_address: market.address,
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      throw new Error(`refresh failed (${res.status}): ${JSON.stringify(data).slice(0, 200)}`);
    }
    log({ action: 'supabase synced', marketId: market.marketId, status: data.status });
    return true;
  } catch (e) {
    log({ action: 'supabase sync failed', marketId: market.marketId, error: String(e && e.message ? e.message : e) });
    return false;
  }
}

// Tier 2 account decoding, offsets from program-tier2 state.rs.
// Market 220 bytes: creator 8, token_mint 40, start price 104,
// close price 112, created_ts 120, close_ts 128, seed 136,
// yes_total 144, no_total 152, distributable 160,
// resolved_ts 168, market_id 176, status 184, winning_side
// 185, reserved 188: start price ts at 188, close price ts at
// 196, both zero on markets created or resolved before price
// timestamps existed.
function decodeMarket(data) {
  if (!data || data.length < 220) return null;
  if (data.subarray(0, 7).toString('utf8') !== 'AGT2MKT') return null;
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    creator: new PublicKey(data.subarray(8, 40)),
    tokenMint: new PublicKey(data.subarray(40, 72)),
    startPriceMicroUsd: d.getBigUint64(104, true),
    closePriceMicroUsd: Number(d.getBigUint64(112, true)),
    createdTs: Number(d.getBigInt64(120, true)),
    closeTs: Number(d.getBigInt64(128, true)),
    seedBase: d.getBigUint64(136, true),
    yesTotal: d.getBigUint64(144, true),
    noTotal: d.getBigUint64(152, true),
    distributableBase: d.getBigUint64(160, true),
    resolvedTs: Number(d.getBigInt64(168, true)),
    marketId: Number(d.getBigUint64(176, true)),
    status: data[184],
    winningSide: data[185],
    startPriceTs: Number(d.getBigInt64(188, true)),
    closePriceTs: Number(d.getBigInt64(196, true)),
    sellResidualBase: d.getBigInt64(204, true),
    voidPoolRecorded: data[212] !== 0,
  };
}

// Position 104 bytes: bettor 8, market 40, yes_amount 72,
// no_amount 80, claimed 88.
function decodePosition(data) {
  if (!data || data.length < 104) return null;
  if (data.subarray(0, 7).toString('utf8') !== 'AGT2POS') return null;
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    yesAmount: d.getBigUint64(72, true),
    noAmount: d.getBigUint64(80, true),
    claimed: data[88],
  };
}

function marketVaultPda(marketAddress) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('t2vault'), marketAddress.toBuffer()],
    PROGRAM_ID,
  )[0];
}

function housePositionPda(marketAddress) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('t2position'), marketAddress.toBuffer(), HOUSE_WALLET.toBuffer()],
    PROGRAM_ID,
  )[0];
}

function configPda() {
  return PublicKey.findProgramAddressSync([Buffer.from('t2config')], PROGRAM_ID)[0];
}

function seedVaultPda() {
  return PublicKey.findProgramAddressSync([Buffer.from('t2seedvault')], PROGRAM_ID)[0];
}

function u64le(value) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(value));
  return b;
}

function i64le(value) {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(BigInt(value));
  return b;
}

function resolveIx(keeper, marketAddress, creatorAta, closePriceMicroUsd, priceTs) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: keeper.publicKey, isSigner: true, isWritable: true },
      { pubkey: marketAddress, isSigner: false, isWritable: true },
      { pubkey: marketVaultPda(marketAddress), isSigner: false, isWritable: true },
      { pubkey: HOUSE_USDC_ATA, isSigner: false, isWritable: true },
      { pubkey: creatorAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: configPda(), isSigner: false, isWritable: true },
    ],
    // Discriminant 4, close price u64, then price_ts i64
    // appended after the original arg, same layout as the
    // program Resolve instruction.
    data: Buffer.concat([Buffer.from([4]), u64le(closePriceMicroUsd), i64le(priceTs)]),
  });
}

function voidIx(keeper, marketAddress) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: keeper.publicKey, isSigner: true, isWritable: true },
      { pubkey: marketAddress, isSigner: false, isWritable: true },
      { pubkey: configPda(), isSigner: false, isWritable: true },
      { pubkey: marketVaultPda(marketAddress), isSigner: false, isWritable: false },
    ],
    data: Buffer.from([6]),
  });
}

function houseClaimIx(keeper, marketAddress) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: keeper.publicKey, isSigner: true, isWritable: true },
      { pubkey: marketAddress, isSigner: false, isWritable: true },
      { pubkey: housePositionPda(marketAddress), isSigner: false, isWritable: true },
      { pubkey: marketVaultPda(marketAddress), isSigner: false, isWritable: true },
      { pubkey: seedVaultPda(), isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([5]),
  });
}

// Expected house payout, for the log line and the zero check.
// Resolved: seed half on the winning side over the winning
// total, times the distributable, integer floor, same maths
// as the program. Void: surplus splits pro rata, shortfall
// is absorbed by the seed after bettor refunds, same maths
// as the program void payout.
function expectedHousePayout(chain, position) {
  if (chain.status === 2) {
    const stake = position.yesAmount + position.noAmount;
    if (!chain.voidPoolRecorded) return stake;
    const totals = chain.yesTotal + chain.noTotal;
    const vault = chain.distributableBase;
    if (vault >= totals) return totals === 0n ? 0n : (stake * vault) / totals;
    const nonHouse = totals > chain.seedBase ? totals - chain.seedBase : 0n;
    return vault > nonHouse ? vault - nonHouse : 0n;
  }
  if (chain.status !== 1) return 0n;
  const winningAmount = chain.winningSide === 1 ? position.yesAmount : position.noAmount;
  const winningTotal = chain.winningSide === 1 ? chain.yesTotal : chain.noTotal;
  if (winningAmount === 0n || winningTotal === 0n) return 0n;
  return (winningAmount * chain.distributableBase) / winningTotal;
}

async function readMarket(connection, market) {
  const address = new PublicKey(market.address);
  const info = await withRpcRetry(
    () => connection.getAccountInfo(address),
    `getAccountInfo market ${market.marketId}`,
  );
  if (!info) return { address, chain: null, reason: 'market account not found on chain' };
  if (!info.owner.equals(PROGRAM_ID)) return { address, chain: null, reason: 'market account not owned by Tier 2 program' };
  const chain = decodeMarket(info.data);
  if (!chain) return { address, chain: null, reason: 'market account did not decode' };
  return { address, chain, reason: null };
}

// Claim the house seed share if the market is settled on chain
// and the house position is unclaimed with a payout above
// zero. The house seeded both sides, so the winning amount is
// always above zero on a resolved market, and a void refunds
// the full seed.
async function claimHouseSeed(connection, keeper, market, address, chain, counts) {
  const positionAddress = housePositionPda(address);
  const info = await withRpcRetry(
    () => connection.getAccountInfo(positionAddress),
    `getAccountInfo house position ${market.marketId}`,
  );
  if (!info) {
    log({ action: 'house claim skipped', marketId: market.marketId, reason: 'house position not found' });
    counts.skipped += 1;
    return;
  }
  const position = decodePosition(info.data);
  if (!position) {
    log({ action: 'house claim skipped', marketId: market.marketId, reason: 'house position did not decode' });
    counts.skipped += 1;
    return;
  }
  if (position.claimed !== 0) return;
  const payout = expectedHousePayout(chain, position);
  if (payout === 0n) {
    log({ action: 'house claim skipped', marketId: market.marketId, reason: 'expected payout is zero' });
    counts.skipped += 1;
    return;
  }
  if (DRY_RUN) {
    log({ action: 'would claim house seed', marketId: market.marketId, payoutUsdc: Number(payout) / 1e6 });
    counts.claimed += 1;
    return;
  }
  try {
    const tx = new Transaction().add(houseClaimIx(keeper, address));
    const sig = await sendAndConfirmHttps(connection, tx, [keeper], `tier2 house claim ${market.marketId}`);
    log({ action: 'house seed claimed', marketId: market.marketId, payoutUsdc: Number(payout) / 1e6, signature: sig });
    counts.claimed += 1;
  } catch (e) {
    log({ action: 'house claim failed', marketId: market.marketId, error: String(e && e.message ? e.message : e) });
    counts.failed += 1;
  }
}

async function settleMarket(connection, keeper, market, now, counts) {
  const { address, chain, reason } = await readMarket(connection, market);
  if (!chain) {
    log({ action: 'settle skipped', marketId: market.marketId, reason });
    counts.skipped += 1;
    return;
  }

  // Already settled on chain: sync the row if it lags, then
  // sweep the house claim. Race safe, another keeper or a
  // manual settle lands here.
  if (chain.status === 1 || chain.status === 2) {
    const chainStatus = chain.status === 1 ? 'resolved' : 'void';
    if (market.status !== chainStatus) {
      log({ action: 'already settled on chain, syncing row', marketId: market.marketId, chainStatus, rowStatus: market.status, closeTs: chain.closeTs, startPriceTs: chain.startPriceTs, closePriceTs: chain.closePriceTs });
      if (!DRY_RUN) await syncSupabaseRow(keeper, market, chain);
    }
    await claimHouseSeed(connection, keeper, market, address, chain, counts);
    return;
  }

  // Open on chain. The row list is built from recorded close
  // times, so a row that runs ahead of the chain close is
  // skipped until the leg actually closes. Chain close_ts is
  // the boundary every check below uses.
  if (now < chain.closeTs) {
    log({ action: 'settle skipped', marketId: market.marketId, reason: 'chain close time not reached yet', closeTs: chain.closeTs, startPriceTs: chain.startPriceTs });
    counts.skipped += 1;
    return;
  }

  // Open on chain and due. Rug check first: collapsed
  // liquidity voids even if a price still prints, because one
  // wallet can push that price.
  const liquidityUsd = await fetchLiquidityUsd(market.mint || chain.tokenMint.toBase58());
  if (liquidityUsd !== null && liquidityUsd < RUG_LIQUIDITY_USD) {
    log({ action: 'voiding, liquidity collapsed', marketId: market.marketId, liquidityUsd, thresholdUsd: RUG_LIQUIDITY_USD });
    await voidMarket(connection, keeper, market, address, 'rug, liquidity collapsed', counts);
    return;
  }

  // Close price from the chart window only. No point in
  // [close, close + 300] yet means skip and retry next pass,
  // never settle on a live price read after the window. The
  // dead feed void still waits until more than 1 hour after
  // close, so a CoinGecko outage or slow chart indexing
  // never voids a leg that can still settle on its boundary
  // point.
  const closePoint = await fetchClosePrice(market.coingeckoId, chain.closeTs);
  const priceUsd = closePoint ? closePoint.priceUsd : null;
  const priceTs = closePoint ? closePoint.priceTs : null;
  const closePriceMicroUsd = priceUsd === null ? 0 : Math.round(priceUsd * 1e6);
  if (!closePoint || closePriceMicroUsd <= 0) {
    if (now > chain.closeTs + DEAD_FEED_SECS) {
      log({ action: 'voiding, dead price feed', marketId: market.marketId, coingeckoId: market.coingeckoId, closeTs: chain.closeTs, startPriceTs: chain.startPriceTs, reason: 'no chart point in close window more than 1 hour after close' });
      await voidMarket(connection, keeper, market, address, 'dead price feed', counts);
    } else {
      log({ action: 'settle skipped', marketId: market.marketId, reason: 'no CoinGecko chart point in close window yet, retrying next pass', coingeckoId: market.coingeckoId, closeTs: chain.closeTs, windowEndTs: chain.closeTs + CLOSE_PRICE_WINDOW_SECS, startPriceTs: chain.startPriceTs });
      counts.skipped += 1;
    }
    return;
  }

  // The program also refuses a price time more than 60
  // seconds ahead of the chain clock. A chart bucket can
  // print before its timestamp arrives, so wait for the
  // next pass instead of sending a resolve that must fail.
  if (priceTs > now + 60) {
    log({ action: 'settle skipped', marketId: market.marketId, reason: 'chart point time is ahead of the clock allowance, retrying next pass', closeTs: chain.closeTs, priceTs, startPriceTs: chain.startPriceTs });
    counts.skipped += 1;
    return;
  }

  if (DRY_RUN) {
    log({
      action: 'would resolve',
      marketId: market.marketId,
      priceUsd,
      closePriceMicroUsd,
      priceTs,
      priceSource: closePoint.source,
      closeTs: chain.closeTs,
      startPriceTs: chain.startPriceTs,
      startPriceMicroUsd: Number(chain.startPriceMicroUsd),
      winningSide: closePriceMicroUsd > Number(chain.startPriceMicroUsd) ? 1 : 2,
      liquidityUsd,
    });
    counts.resolved += 1;
    return;
  }

  try {
    const creatorAta = getAssociatedTokenAddressSync(USDC_MINT, chain.creator);
    const tx = new Transaction();
    // The creator fee lands in the creator USDC account at
    // resolve. If it does not exist yet, create it in the same
    // transaction, keeper pays the rent, so resolve can never
    // fail on a missing account.
    const ataInfo = await withRpcRetry(
      () => connection.getAccountInfo(creatorAta),
      `getAccountInfo creator ata ${market.marketId}`,
    );
    if (!ataInfo) {
      tx.add(createAssociatedTokenAccountInstruction(keeper.publicKey, creatorAta, chain.creator, USDC_MINT));
    }
    tx.add(resolveIx(keeper, address, creatorAta, closePriceMicroUsd, priceTs));
    const sig = await sendAndConfirmHttps(connection, tx, [keeper], `tier2 resolve ${market.marketId}`);
    const after = await readMarket(connection, market);
    if (!after.chain || after.chain.status !== 1) {
      log({ action: 'resolve sent but status not resolved on chain', marketId: market.marketId, signature: sig, status: after.chain ? after.chain.status : null });
      counts.failed += 1;
      return;
    }
    log({
      action: 'resolved',
      marketId: market.marketId,
      priceUsd,
      closePriceMicroUsd,
      priceTs,
      priceSource: closePoint.source,
      closeTs: after.chain.closeTs,
      startPriceTs: after.chain.startPriceTs,
      closePriceTs: after.chain.closePriceTs,
      winningSide: after.chain.winningSide,
      poolUsdc: Number(after.chain.yesTotal + after.chain.noTotal) / 1e6,
      signature: sig,
    });
    counts.resolved += 1;
    await syncSupabaseRow(keeper, market, after.chain);
    await claimHouseSeed(connection, keeper, market, address, after.chain, counts);
  } catch (e) {
    // Re-read before deciding: a race settle by another keeper
    // shows status 1 here and is not a failure.
    const after = await readMarket(connection, market).catch(() => ({ chain: null }));
    if (after.chain && after.chain.status === 1) {
      log({ action: 'already settled by another keeper', marketId: market.marketId, error: String(e && e.message ? e.message : e) });
      await syncSupabaseRow(keeper, market, after.chain);
      await claimHouseSeed(connection, keeper, market, address, after.chain, counts);
      return;
    }
    log({ action: 'resolve failed', marketId: market.marketId, priceUsd, priceTs, closeTs: chain.closeTs, startPriceTs: chain.startPriceTs, error: String(e && e.message ? e.message : e) });
    counts.failed += 1;
  }
}

async function voidMarket(connection, keeper, market, address, reason, counts) {
  if (DRY_RUN) {
    log({ action: 'would void', marketId: market.marketId, reason });
    counts.voided += 1;
    return;
  }
  try {
    const tx = new Transaction().add(voidIx(keeper, address));
    const sig = await sendAndConfirmHttps(connection, tx, [keeper], `tier2 void ${market.marketId}`);
    const after = await readMarket(connection, market);
    if (!after.chain || after.chain.status !== 2) {
      log({ action: 'void sent but status not void on chain', marketId: market.marketId, signature: sig, status: after.chain ? after.chain.status : null });
      counts.failed += 1;
      return;
    }
    log({ action: 'voided', marketId: market.marketId, reason, signature: sig });
    counts.voided += 1;
    await syncSupabaseRow(keeper, market, after.chain);
    await claimHouseSeed(connection, keeper, market, address, after.chain, counts);
  } catch (e) {
    const after = await readMarket(connection, market).catch(() => ({ chain: null }));
    if (after.chain && (after.chain.status === 1 || after.chain.status === 2)) {
      log({ action: 'already settled by another keeper', marketId: market.marketId, error: String(e && e.message ? e.message : e) });
      await syncSupabaseRow(keeper, market, after.chain);
      await claimHouseSeed(connection, keeper, market, address, after.chain, counts);
      return;
    }
    log({ action: 'void failed', marketId: market.marketId, reason, error: String(e && e.message ? e.message : e) });
    counts.failed += 1;
  }
}

async function main() {
  const secret = JSON.parse(fs.readFileSync(KEYPAIR_PATH, 'utf8'));
  const keeper = Keypair.fromSecretKey(Uint8Array.from(secret));
  if (!keeper.publicKey.equals(HOUSE_WALLET)) {
    throw new Error('keeper keypair does not match the house wallet');
  }
  const connection = new Connection(RPC_URL, 'confirmed');
  const now = Math.floor(Date.now() / 1000);
  const markets = await loadRecordedMarkets(now);
  const counts = { resolved: 0, voided: 0, claimed: 0, skipped: 0, failed: 0 };
  for (const market of markets) {
    try {
      await settleMarket(connection, keeper, market, now, counts);
    } catch (e) {
      log({ action: 'market pass failed', marketId: market.marketId, error: String(e && e.message ? e.message : e) });
      counts.failed += 1;
    }
  }
  log({
    action: 'tier2 keeper pass done',
    dryRun: DRY_RUN,
    recordedDue: markets.length,
    resolved: counts.resolved,
    voided: counts.voided,
    houseClaimed: counts.claimed,
    skipped: counts.skipped,
    failed: counts.failed,
  });
}

main().catch((e) => {
  log({ action: 'tier2 keeper pass failed', error: String(e && e.message ? e.message : e) });
  process.exit(1);
});
