// Vercel serverless keeper for Agora, devnet only, no real money.
// Called every 5 minutes by cron-job.org, POST /api/keeper with
// header Authorization: Bearer <CRON_SECRET>. The same header is
// what Vercel's own Cron Jobs send, so this endpoint works for
// either caller. Without the secret it returns 401, so nobody on
// the internet can trigger market creation, which costs SOL rent.
//
// Prices come from CoinGecko, never from an on-chain oracle. The
// keeper fetches CoinGecko prices off chain and posts them on
// chain with the PostPrice instruction, signed by the keeper
// wallet. Bets, cash outs and resolves read those posted price
// accounts, so a bettor cannot price their own bet. Settlement
// uses the CoinGecko price at close: the keeper fetches the
// market chart range around close, takes the first price at or
// after close, posts it, then calls Resolve. The program only
// accepts a price whose price_ts is at close and no more than
// 300 seconds after it, so the keeper cannot pick a later,
// more favourable price.
//
// This is a port of keeper/recurring.mjs, with two serverless
// changes, both required by the 30 second cron-job.org timeout:
//   1. The whole pass has a 25 second budget. A transaction
//      that is sent but not confirmed in time is reported as
//      pending, and the next 5 minute pass retries inside the
//      10 minute settle window. The keeper is idempotent,
//      deterministic market ids, an existence check before
//      create, and a status check before resolve, so a skipped
//      or cut run is safe to retry.
//   2. The close price fetch retries every 2 seconds, up to 10
//      tries, about 20 seconds, so a close price CoinGecko has
//      not indexed yet is still caught.
//
// Settle-only mode: POST /api/keeper?mode=settle, or POST with
// JSON body {"mode":"settle"}, same Bearer <redacted> The settle pass runs in
// the first seconds after a close. It never creates markets,
// and only handles markets that closed in the last
// SETTLE_FRESH_SECS seconds. Older markets are left to the 5
// minute pass and CancelStale. A second cron-job.org job,
// "Agora settle", calls it every 30 minutes at :00 and :30 WAT,
// which covers every close: 30m at :00 and :30, 1h, 4h and 1d
// at :00.
//
// The keypair comes from a server only env var,
// DEPLOY_WALLET_SECRET, holding the base58 secret key, never a
// VITE_ var, never in GitHub, never in the bundle, never logged.
// The Helius key comes from HELIUS_API_KEY, same as /api/rpc.
// The CoinGecko key comes from COINGECKO_API_KEY, server only,
// never in GitHub, never in the bundle, never logged. Without
// it the keeper falls back to the public CoinGecko API, which
// is rate limited but needs no key. Supabase is updated through
// /api/bets with a signed message, exactly like the local
// keeper, so no Supabase key is here.
//
// Sigma is 0 at creation, unset: the program falls back to its
// per-asset sigma, SOL 300 bps, ETH 100 bps, BTC 80 bps per
// hour. The old Binance realised vol computation was dropped
// with the oracle removal; the fallback is the designed
// behaviour for an unset sigma, see Market::sigma_hourly_bps.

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

