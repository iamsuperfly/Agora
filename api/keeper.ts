// Vercel serverless keeper for Agora, devnet only, no real money.
// Called every 5 minutes by cron-job.org, POST /api/keeper with
// header Authorization: Bearer <CRON_SECRET>. The same header is
// what Vercel's own Cron Jobs send, so this endpoint works for
// either caller. Without the secret it returns 401, so nobody on
// the internet can trigger market creation, which costs SOL rent.
//
// This is a port of keeper/recurring.mjs, with two serverless
// changes, both required by the 30 second cron-job.org timeout:
//   1. The Pyth fresh price wait is capped at about 20 seconds.
//      If the price is not fresh yet, the resolve is skipped and
//      the next 5 minute pass retries inside the 10 minute
//      settle window. The keeper is idempotent, deterministic
//      market ids, an existence check before create, and a
//      status check before resolve, so a skipped or cut run is
//      safe to retry.
//   2. The whole pass has a 25 second budget. A transaction
//      that is sent but not confirmed in time is reported as
//      pending, and the next pass sees the market on chain.
//
// Settle-only mode, 5 Dec 2026, pull route 6 Dec 2026: POST
// /api/keeper?mode=settle, or POST with JSON body
// {"mode":"settle"}, same Bearer auth. The settle pass runs in
// the first seconds after a close, because settlement now uses
// the first Pyth update published at or after close, fetched
// from Hermes and posted on chain, and the program only
// accepts that update, prev_publish_time below close and
// publish_time at or after close. It never creates markets,
// never fetches realised vol, and only handles markets that
// closed in the last SETTLE_FRESH_SECS seconds. Older markets
// are left to the 5 minute pass and CancelStale. It fetches
// one close update per feed, posts it and sends every Resolve
// for that feed at once, all feeds in parallel, and confirms
// them, so even a midnight run with 12 resolves fits the 25
// second budget. A second cron-job.org job, "Agora settle",
// calls it every 30 minutes at :00 and :30 WAT, which covers
// every close: 30m at :00 and :30, 1h, 4h and 1d at :00.
//
// The keypair comes from a server only env var,
// DEPLOY_WALLET_SECRET, holding the base58 secret key, never a
// VITE_ var, never in GitHub, never in the bundle, never logged.
// The Helius key comes from HELIUS_API_KEY, same as /api/rpc.
// Supabase is updated through /api/bets with a signed message,
// exactly like the local keeper, so no Supabase key is here.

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
import { PythSolanaReceiver } from '@pythnetwork/pyth-solana-receiver';

