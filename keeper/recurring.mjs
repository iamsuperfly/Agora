import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { ed25519 } from '@noble/curves/ed25519';

// Agora recurring market keeper, devnet only, no real money.
// Prices come from CoinGecko, never from an on-chain oracle.
// The keeper fetches CoinGecko prices off chain and posts them
// on chain with the PostPrice instruction, signed by the keeper
// wallet. Bets, cash outs and resolves read those posted price
// accounts, so a bettor cannot price their own bet. Settlement
// uses the CoinGecko price at close: the keeper fetches the
// market chart range around close, takes the first price at or
// after close, posts it, then calls Resolve. The program only
// accepts a price whose price_ts is at close and no more than
// 300 seconds after it, so the keeper cannot pick a later,
// more favourable price.
//
// Id layout, per series:
//   House odds, mode 1: 30m base 5000000, 1h base 6000000,
//   4h base 7000000, 1d base 8000000.
//   id = base + floor(now / duration)
//   close = (epoch + 1) * duration
//   question = Will SOL close above $X in 30m / 1h / 4h / 1d?
//   threshold X = live CoinGecko price at creation, to two decimals.
//
// Run: npm run dry (no transactions) or npm start (one pass, then exit).
// Schedule it every 5 minutes. Each market costs rent for the market
// account plus the vault token account, about 0.005 SOL per market,
// paid from the deploy wallet. That is the recurring cost to watch.
//
// Settle-only mode: node keeper/recurring.mjs --settle-only [--dry-run].
// A dedicated pass that runs in the first seconds after a close.
// It never creates markets, and only handles markets that closed
// in the last 45 seconds. Older markets are left to the 5 minute
// pass and CancelStale. Same shape as the Vercel api/keeper.ts
// ?mode=settle pass: fetch one close price per asset, post it,
// send every Resolve for that asset at once.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HELIUS_API_KEY = process.env.HELIUS_API_KEY || (() => {
  try {
    const p = path.join(__dirname, '..', 'hidden_files', 'helius-rpc-url.txt');
    return fs.readFileSync(p, 'utf8').trim();
  } catch { return ''; }
})();
const RPC_URL = HELIUS_API_KEY
  ? `https://devnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : 'https://api.devnet.solana.com';
const RPC_URL_FALLBACK = 'https://api.devnet.solana.com';
const PROGRAM_ID = new PublicKey('8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2');
const USDC_MINT = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const SETTLE_WINDOW_SECS = 600;
// The CoinGecko key comes from COINGECKO_API_KEY in the
// environment, or from hidden_files/coingecko-api-key.txt, same
// pattern as the Helius key, mode 600, never in GitHub, never
// logged. Without it the keeper falls back to the public
// CoinGecko API, which is rate limited but needs no key.
const COINGECKO_API_KEY = process.env.COINGECKO_API_KEY || (() => {
  try {
    const p = path.join(__dirname, '..', 'hidden_files', 'coingecko-api-key.txt');
    return fs.readFileSync(p, 'utf8').trim();
  } catch { return ''; }
})();
const COINGECKO_PRO_BASE = 'https://pro-api.coingecko.com/api/v3';
const COINGECKO_PUBLIC_BASE = 'https://api.coingecko.com/api/v3';
const SITE_URL = process.env.AGORA_SITE_URL || 'https://agora-alpha-nine.vercel.app';
const SETTLE_FRESH_SECS = 45;
const SETTLE_WAIT_POLLS = 10;
const SETTLE_WAIT_MS = 2000;
const KEYPAIR_PATH = path.join(__dirname, '..', 'hidden_files', 'agora-wallet.json');

function log(obj) {
  console.log(JSON.stringify({ at: new Date().toISOString(), ...obj }));
}

// ETH series, same ranges as the program,
// source_id_for_market_id in state.rs. BTC series: BTC bases
// 25000000 to 28000000. One shared pool for all three assets.
// Rounding is 2 decimals for ETH, same as SOL, whole dollars
// for BTC. Every series is house odds, mode 1.
const SERIES = [
  { label: '30m', seconds: 1800, baseId: 5000000, mode: 1, asset: 'SOL', coingeckoId: 'solana' },
  { label: '1h', seconds: 3600, baseId: 6000000, mode: 1, asset: 'SOL', coingeckoId: 'solana' },
  { label: '4h', seconds: 14400, baseId: 7000000, mode: 1, asset: 'SOL', coingeckoId: 'solana' },
  { label: '1d', seconds: 86400, baseId: 8000000, mode: 1, asset: 'SOL', coingeckoId: 'solana' },
  { label: '30m', seconds: 1800, baseId: 15000000, mode: 1, asset: 'ETH', coingeckoId: 'ethereum' },
  { label: '1h', seconds: 3600, baseId: 16000000, mode: 1, asset: 'ETH', coingeckoId: 'ethereum' },
  { label: '4h', seconds: 14400, baseId: 17000000, mode: 1, asset: 'ETH', coingeckoId: 'ethereum' },
  { label: '1d', seconds: 86400, baseId: 18000000, mode: 1, asset: 'ETH', coingeckoId: 'ethereum' },
  { label: '30m', seconds: 1800, baseId: 25000000, mode: 1, asset: 'BTC', coingeckoId: 'bitcoin' },
  { label: '1h', seconds: 3600, baseId: 26000000, mode: 1, asset: 'BTC', coingeckoId: 'bitcoin' },
  { label: '4h', seconds: 14400, baseId: 27000000, mode: 1, asset: 'BTC', coingeckoId: 'bitcoin' },
  { label: '1d', seconds: 86400, baseId: 28000000, mode: 1, asset: 'BTC', coingeckoId: 'bitcoin' },
];

function thresholdForAsset(asset, priceUsd) {
  if (asset === 'BTC') return Math.max(1, Math.round(priceUsd));
  return Math.max(0.01, Math.round(priceUsd * 100) / 100);
}

function thresholdTextForAsset(asset, thresholdUsd) {
  return asset === 'BTC' ? thresholdUsd.toFixed(0) : thresholdUsd.toFixed(2);
}

function sourceIdBytes(asset) {
  const out = new Uint8Array(32);
  const bytes = new TextEncoder().encode(asset);
  out.set(bytes.slice(0, 32));
  return out;
}

function marketPda(creator, id) {
  const idBytes = new Uint8Array(8);
  new DataView(idBytes.buffer).setBigUint64(0, BigInt(id), true);
  return PublicKey.findProgramAddressSync(
    [Buffer.from('market'), creator.toBuffer(), idBytes],
    PROGRAM_ID,
  );
}

function vaultPda(market) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('vault'), market.toBuffer()],
    PROGRAM_ID,
  );
}

function configPda() {
  return PublicKey.findProgramAddressSync([Buffer.from('config')], PROGRAM_ID);
}

function postedPricePda(sourceId) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('price'), sourceId],
    PROGRAM_ID,
  );
}

function borshU64(v) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(v), true);
  return out;
}
function borshU32(v) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, v, true);
  return out;
}
function borshI64(v) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, BigInt(v), true);
  return out;
}
function borshString(s) {
  const bytes = new TextEncoder().encode(s);
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length, true);
  out.set(bytes, 4);
  return out;
}
function concatParts(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
function instructionData(discriminant, ...parts) {
  const disc = new Uint8Array(1);
  disc[0] = discriminant;
  return Buffer.from(concatParts([disc, ...parts]));
}

function createMarketIx(creator, id, question, thresholdMicroUsd, closeTs, mode = 1, sigmaBps = 0) {
  const [market] = marketPda(creator, id);
  const [vault] = vaultPda(market);
  const parts = [borshU64(id), borshString(question), borshU64(thresholdMicroUsd), borshI64(closeTs), new Uint8Array([mode]), borshU32(sigmaBps)];
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: creator, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: instructionData(0, ...parts),
  });
}

function createConfigIx(keeper) {
  const [config] = configPda();
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: keeper, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: instructionData(11),
  });
}

function postPriceIx(keeper, asset, priceMicroUsd, priceTs) {
  const sourceId = sourceIdBytes(asset);
  const [config] = configPda();
  const [priceAccount] = postedPricePda(sourceId);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: keeper, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: priceAccount, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: instructionData(13, borshI64(priceMicroUsd), borshI64(priceTs), sourceId),
  });
}

function resolveIx(resolver, market, asset) {
  const [priceAccount] = postedPricePda(sourceIdBytes(asset));
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: resolver, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: priceAccount, isSigner: false, isWritable: false },
    ],
    data: instructionData(2),
  });
}

function decodeMarket(data) {
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    thresholdMicroUsd: d.getBigUint64(200, true),
    closeTs: d.getBigInt64(240, true),
    status: data[288],
    winningSide: data[289],
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function coingeckoFetch(path) {
  const headers = { accept: 'application/json' };
  let base = COINGECKO_PUBLIC_BASE;
  if (COINGECKO_API_KEY) {
    base = COINGECKO_PRO_BASE;
    headers['x-cg-pro-api-key'] = COINGECKO_API_KEY;
  }
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(`${base}${path}`, { headers, signal: ctrl.signal });
      if (!res.ok) return null;
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  } catch {
    return null;
  }
}

async function fetchLivePriceUsd(coingeckoId) {
  const data = await coingeckoFetch(`/simple/price?ids=${coingeckoId}&vs_currencies=usd`);
  const price = data?.[coingeckoId]?.usd;
  return typeof price === 'number' && price > 0 ? price : null;
}

async function fetchClosePrice(coingeckoId, closeTs) {
  const from = closeTs - 120;
  const to = closeTs + 600;
  const data = await coingeckoFetch(
    `/coins/${coingeckoId}/market_chart/range?vs_currency=usd&from=${from}&to=${to}`,
  );
  const prices = Array.isArray(data?.prices) ? data.prices : [];
  for (const point of prices) {
    const tsMs = Number(point?.[0]);
    const price = Number(point?.[1]);
    if (!Number.isFinite(tsMs) || !Number.isFinite(price) || price <= 0) continue;
    const ts = Math.floor(tsMs / 1000);
    if (ts >= closeTs && ts <= closeTs + 300) return { priceUsd: price, priceTs: ts };
  }
  return null;
}

async function sendAndConfirmHttps(connection, tx, signers, label) {
  const sig = await connection.sendTransaction(tx, signers);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const status = await connection.getSignatureStatus(sig, { searchTransactionHistory: true });
    const result = status?.value;
    if (result?.confirmationStatus === 'confirmed' || result?.confirmationStatus === 'finalized') {
      if (result.err) throw new Error(`${label} failed on chain`);
      return sig;
    }
    if (result?.err) throw new Error(`${label} failed on chain`);
    await sleep(2000);
  }
  throw new Error(`${label} sent but not confirmed in time`);
}

async function ensureConfig(connection, keeper, dryRun) {
  const [config] = configPda();
  const info = await connection.getAccountInfo(config);
  if (info) return;
  if (dryRun) {
    log({ action: 'would create config' });
    return;
  }
  const tx = new Transaction().add(createConfigIx(keeper.publicKey));
  const sig = await sendAndConfirmHttps(connection, tx, [keeper], 'create config');
  log({ action: 'config created', signature: sig });
}

async function postLivePrice(connection, keeper, asset, coingeckoId, dryRun) {
  const priceUsd = await fetchLivePriceUsd(coingeckoId);
  if (priceUsd === null) {
    log({ asset, action: 'live price unavailable' });
    return null;
  }
  if (dryRun) {
    log({ asset, action: 'would post price', priceUsd });
    return priceUsd;
  }
  const priceMicroUsd = Math.round(priceUsd * 1_000_000);
  const priceTs = Math.floor(Date.now() / 1000);
  const tx = new Transaction().add(postPriceIx(keeper.publicKey, asset, priceMicroUsd, priceTs));
  const sig = await sendAndConfirmHttps(connection, tx, [keeper], `post price ${asset}`);
  log({ action: 'price posted', asset, priceUsd, signature: sig });
  return priceUsd;
}

async function settleOne(connection, keeper, series, marketId, closeTs, dryRun) {
  const [market] = marketPda(keeper.publicKey, marketId);
  const info = await connection.getAccountInfo(market);
  if (!info) {
    log({ series: series.label, asset: series.asset, id: marketId, action: 'no market account' });
    return;
  }
  const decoded = decodeMarket(info.data);
  if (decoded.status !== 0) {
    log({ series: series.label, asset: series.asset, id: marketId, action: 'already settled' });
    return;
  }
  let close = null;
  for (let i = 0; i < SETTLE_WAIT_POLLS; i++) {
    close = await fetchClosePrice(series.coingeckoId, closeTs);
    if (close) break;
    await sleep(SETTLE_WAIT_MS);
  }
  if (!close) {
    log({ series: series.label, asset: series.asset, id: marketId, action: 'close price not ready' });
    return;
  }
  if (dryRun) {
    log({ series: series.label, asset: series.asset, id: marketId, action: 'would resolve', closeTs, priceUsd: close.priceUsd, priceTs: close.priceTs });
    return;
  }
  const priceMicroUsd = Math.round(close.priceUsd * 1_000_000);
  const postTx = new Transaction().add(postPriceIx(keeper.publicKey, series.asset, priceMicroUsd, close.priceTs));
  await sendAndConfirmHttps(connection, postTx, [keeper], `post close price ${series.asset}`);
  const resolveTx = new Transaction().add(resolveIx(keeper.publicKey, market, series.asset));
  const sig = await sendAndConfirmHttps(connection, resolveTx, [keeper], `resolve ${series.asset}`);
  log({ series: series.label, asset: series.asset, id: marketId, action: 'resolved', signature: sig, priceUsd: close.priceUsd });
  await refreshSupabaseBets(keeper, market);
  await refreshSupabaseMultis(keeper, market);
}

async function refreshSupabaseBets(keeper, marketAddress) {
  try {
    const timeSecs = Math.floor(Date.now() / 1000);
    const message = `Agora sign in\nWallet: ${keeper.publicKey.toBase58()}\nTime: ${timeSecs}`;
    const signature = ed25519.sign(new TextEncoder().encode(message), keeper.secretKey.slice(0, 32));
    const r = await fetch(`${SITE_URL}/api/bets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'refresh',
        wallet: keeper.publicKey.toBase58(),
        message,
        signature: Buffer.from(signature).toString('base64'),
        market_address: marketAddress.toBase58(),
      }),
    });
    const data = await r.json().catch(() => null);
    log({ action: 'supabase refresh', market: marketAddress.toBase58(), status: r.status, result: data });
  } catch (e) {
    log({ action: 'supabase refresh failed', market: marketAddress.toBase58(), error: String(e && e.message ? e.message : e) });
  }
}