const HELIUS_API_KEY = process.env.HELIUS_API_KEY || '';
const RPC_URL = HELIUS_API_KEY
  ? `https://devnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : 'https://api.devnet.solana.com';
const PROGRAM_ID = new PublicKey('8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2');
const USDC_MINT = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const SETTLE_WINDOW_SECS = 600;
const COINGECKO_API_KEY = process.env.COINGECKO_API_KEY || '';
const COINGECKO_PRO_BASE = 'https://pro-api.coingecko.com/api/v3';
const COINGECKO_PUBLIC_BASE = 'https://api.coingecko.com/api/v3';
const SITE_URL = process.env.AGORA_SITE_URL || 'https://agora-alpha-nine.vercel.app';
// Whole pass budget, under cron-job.org's 30 second cap.
const PASS_BUDGET_MS = 25_000;
// Settle-only mode. A settle pass only handles markets that
// closed in the last 45 seconds. 45, not 30: the job fires at
// :00 or :30 and the request usually lands 2 to 5 seconds after
// the minute, so 45 tolerates up to about 15 seconds of firing
// latency and still only catches the market that just closed.
// The close price fetch itself decides ready versus not ready,
// the gate only stops the settle job from re-trying markets
// that closed a minute or more ago, those belong to the 5
// minute pass. A side effect worth knowing: at :30 the :00
// closes are 30 seconds old, still inside the gate, so a :30
// run gets a second chance at a :00 close whose first price
// CoinGecko had not indexed yet at :00.
const SETTLE_FRESH_SECS = 45;
const SETTLE_WAIT_POLLS = 10;
const SETTLE_WAIT_MS = 2_000;

// Series, same ranges as the program, source_id_for_market_id
// in state.rs. One shared pool for all three assets, same as
// the design: the pool does not care which asset a bet was on.
// Rounding is 2 decimals for ETH, same as SOL, whole dollars
// for BTC. Every series is house odds, mode 1. The CoinGecko
// id is what the keeper fetches and what the posted price
// account is bound to, via the source id "SOL", "ETH" or "BTC".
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

// Threshold from the live price: 2 decimals for SOL and ETH,
// whole dollars for BTC.
function thresholdForAsset(asset: string, priceUsd: number): number {
  if (asset === 'BTC') return Math.max(1, Math.round(priceUsd));
  return Math.max(0.01, Math.round(priceUsd * 100) / 100);
}

// Threshold as text in a market question: whole dollars for BTC.
function thresholdTextForAsset(asset: string, thresholdUsd: number): string {
  return asset === 'BTC' ? thresholdUsd.toFixed(0) : thresholdUsd.toFixed(2);
}

function json(res: any, status: number, body: unknown): void {
  res.setHeader('content-type', 'application/json');
  res.status(status).json(body);
}

// Base58 decode, no dependency. Same alphabet as api/bets.ts.
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Decode(s: string): Uint8Array {
  const bytes: number[] = [0];
  for (const ch of s) {
    const v = B58_ALPHABET.indexOf(ch);
    if (v < 0) throw new Error('bad base58');
    let carry = v;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let leading = 0;
  for (const ch of s) {
    if (ch !== '1') break;
    leading += 1;
  }
  const out = new Uint8Array(leading + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[leading + i] = bytes[bytes.length - 1 - i];
  return out;
}

// Source id bytes: the asset name, zero padded to 32 bytes,
// same as source_id_from_str in program/src/state.rs.
function sourceIdBytes(asset: string): Uint8Array {
  const out = new Uint8Array(32);
  const bytes = new TextEncoder().encode(asset);
  out.set(bytes.slice(0, 32));
  return out;
}

function marketPda(creator: PublicKey, id: number): [PublicKey, number] {
  const idBytes = new Uint8Array(8);
  new DataView(idBytes.buffer).setBigUint64(0, BigInt(id), true);
  return PublicKey.findProgramAddressSync(
    [Buffer.from('market'), creator.toBuffer(), idBytes],
    PROGRAM_ID,
  );
}

function vaultPda(market: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('vault'), market.toBuffer()],
    PROGRAM_ID,
  );
}

function configPda(): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([Buffer.from('config')], PROGRAM_ID);
}

function postedPricePda(sourceId: Uint8Array): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('price'), sourceId],
    PROGRAM_ID,
  );
}

function borshU64(v: number | bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(v), true);
  return out;
}
function borshU32(v: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, v, true);
  return out;
}
function borshI64(v: number | bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, BigInt(v), true);
  return out;
}
function borshString(s: string): Uint8Array {
  const bytes = new TextEncoder().encode(s);
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length, true);
  out.set(bytes, 4);
  return out;
}
function concatParts(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
function instructionData(discriminant: number, ...parts: Uint8Array[]): Buffer {
  const disc = new Uint8Array(1);
  disc[0] = discriminant;
  return Buffer.from(concatParts([disc, ...parts]));
}

function createMarketIx(
  creator: PublicKey,
  id: number,
  question: string,
  thresholdMicroUsd: bigint,
  closeTs: number,
  mode = 1,
  sigmaBps = 0,
): TransactionInstruction {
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

function createConfigIx(keeper: PublicKey): TransactionInstruction {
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

function postPriceIx(
  keeper: PublicKey,
  asset: string,
  priceMicroUsd: number,
  priceTs: number,
): TransactionInstruction {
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

function resolveIx(resolver: PublicKey, market: PublicKey, asset: string): TransactionInstruction {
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

function decodeMarket(data: Uint8Array): any {
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    thresholdMicroUsd: d.getBigUint64(200, true),
    closeTs: d.getBigInt64(240, true),
    status: data[288],
    winningSide: data[289],
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// CoinGecko fetch with the server key when set, public API as
// fallback. The key is never logged and never returned.
async function coingeckoFetch(path: string): Promise<any | null> {
  const headers: Record<string, string> = { accept: 'application/json' };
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

// Live price in USD for one CoinGecko id.
async function fetchLivePriceUsd(coingeckoId: string): Promise<number | null> {
  const data = await coingeckoFetch(`/simple/price?ids=${coingeckoId}&vs_currencies=usd`);
  const price = data?.[coingeckoId]?.usd;
  return typeof price === 'number' && price > 0 ? price : null;
}

// First CoinGecko price at or after a unix close time, from the
// market chart range. Returns the price and its timestamp, or
// null when CoinGecko has no point at or after close yet.
async function fetchClosePrice(
  coingeckoId: string,
  closeTs: number,
): Promise<{ priceUsd: number; priceTs: number } | null> {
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

export default async function handler(req: any, res: any): Promise<void> {
  const startedAt = Date.now();
  const timeLeft = (): number => PASS_BUDGET_MS - (Date.now() - startedAt);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    json(res, 405, { error: 'POST only' });
    return;
  }

  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    json(res, 500, { error: 'Keeper not configured' });
    return;
  }
  const auth = req.headers?.authorization;
  if (auth !== `Bearer ${cronSecret}`) {
    json(res, 401, { error: 'Unauthorized' });
    return;
  }

  const walletSecret = process.env.DEPLOY_WALLET_SECRET;
  if (!walletSecret) {
    json(res, 500, { error: 'Keeper wallet not configured' });
    return;
  }

  // Settle-only mode: ?mode=settle, or POST JSON body
  // {"mode":"settle"}. Anything else is the full create plus
  // settle pass. Same Bearer <redacted> either way.
  let reqMode = '';
  try {
    if (req.query && typeof req.query.mode === 'string') reqMode = req.query.mode;
    if (!reqMode && req.body) {
      const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      if (b && typeof b.mode === 'string') reqMode = b.mode;
    }
  } catch {
    reqMode = '';
  }
  const mode = reqMode === 'settle' ? 'settle' : 'full';

  const logs: any[] = [];
  const created: any[] = [];
  const resolved: any[] = [];
  const skipped: any[] = [];
  const errors: string[] = [];
  const pending: any[] = [];
  const log = (obj: any): void => {
    logs.push(obj);
  };

  async function sendAndConfirmHttps(
    connection: Connection,
    tx: Transaction,
    signers: any[],
    label: string,
  ): Promise<string> {
    const sig = await connection.sendTransaction(tx, signers);
    const deadline = Math.min(Date.now() + 20_000, startedAt + PASS_BUDGET_MS);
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
    // Sent but not confirmed in budget. The next pass will see
    // the market on chain, so this is pending, not a failure.
    pending.push({ label, signature: sig });
    throw new Error(`${label} sent but not confirmed in time`);
  }

  async function ensureConfig(connection: Connection, keeper: Keypair): Promise<void> {
    const [config] = configPda();
    const info = await connection.getAccountInfo(config);
    if (info) return;
    try {
      const tx = new Transaction().add(createConfigIx(keeper.publicKey));
      const sig = await sendAndConfirmHttps(connection, tx, [keeper], 'create config');
      log({ action: 'config created', signature: sig });
    } catch (e: any) {
      errors.push(`create config failed: ${String(e && e.message ? e.message : e)}`);
    }
  }

  async function postLivePrice(
    connection: Connection,
    keeper: Keypair,
    asset: string,
    coingeckoId: string,
  ): Promise<number | null> {
    const priceUsd = await fetchLivePriceUsd(coingeckoId);
    if (priceUsd === null) {
      errors.push(`live price unavailable for ${asset}`);
      return null;
    }
    const priceMicroUsd = Math.round(priceUsd * 1_000_000);
    const priceTs = Math.floor(Date.now() / 1000);
    try {
      const tx = new Transaction().add(postPriceIx(keeper.publicKey, asset, priceMicroUsd, priceTs));
      const sig = await sendAndConfirmHttps(connection, tx, [keeper], `post price ${asset}`);
      log({ action: 'price posted', asset, priceUsd, signature: sig });
    } catch (e: any) {
      errors.push(`post price failed for ${asset}: ${String(e && e.message ? e.message : e)}`);
      return null;
    }
    return priceUsd;
  }

  async function settleOne(
    connection: Connection,
    keeper: Keypair,
    series: (typeof SERIES)[number],
    marketId: number,
    closeTs: number,
  ): Promise<void> {
    const [market] = marketPda(keeper.publicKey, marketId);
    const info = await connection.getAccountInfo(market);
    if (!info) {
      skipped.push({ series: series.label, asset: series.asset, id: marketId, action: 'no market account' });
      return;
    }
    const decoded = decodeMarket(info.data);
    if (decoded.status !== 0) {
      skipped.push({ series: series.label, asset: series.asset, id: marketId, action: 'already settled' });
      return;
    }
    // Fetch the CoinGecko close price, retrying while CoinGecko
    // indexes it, inside the pass budget.
    let close: { priceUsd: number; priceTs: number } | null = null;
    for (let i = 0; i < SETTLE_WAIT_POLLS; i++) {
      if (timeLeft() < 5000) break;
      close = await fetchClosePrice(series.coingeckoId, closeTs);
      if (close) break;
      await sleep(SETTLE_WAIT_MS);
    }
    if (!close) {
      skipped.push({ series: series.label, asset: series.asset, id: marketId, action: 'close price not ready' });
      return;
    }
    const priceMicroUsd = Math.round(close.priceUsd * 1_000_000);
    try {
      const postTx = new Transaction().add(postPriceIx(keeper.publicKey, series.asset, priceMicroUsd, close.priceTs));
      await sendAndConfirmHttps(connection, postTx, [keeper], `post close price ${series.asset}`);
      const resolveTx = new Transaction().add(resolveIx(keeper.publicKey, market, series.asset));
      const sig = await sendAndConfirmHttps(connection, resolveTx, [keeper], `resolve ${series.asset}`);
      resolved.push({ series: series.label, asset: series.asset, id: marketId, signature: sig, priceUsd: close.priceUsd });
      log({ action: 'market resolved', asset: series.asset, id: marketId, priceUsd: close.priceUsd, signature: sig });
      await refreshSupabaseBets(keeper, market);
      await refreshSupabaseMultis(keeper, market);
    } catch (e: any) {
      errors.push(`settle failed for ${series.asset} ${marketId}: ${String(e && e.message ? e.message : e)}`);
    }
  }

  async function refreshSupabaseBets(keeper: Keypair, marketAddress: PublicKey): Promise<void> {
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
    } catch (e: any) {
      log({ action: 'supabase refresh failed', market: marketAddress.toBase58(), error: String(e && e.message ? e.message : e) });
    }
  }

  async function refreshSupabaseMultis(keeper: Keypair, marketAddress: PublicKey): Promise<void> {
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
    } catch (e: any) {
      log({ action: 'supabase multi refresh failed', market: marketAddress.toBase58(), error: String(e && e.message ? e.message : e) });
    }
  }

  try {
    const now = Math.floor(Date.now() / 1000);
    const connection = new Connection(RPC_URL, 'confirmed');
    const secretBytes = base58Decode(walletSecret.trim());
    if (secretBytes.length !== 64) throw new Error('Keeper wallet secret is not a 64 byte key');
    const keeper = Keypair.fromSecretKey(secretBytes);
    const balance = await connection.getBalance(keeper.publicKey);
    log({ keeper: keeper.publicKey.toBase58(), balanceLamports: balance, balanceSol: balance / 1e9, now });

    if (mode === 'settle') {
      // Settle-only pass. No creation, no live price fetch beyond
      // the close price. Only markets that closed in the last
      // SETTLE_FRESH_SECS seconds are handled. cron-job.org may
      // start a job a few seconds early: if the next close is
      // less than 10 seconds away, wait until 2 seconds after
      // it, so the pass settles the market that just closed
      // instead of no-op-ing on the previous one.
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
      await ensureConfig(connection, keeper);
      for (const s of SERIES) {
        if (timeLeft() < 5000) break;
        const epoch = Math.floor(settleNow / s.seconds);
        const closeTs = epoch * s.seconds;
        if (settleNow - closeTs > SETTLE_FRESH_SECS) continue;
        const marketId = s.baseId + epoch - 1;
        await settleOne(connection, keeper, s, marketId, closeTs);
      }
    } else {
      // Full pass: post live prices, create the current markets,
      // then settle markets that closed in the last settle
      // window, 600 seconds.
      await ensureConfig(connection, keeper);
      const livePrices: Record<string, number> = {};
      for (const asset of ['SOL', 'ETH', 'BTC']) {
        if (timeLeft() < 8000) break;
        const s = SERIES.find((x) => x.asset === asset) as (typeof SERIES)[number];
        const price = await postLivePrice(connection, keeper, asset, s.coingeckoId);
        if (price !== null) livePrices[asset] = price;
      }
      for (const s of SERIES) {
        if (timeLeft() < 8000) break;
        const epoch = Math.floor(now / s.seconds);
        const marketId = s.baseId + epoch;
        const closeTs = (epoch + 1) * s.seconds;
        const [market] = marketPda(keeper.publicKey, marketId);
        const info = await connection.getAccountInfo(market);
        if (info) continue;
        const priceUsd = livePrices[s.asset];
        if (priceUsd === undefined) {
          skipped.push({ series: s.label, asset: s.asset, id: marketId, action: 'no live price, market not created' });
          continue;
        }
        const threshold = thresholdForAsset(s.asset, priceUsd);
        const thresholdMicroUsd = BigInt(Math.round(threshold * 1_000_000));
        const question = `Will ${s.asset} close above $${thresholdTextForAsset(s.asset, threshold)} in ${s.label}?`;
        try {
          const tx = new Transaction().add(
            createMarketIx(keeper.publicKey, marketId, question, thresholdMicroUsd, closeTs, s.mode, 0),
          );
          const sig = await sendAndConfirmHttps(connection, tx, [keeper], `create ${s.asset} ${s.label}`);
          created.push({ series: s.label, asset: s.asset, id: marketId, signature: sig, threshold });
          log({ action: 'market created', asset: s.asset, id: marketId, threshold, signature: sig });
        } catch (e: any) {
          errors.push(`create failed for ${s.asset} ${s.label}: ${String(e && e.message ? e.message : e)}`);
        }
      }
      for (const s of SERIES) {
        if (timeLeft() < 5000) break;
        const epoch = Math.floor(now / s.seconds);
        const closeTs = epoch * s.seconds;
        if (now - closeTs > SETTLE_WINDOW_SECS) continue;
        const marketId = s.baseId + epoch - 1;
        await settleOne(connection, keeper, s, marketId, closeTs);
      }
    }
  } catch (e: any) {
    errors.push(String(e && e.message ? e.message : e));
  }

  json(res, 200, { ok: errors.length === 0, mode, created, resolved, skipped, errors, pending, logs });
}