const HELIUS_API_KEY = process.env.HELIUS_API_KEY || '';
const RPC_URL = HELIUS_API_KEY
  ? `https://devnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : 'https://api.devnet.solana.com';
const PROGRAM_ID = new PublicKey('8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2');
const USDC_MINT = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const PYTH_FEED_ACCOUNT = new PublicKey('7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE');
const PYTH_FEED_ID_HEX = 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d';
// ETH/USD sponsored push-feed account, shard 1, derived with
// Pyth's own SDK rule. Shard 0 stalled 5 Dec 2026, last publish
// 17:20:32 WAT, about 4h45m stale. Shard 1 holds the same ETH
// feed id, Fully verified, publishing live, but slowly, gaps
// over 300 seconds seen live. The push accounts are only the
// live price for creating markets now, settlement uses the
// pull route, so the slow ETH push feed no longer strands
// settlements.
const PYTH_ETH_FEED_ACCOUNT = new PublicKey('4Ruku1Seg5iaUQT9pQmbfR9RB1r4iYWmiZhrh9A2idwo');
const PYTH_ETH_FEED_ID_HEX = 'ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace';
// BTC/USD sponsored push-feed account, shard 0, derived with
// Pyth's own SDK rule and verified live on devnet 5 Dec 2026,
// Step 0, see RUN_LOG.md: BTC $43746.95, 47 seconds old.
const PYTH_BTC_FEED_ACCOUNT = new PublicKey('4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo');
const PYTH_BTC_FEED_ID_HEX = 'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43';
const SETTLE_WINDOW_SECS = 600;
// Settlement, pull route, 6 Dec 2026: the keeper fetches the
// first Pyth update at or after close from Hermes, posts its
// signed VAA on chain with the Pyth receiver SDK, and passes
// the posted account to Resolve. The program enforces the
// first-crossing rule, prev_publish_time below close and
// publish_time at or after close, so no keeper can pick a
// later price. There is no pin and no fallback to the push
// feed accounts for settlement: the push accounts still feed
// the live price for creating markets, but a market is only
// settled on a pulled update. If the Hermes fetch fails, the
// market is left open for the next pass, it is never settled
// on a late push price. The Pyth API key comes from
// PYTH_API_KEY, server only, never a VITE_ var, never in
// GitHub, never in the bundle, never logged. Without it the
// keeper creates markets but cannot settle any. Hermes needs
// the key since the 26 Aug 2026 upgrade, without it every
// request answers 401. The key is a trial, it expires about
// 10 Feb 2027, 66 days from the 6 Dec 2026 signup.
const PYTH_API_KEY = process.env.PYTH_API_KEY || '';
const HERMES_HOSTS = ['https://hermes.pyth.network', 'https://pyth.dourolabs.app/hermes'];
const SITE_URL = process.env.AGORA_SITE_URL || 'https://agora.vercel.app';
// Whole pass budget, under cron-job.org's 30 second cap.
const PASS_BUDGET_MS = 25_000;
// Settle-only mode, 5 Dec 2026, pull route 6 Dec 2026. A
// settle pass only handles markets that closed in the last 45
// seconds. 45, not 30: the job fires at :00 or :30 and the
// request usually lands 2 to 5 seconds after the minute, so
// 45 tolerates up to about 15 seconds of firing latency and
// still only catches the market that just closed. The Hermes
// fetch itself decides ready versus not ready, the gate only
// stops the settle job from re-trying markets that closed a
// minute or more ago, those belong to the 5 minute pass. A
// side effect worth knowing: at :30 the :00 closes are 30
// seconds old, still inside the gate, so a :30 run gets a
// second chance at a :00 close whose first update Hermes had
// not indexed yet at :00.
// The settle fetch retries every 2 seconds, up to 10 tries,
// about 20 seconds, so a first update that Hermes indexes a
// few seconds after close is still caught. A first update
// that is still missing after that is caught by the 5 minute
// pass, or by a later settle run inside the window.
const SETTLE_FRESH_SECS = 45;
const SETTLE_WAIT_POLLS = 10;
const SETTLE_WAIT_MS = 2_000;

// ETH series, 5 Dec 2026, step 6, ETH first. ETH bases 15000000
// to 18000000, same ranges as the program, feed_id_for_market_id
// in state.rs. BTC series, 5 Dec 2026, step 6, BTC after ETH:
// BTC bases 25000000 to 28000000. One shared pool for all three
// assets, same as the design: the pool does not care which asset a
// bet was on. Rounding is 2 decimals for ETH, same as SOL, whole
// dollars for BTC. Every series is house odds, mode 1.
const SERIES = [
  { label: '30m', seconds: 1800, baseId: 5000000, mode: 1, asset: 'SOL', feedAccount: PYTH_FEED_ACCOUNT, feedIdHex: PYTH_FEED_ID_HEX },
  { label: '1h', seconds: 3600, baseId: 6000000, mode: 1, asset: 'SOL', feedAccount: PYTH_FEED_ACCOUNT, feedIdHex: PYTH_FEED_ID_HEX },
  { label: '4h', seconds: 14400, baseId: 7000000, mode: 1, asset: 'SOL', feedAccount: PYTH_FEED_ACCOUNT, feedIdHex: PYTH_FEED_ID_HEX },
  { label: '1d', seconds: 86400, baseId: 8000000, mode: 1, asset: 'SOL', feedAccount: PYTH_FEED_ACCOUNT, feedIdHex: PYTH_FEED_ID_HEX },
  { label: '30m', seconds: 1800, baseId: 15000000, mode: 1, asset: 'ETH', feedAccount: PYTH_ETH_FEED_ACCOUNT, feedIdHex: PYTH_ETH_FEED_ID_HEX },
  { label: '1h', seconds: 3600, baseId: 16000000, mode: 1, asset: 'ETH', feedAccount: PYTH_ETH_FEED_ACCOUNT, feedIdHex: PYTH_ETH_FEED_ID_HEX },
  { label: '4h', seconds: 14400, baseId: 17000000, mode: 1, asset: 'ETH', feedAccount: PYTH_ETH_FEED_ACCOUNT, feedIdHex: PYTH_ETH_FEED_ID_HEX },
  { label: '1d', seconds: 86400, baseId: 18000000, mode: 1, asset: 'ETH', feedAccount: PYTH_ETH_FEED_ACCOUNT, feedIdHex: PYTH_ETH_FEED_ID_HEX },
  { label: '30m', seconds: 1800, baseId: 25000000, mode: 1, asset: 'BTC', feedAccount: PYTH_BTC_FEED_ACCOUNT, feedIdHex: PYTH_BTC_FEED_ID_HEX },
  { label: '1h', seconds: 3600, baseId: 26000000, mode: 1, asset: 'BTC', feedAccount: PYTH_BTC_FEED_ACCOUNT, feedIdHex: PYTH_BTC_FEED_ID_HEX },
  { label: '4h', seconds: 14400, baseId: 27000000, mode: 1, asset: 'BTC', feedAccount: PYTH_BTC_FEED_ACCOUNT, feedIdHex: PYTH_BTC_FEED_ID_HEX },
  { label: '1d', seconds: 86400, baseId: 28000000, mode: 1, asset: 'BTC', feedAccount: PYTH_BTC_FEED_ACCOUNT, feedIdHex: PYTH_BTC_FEED_ID_HEX },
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

// Realised vol, Realised vol fix 1 and the horizon fix, 5 Dec 2026:
// sigma is a blend, not one window. The short window is the
// last 60 one minute candles, the long window is the last 168
// one hour candles (7 days). Blend is 25 percent short plus 75
// percent long. Why: the 60 minute window alone is pro-cyclical,
// in a crash hour it prices crash vol into the next 30 minutes
// and flattens every market toward even money. The review example,
// spot 55.89, threshold 55.13, 18m32s left: short vol alone
// gives Yes 1.12x, the blend gives Yes 1.01x and No about
// 22x, close to the fair 1.02x / 31x. The long window alone
// would give Yes 1.01x and No capped at 50x, too extreme the
// other way, so the blend keeps both horizons in the price.
// Binance.us first, Binance.com second, Bitget third, Bybit
// fourth, CoinGecko is never used for vol, it lags. Floor 50
// bps (0.5 percent per hour) so a flat hour does not make odds
// extreme, ceiling 200 bps (2.0 percent per hour, 187 percent
// annualised) so a spike cannot flatten every market to even
// money; the old 800 bps ceiling never bound on anything real.
// On any fetch failure the hardcoded sigma for the asset,
// clamped to the ceiling, is the fallback, SOL 200, ETH 100,
// BTC 80 bps, and the pass never stops. Fetched once per asset
// per keeper pass and cached for all four durations of that
// asset, so a pass does 6 candle fetches, not 24.
const REALISED_VOL_SHORT_CANDLES = 60;
const REALISED_VOL_LONG_CANDLES = 168;
const REALISED_VOL_SHORT_WEIGHT = 0.25;
const REALISED_VOL_MIN_BPS = 50;
const REALISED_VOL_MAX_BPS = 200;
const REALISED_VOL_FALLBACK_BPS: Record<string, number> = { SOL: 300, ETH: 100, BTC: 80 };
function bpsFromCloses(closes: number[], returnsPerHour: number): number | null {
  const ok = closes.filter((v) => Number.isFinite(v) && v > 0);
  if (ok.length < 30) return null;
  const rets: number[] = [];
  for (let i = 1; i < ok.length; i++) rets.push(Math.log(ok[i] / ok[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (rets.length - 1);
  const sigmaHourly = Math.sqrt(variance) * Math.sqrt(returnsPerHour);
  return sigmaHourly * 10000;
}
function clampVolBps(bps: number): number {
  return Math.round(Math.min(REALISED_VOL_MAX_BPS, Math.max(REALISED_VOL_MIN_BPS, bps)));
}
async function fetchCloses(url: string): Promise<number[] | null> {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) return null;
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  } catch {
    return null;
  }
}
async function fetchRealisedVolBps(asset: string): Promise<{ bps: number; source: string }> {
  const symbol = `${asset}USDT`;
  const fallback = Math.min(REALISED_VOL_FALLBACK_BPS[asset] ?? 300, REALISED_VOL_MAX_BPS);
  const sources: Array<{ name: string; short: string; long: string; closes: (data: any) => number[] }> = [
    { name: 'binance.us', short: `https://api.binance.us/api/v3/klines?symbol=${symbol}&interval=1m&limit=${REALISED_VOL_SHORT_CANDLES + 1}`, long: `https://api.binance.us/api/v3/klines?symbol=${symbol}&interval=1h&limit=${REALISED_VOL_LONG_CANDLES + 1}`, closes: (d) => (Array.isArray(d) ? d : []).map((c: any) => Number(c[4])) },
    { name: 'binance.com', short: `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=1m&limit=${REALISED_VOL_SHORT_CANDLES + 1}`, long: `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=1h&limit=${REALISED_VOL_LONG_CANDLES + 1}`, closes: (d) => (Array.isArray(d) ? d : []).map((c: any) => Number(c[4])) },
    { name: 'bitget', short: `https://api.bitget.com/api/v2/spot/market/candles?symbol=${symbol}&granularity=1min&limit=${REALISED_VOL_SHORT_CANDLES + 1}`, long: `https://api.bitget.com/api/v2/spot/market/candles?symbol=${symbol}&granularity=1h&limit=${REALISED_VOL_LONG_CANDLES + 1}`, closes: (d) => (Array.isArray(d?.data) ? d.data : []).map((c: any) => Number(c[4])) },
    { name: 'bybit', short: `https://api.bybit.com/v5/market/kline?category=spot&symbol=${symbol}&interval=1&limit=${REALISED_VOL_SHORT_CANDLES + 1}`, long: `https://api.bybit.com/v5/market/kline?category=spot&symbol=${symbol}&interval=60&limit=${REALISED_VOL_LONG_CANDLES + 1}`, closes: (d) => (Array.isArray(d?.result?.list) ? [...d.result.list].reverse() : []).map((c: any) => Number(c[4])) },
  ];
  for (const src of sources) {
    const shortData = await fetchCloses(src.short);
    const longData = await fetchCloses(src.long);
    const shortBps = shortData === null ? null : bpsFromCloses(src.closes(shortData), 60);
    const longBps = longData === null ? null : bpsFromCloses(src.closes(longData), 1);
    if (shortBps === null && longBps === null) continue;
    if (shortBps !== null && longBps !== null) return { bps: clampVolBps(REALISED_VOL_SHORT_WEIGHT * shortBps + (1 - REALISED_VOL_SHORT_WEIGHT) * longBps), source: src.name };
    return { bps: clampVolBps((shortBps ?? longBps) as number), source: `${src.name}-partial` };
  }
  return { bps: fallback, source: 'fallback' };
}
async function fetchRealisedVols(): Promise<Record<string, { bps: number; source: string }>> {
  const out: Record<string, { bps: number; source: string }> = {};
  for (const asset of ['SOL', 'ETH', 'BTC']) out[asset] = await fetchRealisedVolBps(asset);
  return out;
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

function resolveIx(resolver: PublicKey, market: PublicKey, feedAccount: PublicKey = PYTH_FEED_ACCOUNT): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: resolver, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: feedAccount, isSigner: false, isWritable: false },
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