async function refreshSupabaseMultis(keeper, marketAddress) {
  try {
    const timeSecs = Math.floor(Date.now() / 1000);
    const message = `Agora sign in\nWallet: ${keeper.publicKey.toBase58()}\nTime: ${timeSecs}`;
    const signature = ed25519.sign(new TextEncoder().encode(message), keeper.secretKey.slice(0, 32));
    const r = await fetch(`${SITE_URL}/api/multi`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'refresh-keeper',
        wallet: keeper.publicKey.toBase58(),
        message,
        signature: Buffer.from(signature).toString('base64'),
        market_address: marketAddress.toBase58(),
      }),
    });
    const data = await r.json().catch(() => null);
    log({ action: 'supabase multi refresh', market: marketAddress.toBase58(), status: r.status, result: data });
  } catch (e) {
    log({ action: 'supabase multi refresh failed', market: marketAddress.toBase58(), error: String(e && e.message ? e.message : e) });
  }
}

async function settleOnlyPass(connection, keeper, dryRun) {
  const now = Math.floor(Date.now() / 1000);
  await ensureConfig(connection, keeper, dryRun);
  let settleNow = now;
  {
    let nextClose = Infinity;
    for (const s of SERIES) {
      const epoch = Math.floor(now / s.seconds);
      const close = (epoch + 1) * s.seconds;
      if (close < nextClose) nextClose = close;
    }
    if (nextClose - now < 10 && nextClose - now > 0) {
      await sleep((nextClose - now + 2) * 1000);
      settleNow = Math.floor(Date.now() / 1000);
    }
  }
  for (const s of SERIES) {
    const epoch = Math.floor(settleNow / s.seconds);
    const closeTs = epoch * s.seconds;
    if (settleNow - closeTs > SETTLE_FRESH_SECS) continue;
    const marketId = s.baseId + epoch - 1;
    await settleOne(connection, keeper, s, marketId, closeTs, dryRun);
  }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const settleOnly = process.argv.includes('--settle-only');
  const now = Math.floor(Date.now() / 1000);
  const connection = new Connection(RPC_URL, 'confirmed');
  const secret = JSON.parse(fs.readFileSync(KEYPAIR_PATH, 'utf8'));
  const keeper = Keypair.fromSecretKey(Uint8Array.from(secret));
  const balance = await connection.getBalance(keeper.publicKey);
  log({ keeper: keeper.publicKey.toBase58(), balanceLamports: balance, balanceSol: balance / 1e9, dryRun, settleOnly, now });

  if (settleOnly) {
    await settleOnlyPass(connection, keeper, dryRun);
    return;
  }

  await ensureConfig(connection, keeper, dryRun);

  // Live price per asset, fetched once per pass. SOL failing
  // aborts the pass, as before. ETH or BTC failing only skips
  // that asset's series, so a stale price never stops the other
  // assets' markets.
  const prices = {};
  for (const asset of ['SOL', 'ETH', 'BTC']) {
    const s = SERIES.find((x) => x.asset === asset);
    const price = await postLivePrice(connection, keeper, asset, s.coingeckoId, dryRun);
    if (price !== null) prices[asset] = price;
  }
  if (prices.SOL === undefined) {
    log({ error: 'live SOL price unavailable, aborting this pass' });
    process.exit(1);
  }
  log({ livePriceUsd: prices.SOL, thresholdUsd: thresholdForAsset('SOL', prices.SOL) });
  if (prices.ETH) log({ asset: 'ETH', livePriceUsd: prices.ETH, thresholdUsd: thresholdForAsset('ETH', prices.ETH) });
  if (prices.BTC) log({ asset: 'BTC', livePriceUsd: prices.BTC, thresholdUsd: thresholdForAsset('BTC', prices.BTC) });
  log({ series: SERIES.map((s) => `${s.label}:${s.baseId}:mode${s.mode}:${s.asset}`) });

  for (const series of SERIES) {
    const priceUsd = prices[series.asset];
    if (priceUsd === undefined) {
      log({ series: series.label, asset: series.asset, action: 'skip, live price unavailable for this asset' });
      continue;
    }
    const thresholdUsd = thresholdForAsset(series.asset, priceUsd);
    const epoch = Math.floor(now / series.seconds);
    const id = series.baseId + epoch;
    const closeTs = (epoch + 1) * series.seconds;
    const question = `Will ${series.asset} close above $${thresholdTextForAsset(series.asset, thresholdUsd)} in ${series.label}?`;
    const [market] = marketPda(keeper.publicKey, id);
    const info = await connection.getAccountInfo(market);
    if (info) {
      const m = decodeMarket(info.data);
      log({ series: series.label, id, action: 'exists', status: m.status, closeTs: Number(m.closeTs) });
    } else if (closeTs <= now + 600) {
      log({ series: series.label, id, action: 'skip, less than 10 minutes left in this epoch, next epoch will be created' });
    } else if (dryRun) {
      log({ series: series.label, id, mode: series.mode, action: 'would create', question, closeTs });
    } else {
      const tx = new Transaction().add(
        createMarketIx(keeper.publicKey, id, question, BigInt(Math.round(thresholdUsd * 1000000)), closeTs, series.mode, 0),
      );
      const sig = await sendAndConfirmHttps(connection, tx, [keeper], 'CreateMarket');
      log({ series: series.label, id, action: 'created', question, closeTs, signature: sig });
    }

    const prevEpoch = epoch - 1;
    const prevId = series.baseId + prevEpoch;
    const prevClose = (prevEpoch + 1) * series.seconds;
    const [prevMarket] = marketPda(keeper.publicKey, prevId);
    const prevInfo = await connection.getAccountInfo(prevMarket);
    if (!prevInfo) {
      log({ series: series.label, id: prevId, action: 'previous market does not exist, nothing to settle' });
      continue;
    }
    const prev = decodeMarket(prevInfo.data);
    if (prev.status !== 0) {
      log({ series: series.label, id: prevId, action: 'previous market already settled', status: prev.status });
      continue;
    }
    if (now < Number(prev.closeTs) || now > Number(prev.closeTs) + SETTLE_WINDOW_SECS) {
      log({ series: series.label, id: prevId, action: 'previous market not in settle window', closeTs: Number(prev.closeTs) });
      continue;
    }
    if (dryRun) {
      log({ series: series.label, id: prevId, action: 'would resolve' });
      continue;
    }
    await settleOne(connection, keeper, series, prevId, prevClose, dryRun);
  }
}

main().catch((e) => {
  log({ error: String(e && e.message ? e.message : e) });
  process.exit(1);
});