function parsePythPrice(data: Uint8Array, feedIdHex: string = PYTH_FEED_ID_HEX): any {
  const buf = Buffer.from(data);
  if (buf.length < 134) return null;
  if (buf.subarray(0, 8).toString('hex') !== '22f123639d7ef4cd') return null;
  if (buf[40] !== 1) return null;
  const off = 41;
  if (buf.subarray(off, off + 32).toString('hex') !== feedIdHex) return null;
  const price = buf.readBigInt64LE(off + 32);
  const exponent = buf.readInt32LE(off + 48);
  const publishTime = Number(buf.readBigInt64LE(off + 52));
  const prevPublishTime = Number(buf.readBigInt64LE(off + 60));
  return { priceUsd: Number(price) * 10 ** exponent, publishTime, prevPublishTime };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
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
  // settle pass. Same Bearer auth either way.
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

  // Decode prev_publish_time out of a Hermes accumulator
  // update (binary.data[0], base64). The upgraded Hermes
  // returns accumulator data, not a classic Wormhole VAA:
  // magic "PNAU", version 1.0, then a VAA, then one or more
  // price feed messages. A price feed message carries
  // publish_time and prev_publish_time (big-endian), which is
  // what the crossing rule needs. This mirrors the
  // price-service SDK's parseAccumulatorUpdateData plus
  // parsePriceFeedMessage. Returns null when the bytes are
  // not a valid accumulator update for the requested feed, or
  // when its publish_time does not match the parsed reply, so
  // a wrong update can never slip through. A decode failure
  // never throws: the caller falls back or reports the
  // update as unusable.
  function decodeAccumulatorPrevPublishTime(
    base64: string,
    feedIdHex: string,
    parsedPublishTime: number,
  ): number | null {
    try {
      const data = Buffer.from(base64, 'base64');
      if (data.length < 7) return null;
      if (data.subarray(0, 4).toString('hex') !== '504e4155') return null;
      if (data[4] !== 1 || data[5] !== 0) return null;
      let cursor = 6;
      const trailingSize = data.readUInt8(cursor);
      cursor += 1 + trailingSize;
      if (cursor >= data.length) return null;
      cursor += 1;
      if (cursor + 2 > data.length) return null;
      const vaaSize = data.readUInt16BE(cursor);
      cursor += 2 + vaaSize;
      if (cursor >= data.length) return null;
      const numUpdates = data.readUInt8(cursor);
      cursor += 1;
      for (let i = 0; i < numUpdates; i++) {
        if (cursor + 2 > data.length) return null;
        const messageSize = data.readUInt16BE(cursor);
        cursor += 2;
        if (cursor + messageSize > data.length) return null;
        const message = data.subarray(cursor, cursor + messageSize);
        cursor += messageSize;
        if (cursor >= data.length) return null;
        const numProofs = data.readUInt8(cursor);
        cursor += 1 + 20 * numProofs;
        if (cursor > data.length) return null;
        if (message.length < 85) continue;
        if (message.readUInt8(0) !== 0) continue;
        const feedId = message.subarray(1, 33).toString('hex');
        if (feedId !== feedIdHex) continue;
        const publishTime = Number(message.readBigInt64BE(53));
        if (publishTime !== parsedPublishTime) return null;
        return Number(message.readBigInt64BE(61));
      }
      return null;
    } catch {
      return null;
    }
  }

  // Pull route, 6 Dec 2026. Fetch the first Pyth update at
  // or after close from Hermes, with the API key. Returns the
  // signed update (accumulator data, base64) plus its publish
  // and previous publish times, or a reason it is not usable.
  // 'ok' only when the update crosses close, publish_time at
  // or after close and prev_publish_time before close, which
  // is what the program enforces. prev_publish_time is
  // decoded from the signed binary update, falling back to
  // parsed.metadata, because parsed.price never carries it:
  // a Price only holds price, conf, expo and publish_time.
  // 'not-ready' when Hermes has no update at or after close
  // yet, 404, so the caller retries. 'not-first' when Hermes
  // returned an update that does not cross close, so no
  // update can settle this market now and the caller must not
  // retry the same close. 'key-error' when Hermes answers
  // 401 or 403, the key is missing, wrong, or has no access
  // to the feed. Tries the main Hermes host first, then the
  // Douro Labs host.
  async function fetchClosePriceUpdate(
    feedIdHex: string,
    closeTs: number,
    attempts: number,
    intervalMs: number,
  ): Promise<
    | { status: 'ok'; vaa: string; publishTime: number; prevPublishTime: number }
    | { status: 'not-ready'; detail: string }
    | { status: 'not-first'; publishTime: number; prevPublishTime: number }
    | { status: 'key-error'; httpStatus: number; detail: string }
    | { status: 'error'; detail: string }
  > {
    if (!PYTH_API_KEY) {
      return { status: 'key-error', httpStatus: 0, detail: 'PYTH_API_KEY is not set in Vercel, the keeper cannot fetch a close update' };
    }
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (timeLeft() < 8000) return { status: 'error', detail: 'pass budget low, Hermes fetch stopped' };
      for (const host of HERMES_HOSTS) {
        const url = `${host}/v2/updates/price/${closeTs}?ids[]=${feedIdHex}&encoding=base64&parsed=true`;
        try {
          const res = await fetch(url, {
            headers: { Authorization: `Bearer ${PYTH_API_KEY}` },
            signal: AbortSignal.timeout(8000),
          });
          if (res.status === 401 || res.status === 403) {
            const detail = await res.text().catch(() => '');
            return { status: 'key-error', httpStatus: res.status, detail: detail.slice(0, 120) };
          }
          if (res.status === 404) {
            log({ action: 'hermes fetch', host, feedIdHex, closeTs, status: 404, detail: 'no update at or after close yet' });
            break;
          }
          if (!res.ok) {
            log({ action: 'hermes fetch', host, feedIdHex, closeTs, status: res.status });
            continue;
          }
          const body: any = await res.json();
          const vaa = Array.isArray(body?.binary?.data) ? body.binary.data[0] : null;
          const parsed = Array.isArray(body?.parsed) ? body.parsed[0] : null;
          const publishTime = parsed?.price?.publish_time ?? null;
          if (typeof vaa !== 'string' || typeof publishTime !== 'number') {
            return { status: 'error', detail: 'hermes reply had no usable update for this feed' };
          }
          // prev_publish_time is not inside parsed.price, so
          // reading it there threw every reply away. Decode
          // it from the signed binary update, and require the
          // decoded publish_time to match the parsed one.
          // Fall back to parsed.metadata when the binary does
          // not decode.
          let prevPublishTime: number | null = decodeAccumulatorPrevPublishTime(vaa, feedIdHex, publishTime);
          if (typeof prevPublishTime !== 'number') {
            const metaPrev = parsed?.metadata?.prev_publish_time ?? null;
            if (typeof metaPrev === 'number') prevPublishTime = metaPrev;
          }
          if (typeof prevPublishTime !== 'number') {
            return { status: 'error', detail: 'hermes reply had no usable update for this feed' };
          }
          if (publishTime < closeTs) {
            return { status: 'error', detail: 'hermes returned an update published before close' };
          }
          if (prevPublishTime >= closeTs) {
            return { status: 'not-first', publishTime, prevPublishTime };
          }
          return { status: 'ok', vaa, publishTime, prevPublishTime };
        } catch (e: any) {
          log({ action: 'hermes fetch failed', host, feedIdHex, closeTs, error: String(e && e.message ? e.message : e) });
          continue;
        }
      }
      if (attempt < attempts - 1) await sleep(intervalMs);
    }
    return { status: 'not-ready', detail: 'no update at or after close appeared in the wait' };
  }

  // Which Agora markets a versioned transaction resolves.
  // The Resolve instruction is program id Agora, data first
  // byte 2, keys [resolver, market, price account], so the
  // market is the second account key of that instruction.
  function resolveMarketsInTx(tx: any): string[] {
    try {
      const msg = tx.message;
      const keys: any[] = msg.staticAccountKeys || [];
      const out: string[] = [];
      for (const ix of msg.compiledInstructions || []) {
        const programId = keys[ix.programIdIndex];
        if (!programId || programId.toBase58() !== PROGRAM_ID.toBase58()) continue;
        const data: Uint8Array = ix.data;
        if (!data || data.length < 1 || data[0] !== 2) continue;
        const marketIdx = ix.accountKeyIndexes ? ix.accountKeyIndexes[1] : undefined;
        if (typeof marketIdx === 'number' && keys[marketIdx]) out.push(keys[marketIdx].toBase58());
      }
      return out;
    } catch {
      return [];
    }
  }

  // Post one close update and resolve its markets, pull
  // route, 6 Dec 2026. Builds the post plus Resolve plus
  // close instructions with the Pyth receiver SDK, then sends
  // the versioned transactions in order, confirming each
  // before sending the next, because a Resolve reads the
  // ephemeral price account the post creates, so it only
  // works after the post has landed. Returns the confirmed
  // resolve signatures by market, the post signatures, and
  // the update times, so the caller can log the proof that
  // the settling price is the first one at or after close.
  // A transaction that does not confirm in budget stops the
  // chain, later ones depend on it, and the rest stay
  // pending for the next pass. No fallback to the push
  // account: the caller only reaches here with a crossing
  // update in hand.
  async function postAndResolvePull(
    connection: Connection,
    keeper: Keypair,
    feedIdHex: string,
    vaa: string,
    markets: Array<{ market: PublicKey; label: string; id: number }>,
  ): Promise<{
    resolved: Array<{ market: string; label: string; id: number; signature: string }>;
    pending: Array<{ market: string; label: string; id: number; signature: string }>;
    postSignatures: string[];
    errors: string[];
  }> {
    const resolved: Array<{ market: string; label: string; id: number; signature: string }> = [];
    const pending: Array<{ market: string; label: string; id: number; signature: string }> = [];
    const postSignatures: string[] = [];
    const errors: string[] = [];
    const wallet: any = {
      publicKey: keeper.publicKey,
      signTransaction: async (tx: any) => {
        tx.partialSign(keeper);
        return tx;
      },
      signAllTransactions: async (txs: any[]) => {
        for (const t of txs) t.partialSign(keeper);
        return txs;
      },
    };
    let txs: Array<{ tx: any; signers: any[] }>;
    try {
      const receiver = new PythSolanaReceiver({ connection, wallet });
      const builder = receiver.newTransactionBuilder({ closeUpdateAccounts: true });
      await builder.addPostPriceUpdates([vaa]);
      await builder.addPriceConsumerInstructions(async (getPriceUpdateAccount: any) => {
        // The receiver SDK keys its map with "0x" + hex, so
        // the lookup needs the prefix too, or it throws "No
        // price update account found" even though the update
        // was just posted.
        const priceUpdateAccount = getPriceUpdateAccount("0x" + feedIdHex);
        return markets.map((m) => ({
          instruction: resolveIx(keeper.publicKey, m.market, priceUpdateAccount),
          signers: [],
        }));
      });
      txs = await builder.buildVersionedTransactions({});
    } catch (e: any) {
      const msg = String(e && e.message ? e.message : e);
      errors.push(`Pull build failed for ${feedIdHex}: ${msg}`);
      log({ action: 'pull build failed', feedIdHex, error: msg });
      return { resolved, pending, postSignatures, errors };
    }
    const byMarket = new Map(markets.map((m) => [m.market.toBase58(), m]));
    for (let i = 0; i < txs.length; i++) {
      if (timeLeft() < 5000) {
        errors.push(`Pull stopped, pass budget low, ${txs.length - i} transaction(s) unsent`);
        log({ action: 'pull stopped, pass budget low', feedIdHex, remainingTxs: txs.length - i });
        break;
      }
      const { tx, signers } = txs[i];
      const resolvesInTx = resolveMarketsInTx(tx);
      try {
        tx.sign([...signers, keeper]);
        const sig = await connection.sendTransaction(tx);
        if (resolvesInTx.length === 0) postSignatures.push(sig);
        const deadline = Math.min(Date.now() + 8000, startedAt + PASS_BUDGET_MS - 2000);
        let confirmed = false;
        let failed = false;
        while (Date.now() < deadline) {
          const st = await connection.getSignatureStatus(sig, { searchTransactionHistory: true });
          const v = st?.value;
          if (v?.confirmationStatus === 'confirmed' || v?.confirmationStatus === 'finalized') {
            if (v.err) failed = true;
            else confirmed = true;
            break;
          }
          if (v?.err) {
            failed = true;
            break;
          }
          await sleep(1000);
        }
        if (failed) {
          errors.push(`Pull transaction failed on chain: ${sig}`);
          log({ action: 'pull transaction failed on chain', feedIdHex, signature: sig, resolvesInTx });
          break;
        }
        if (!confirmed) {
          for (const addr of resolvesInTx) {
            const m = byMarket.get(addr);
            if (m) pending.push({ market: addr, label: m.label, id: m.id, signature: sig });
          }
          log({ action: 'pull transaction sent but not confirmed in time', feedIdHex, signature: sig, resolvesInTx });
          break;
        }
        for (const addr of resolvesInTx) {
          const m = byMarket.get(addr);
          if (m) resolved.push({ market: addr, label: m.label, id: m.id, signature: sig });
        }
        log({ action: 'pull transaction confirmed', feedIdHex, signature: sig, resolvesInTx });
      } catch (e: any) {
        const msg = String(e && e.message ? e.message : e);
        errors.push(`Pull send failed for ${feedIdHex}: ${msg}`);
        log({ action: 'pull send failed', feedIdHex, error: msg });
        break;
      }
    }
    return { resolved, pending, postSignatures, errors };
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
    // After the keeper settles a market, refresh every open
    // multi slip with a leg on that market, so a slip settles
    // in Supabase within one keeper pass, even if the owner
    // never opens /profile. Same signed message as the bets
    // refresh, same 10 minute expiry, checked server side in
    // /api/multi, which only accepts the keeper wallet for
    // this action. Best effort, same as refreshSupabaseBets:
    // a failed refresh is logged, it never fails the pass.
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
      // Settle-only pass, 5 Dec 2026. No creation, no realised
      // vol, no live price fetch: the Pyth wait reads the feed
      // accounts directly. Only markets that closed in the last
      // SETTLE_FRESH_SECS seconds are handled. All closes land
      // on :00 or :30, so at most two close times are fresh in a
      // run: the just-closed one, and, at :30, the :00 close
      // from 30 seconds ago, which gets a second chance if its
      // first price published late and is still current.
      // cron-job.org may start a job a few seconds early. If the
      // next close is less than 10 seconds away, wait until 2
      // seconds after it, so the pass settles the market that
      // just closed instead of no-op-ing on the previous one.
      // The Pyth wait below still respects the 25 second pass
      // budget, so an early start only shortens the wait.
      let settleNow = now;
      {
        let nextClose = Infinity;
        for (const series of SERIES) {
          const boundary = (Math.floor(settleNow / series.seconds) + 1) * series.seconds;
          if (boundary < nextClose) nextClose = boundary;
        }
        const untilClose = nextClose - settleNow;
        if (untilClose > 0 && untilClose <= 10) {
          log({ mode: 'settle', action: 'job started just before a close, waiting for it', nextCloseTs: nextClose, waitSecs: untilClose + 2 });
          await sleep((untilClose + 2) * 1000);
          settleNow = Math.floor(Date.now() / 1000);
        }
      }
      const fresh: Array<{ series: any; prevId: number; prevClose: number; prevMarket: PublicKey }> = [];
      for (const series of SERIES) {
        const epoch = Math.floor(settleNow / series.seconds);
        const prevEpoch = epoch - 1;
        const prevId = series.baseId + prevEpoch;
        const prevClose = (prevEpoch + 1) * series.seconds;
        const age = settleNow - prevClose;
        if (age < 0 || age > SETTLE_FRESH_SECS) {
          log({ mode: 'settle', series: series.label, asset: series.asset, id: prevId, action: 'settle skipped, market did not close in the last 45 seconds', closeTs: prevClose, ageSecs: age });
          continue;
        }
        const [prevMarket] = marketPda(keeper.publicKey, prevId);
        fresh.push({ series, prevId, prevClose, prevMarket });
      }
      if (fresh.length === 0) {
        log({ mode: 'settle', action: 'no market closed in the last 45 seconds, nothing to settle' });
        json(res, 200, { ok: true, mode: 'settle', keeper: 'set', created, resolved, skipped, pending, errors, logs, elapsedMs: Date.now() - startedAt });
        return;
      }
      // Settle phase, pull route, 6 Dec 2026. Each feed runs
      // its own task: fetch the first update at or after close
      // from Hermes, post it, and resolve that feed's markets,
      // all feed tasks in parallel. A slow feed can no longer
      // delay another feed's Resolve, and there is no push
      // fallback: if the Hermes fetch fails, or the update
      // does not cross close, the market is left open for the
      // next pass. The post and Resolve transactions are sent
      // in order and confirmed one by one inside
      // postAndResolvePull, because a Resolve reads the
      // ephemeral price account the post creates.
      const waitKeys = [...new Map(fresh.map((f) => [`${f.series.feedIdHex}:${f.prevClose}`, { feedIdHex: f.series.feedIdHex, closeTs: f.prevClose }])).values()];
      await Promise.all(waitKeys.map(async (w) => {
        const key = `${w.feedIdHex}:${w.closeTs}`;
        const group = fresh.filter((f) => `${f.series.feedIdHex}:${f.prevClose}` === key);
        const upd = await fetchClosePriceUpdate(w.feedIdHex, w.closeTs, SETTLE_WAIT_POLLS, SETTLE_WAIT_MS);
        if (upd.status === 'key-error') {
          for (const f of group) {
            log({ mode: 'settle', series: f.series.label, asset: f.series.asset, id: f.prevId, action: 'resolve skipped, Pyth key error', detail: upd.detail });
            skipped.push({ series: f.series.label, asset: f.series.asset, id: f.prevId, action: 'resolve skipped, Pyth key error' });
          }
          errors.push(`Hermes key error for ${w.feedIdHex}: ${upd.detail}`);
          return;
        }
        if (upd.status === 'not-first') {
          for (const f of group) {
            log({ mode: 'settle', series: f.series.label, asset: f.series.asset, id: f.prevId, action: 'resolve skipped, Hermes update does not cross close', closeTs: w.closeTs, publishTime: upd.publishTime, prevPublishTime: upd.prevPublishTime });
            skipped.push({ series: f.series.label, asset: f.series.asset, id: f.prevId, action: 'resolve skipped, Hermes update does not cross close' });
          }
          return;
        }
        if (upd.status !== 'ok') {
          for (const f of group) {
            log({ mode: 'settle', series: f.series.label, asset: f.series.asset, id: f.prevId, action: 'resolve skipped, closing update not ready yet, next pass retries', detail: upd.detail });
            skipped.push({ series: f.series.label, asset: f.series.asset, id: f.prevId, action: 'resolve skipped, closing update not ready yet' });
          }
          return;
        }
        log({ mode: 'settle', action: 'close update fetched', feedIdHex: w.feedIdHex, closeTs: w.closeTs, publishTime: upd.publishTime, prevPublishTime: upd.prevPublishTime });
        const openMarkets: Array<{ market: PublicKey; label: string; id: number; series: any }> = [];
        for (const f of group) {
          const prevInfo = await connection.getAccountInfo(f.prevMarket);
          if (!prevInfo) {
            log({ mode: 'settle', series: f.series.label, asset: f.series.asset, id: f.prevId, action: 'previous market does not exist, nothing to settle' });
            continue;
          }
          const prev = decodeMarket(prevInfo.data);
          if (prev.status !== 0) {
            log({ mode: 'settle', series: f.series.label, asset: f.series.asset, id: f.prevId, action: 'previous market already settled', status: prev.status });
            continue;
          }
          openMarkets.push({ market: f.prevMarket, label: f.series.label, id: f.prevId, series: f.series });
        }
        if (openMarkets.length === 0) return;
        const pull = await postAndResolvePull(connection, keeper, w.feedIdHex, upd.vaa, openMarkets);
        for (const e of pull.errors) errors.push(e);
        if (pull.postSignatures.length > 0) {
          log({ mode: 'settle', action: 'close update posted', feedIdHex: w.feedIdHex, closeTs: w.closeTs, signatures: pull.postSignatures });
        }
        for (const r of pull.resolved) {
          const f = openMarkets.find((x) => x.market.toBase58() === r.market);
          log({ mode: 'settle', series: r.label, asset: f ? f.series.asset : '', id: r.id, action: 'resolved', signature: r.signature, closeTs: w.closeTs, publishTime: upd.publishTime, prevPublishTime: upd.prevPublishTime });
          resolved.push({ series: r.label, asset: f ? f.series.asset : '', id: r.id, signature: r.signature, market: r.market, publishTime: upd.publishTime, prevPublishTime: upd.prevPublishTime });
        }
        for (const p of pull.pending) {
          const f = openMarkets.find((x) => x.market.toBase58() === p.market);
          log({ mode: 'settle', series: p.label, asset: f ? f.series.asset : '', id: p.id, action: 'resolve sent but not confirmed in time', signature: p.signature });
          pending.push({ label: 'Resolve', series: p.label, asset: f ? f.series.asset : '', id: p.id, signature: p.signature });
          resolved.push({ series: p.label, asset: f ? f.series.asset : '', id: p.id, signature: p.signature, market: p.market, pending: true });
        }
      }));
      // Supabase refreshes for the resolved markets, in
      // parallel, best effort, only if the budget allows. A
      // failed refresh never fails the pass.
      if (resolved.length > 0 && timeLeft() >= 4000) {
        await Promise.allSettled(resolved.map(async (r: any) => {
          if (!r.market) return;
          await refreshSupabaseBets(keeper, new PublicKey(r.market));
          await refreshSupabaseMultis(keeper, new PublicKey(r.market));
        }));
      }
      json(res, 200, { ok: errors.length === 0, mode: 'settle', keeper: 'set', created, resolved, skipped, pending, errors, logs, elapsedMs: Date.now() - startedAt });
      return;
    }

    // Live price per asset, fetched once per pass. SOL failing
    // aborts the pass, as before. ETH or BTC failing only skips
    // that asset's series, so a stale feed never stops the
    // other assets' markets.
    const feedInfo = await connection.getAccountInfo(PYTH_FEED_ACCOUNT);
    const live = feedInfo ? parsePythPrice(feedInfo.data, PYTH_FEED_ID_HEX) : null;
    if (!live) throw new Error('live SOL price unavailable, aborting this pass');
    const ethFeedInfo = await connection.getAccountInfo(PYTH_ETH_FEED_ACCOUNT);
    const ethLive = ethFeedInfo ? parsePythPrice(ethFeedInfo.data, PYTH_ETH_FEED_ID_HEX) : null;
    if (!ethLive) log({ action: 'live ETH price unavailable, ETH series skipped this pass' });
    const btcFeedInfo = await connection.getAccountInfo(PYTH_BTC_FEED_ACCOUNT);
    const btcLive = btcFeedInfo ? parsePythPrice(btcFeedInfo.data, PYTH_BTC_FEED_ID_HEX) : null;
    if (!btcLive) log({ action: 'live BTC price unavailable, BTC series skipped this pass' });
    const prices: Record<string, any> = { SOL: live, ETH: ethLive, BTC: btcLive };
    log({ livePriceUsd: live.priceUsd, thresholdUsd: thresholdForAsset('SOL', live.priceUsd), publishTime: live.publishTime });
    if (ethLive) log({ asset: 'ETH', livePriceUsd: ethLive.priceUsd, thresholdUsd: thresholdForAsset('ETH', ethLive.priceUsd), publishTime: ethLive.publishTime });
    if (btcLive) log({ asset: 'BTC', livePriceUsd: btcLive.priceUsd, thresholdUsd: thresholdForAsset('BTC', btcLive.priceUsd), publishTime: btcLive.publishTime });

    // Realised vol, Realised vol fix 1: once per asset per pass, cached
    // for all four durations. A failed fetch falls back to the
    // hardcoded sigma for that asset, never stops the pass.
    const vols = await fetchRealisedVols();
    log({ action: 'realised vol', vols });

    const activeSeries = SERIES;
    const settleCandidates: Array<{ series: any; prevId: number; prevClose: number; prevMarket: PublicKey }> = [];
    for (const series of activeSeries) {
      if (timeLeft() < 4000) {
        skipped.push({ series: series.label, action: 'pass budget low, remaining series skipped' });
        break;
      }
      const assetLive = prices[series.asset];
      if (!assetLive) {
        skipped.push({ series: series.label, asset: series.asset, id: series.baseId + Math.floor(now / series.seconds), action: 'skip, live price unavailable for this asset' });
        continue;
      }
      const thresholdUsd = thresholdForAsset(series.asset, assetLive.priceUsd);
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
        skipped.push({ series: series.label, id, action: 'skip, less than 10 minutes left' });
      } else {
        const tx = new Transaction().add(
          createMarketIx(keeper.publicKey, id, question, BigInt(Math.round(thresholdUsd * 1000000)), closeTs, series.mode, vols[series.asset]?.bps ?? 0),
        );
        try {
          const sig = await sendAndConfirmHttps(connection, tx, [keeper], 'CreateMarket');
          log({ series: series.label, id, action: 'created', question, closeTs, signature: sig });
          created.push({ series: series.label, asset: series.asset, id, mode: series.mode, signature: sig });
        } catch (e: any) {
          if (String(e.message).includes('not confirmed in time')) {
            created.push({ series: series.label, asset: series.asset, id, mode: series.mode, pending: true });
          } else {
            errors.push(`CreateMarket ${series.label} ${id}: ${e.message}`);
            log({ series: series.label, id, action: 'create failed', error: String(e.message) });
          }
        }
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
      settleCandidates.push({ series, prevId, prevClose, prevMarket });
    }

    // Settle phase, pull route, 6 Dec 2026. Each feed runs
    // its own task: fetch the first update at or after close
    // from Hermes, post it, and resolve that feed's markets,
    // all feed tasks in parallel. A slow feed can no longer
    // delay another feed's Resolve, and there is no push
    // fallback: if the Hermes fetch fails, or the update does
    // not cross close, the market is left open for the next
    // pass. The post and Resolve transactions are sent in
    // order and confirmed one by one inside
    // postAndResolvePull, because a Resolve reads the
    // ephemeral price account the post creates.
    const waitKeys = [...new Map(settleCandidates.map((c) => [`${c.series.feedIdHex}:${c.prevClose}`, { feedIdHex: c.series.feedIdHex, closeTs: c.prevClose }])).values()];
    await Promise.all(waitKeys.map(async (w) => {
      const key = `${w.feedIdHex}:${w.closeTs}`;
      const group = settleCandidates.filter((c) => `${c.series.feedIdHex}:${c.prevClose}` === key);
      const upd = await fetchClosePriceUpdate(w.feedIdHex, w.closeTs, 3, 2000);
      if (upd.status === 'key-error') {
        for (const c of group) {
          log({ series: c.series.label, id: c.prevId, action: 'resolve skipped, Pyth key error', detail: upd.detail });
          skipped.push({ series: c.series.label, id: c.prevId, action: 'resolve skipped, Pyth key error' });
        }
        errors.push(`Hermes key error for ${w.feedIdHex}: ${upd.detail}`);
        return;
      }
      if (upd.status === 'not-first') {
        for (const c of group) {
          log({ series: c.series.label, id: c.prevId, action: 'resolve skipped, Hermes update does not cross close', closeTs: w.closeTs, publishTime: upd.publishTime, prevPublishTime: upd.prevPublishTime });
          skipped.push({ series: c.series.label, id: c.prevId, action: 'resolve skipped, Hermes update does not cross close' });
        }
        return;
      }
      if (upd.status !== 'ok') {
        for (const c of group) {
          log({ series: c.series.label, id: c.prevId, action: 'resolve skipped, closing update not ready yet, next pass retries', detail: upd.detail });
          skipped.push({ series: c.series.label, id: c.prevId, action: 'resolve skipped, closing update not ready yet' });
        }
        return;
      }
      log({ action: 'close update fetched', feedIdHex: w.feedIdHex, closeTs: w.closeTs, publishTime: upd.publishTime, prevPublishTime: upd.prevPublishTime });
      const openMarkets = group.map((c) => ({ market: c.prevMarket, label: c.series.label, id: c.prevId, series: c.series }));
      const pull = await postAndResolvePull(connection, keeper, w.feedIdHex, upd.vaa, openMarkets);
      for (const e of pull.errors) errors.push(e);
      if (pull.postSignatures.length > 0) {
        log({ action: 'close update posted', feedIdHex: w.feedIdHex, closeTs: w.closeTs, signatures: pull.postSignatures });
      }
      for (const r of pull.resolved) {
        const c = openMarkets.find((x) => x.market.toBase58() === r.market);
        log({ series: r.label, asset: c ? c.series.asset : '', id: r.id, action: 'resolved', signature: r.signature, closeTs: w.closeTs, publishTime: upd.publishTime, prevPublishTime: upd.prevPublishTime });
        resolved.push({ series: r.label, asset: c ? c.series.asset : '', id: r.id, signature: r.signature, market: r.market, publishTime: upd.publishTime, prevPublishTime: upd.prevPublishTime });
      }
      for (const p of pull.pending) {
        const c = openMarkets.find((x) => x.market.toBase58() === p.market);
        log({ series: p.label, asset: c ? c.series.asset : '', id: p.id, action: 'resolve sent but not confirmed in time', signature: p.signature });
        pending.push({ label: 'Resolve', series: p.label, asset: c ? c.series.asset : '', id: p.id, signature: p.signature });
        resolved.push({ series: p.label, asset: c ? c.series.asset : '', id: p.id, signature: p.signature, market: p.market, pending: true });
      }
    }));
    // Supabase refreshes for the resolved markets, in parallel,
    // best effort, only if the budget allows. A failed refresh
    // never fails the pass.
    if (resolved.length > 0 && timeLeft() >= 4000) {
      await Promise.allSettled(resolved.map(async (r: any) => {
        if (!r.market) return;
        await refreshSupabaseBets(keeper, new PublicKey(r.market));
        await refreshSupabaseMultis(keeper, new PublicKey(r.market));
      }));
    }

    json(res, 200, {
      ok: errors.length === 0,
      keeper: 'set',
      created,
      resolved,
      skipped,
      pending,
      errors,
      logs,
      elapsedMs: Date.now() - startedAt,
    });
  } catch (e: any) {
    json(res, 500, { ok: false, error: String(e && e.message ? e.message : e), logs, elapsedMs: Date.now() - startedAt });
  }
}
