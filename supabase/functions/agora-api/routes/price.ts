// POST /api/price { asset } — post a fresh live price for one
// asset, so a bet placed right after it never fails with
// PostedPriceTooOld 0x8.
//
// BET PATH FIX, settlement item 2, 8 Dec 2026: a bet reads the
// keeper posted price account, and the program fails it when
// clock minus price_ts is over 600 seconds. After a settle the
// account holds the close price, so a bet placed later fails
// even though the keeper posts live prices every 5 minutes.
// PostPrice needs the keeper signature, so a bettor cannot post
// a price in the same transaction as the bet, that would need a
// program change. This endpoint is the transaction right before
// the bet: the frontend calls it before building the bet
// transaction, the keeper posts a fresh CoinGecko price, and the
// bet that follows reads a price seconds old.
//
// The price is never taken from the caller: it is fetched here
// from /api/top20, the same source the keeper uses, so a caller
// cannot post a price that skews the odds. The endpoint only
// posts when the price on chain is stale, older than 120
// seconds, otherwise it returns the fresh price it found, so a
// flood of calls costs nothing. One asset per call, only an
// asset with a posted price account on chain. No auth, because
// the browser has no secret to send, and the cost of one
// PostPrice is a few microlamports of devnet SOL, bounded by
// the stale check above. The keeper key never leaves this
// function, never logged, never returned.
import { Connection, Keypair, PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, Transaction, TransactionInstruction } from '@solana/web3.js';

const PROGRAM_ID = new PublicKey('8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2');
const HELIUS_API_KEY = process.env.HELIUS_API_KEY || '';
const RPC_URL = HELIUS_API_KEY
  ? `https://devnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : 'https://api.devnet.solana.com';
const FRESH_SECS = 120;
const SITE_URL = process.env.AGORA_API_BASE || 'https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api';

function json(res: any, status: number, body: unknown): void {
  res.setHeader('content-type', 'application/json');
  res.status(status).json(body);
}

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

function sourceIdBytes(asset: string): Uint8Array {
  const out = new Uint8Array(32);
  out.set(new TextEncoder().encode(asset).slice(0, 32));
  return out;
}

function postedPricePda(asset: string): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('price'), sourceIdBytes(asset)],
    PROGRAM_ID,
  )[0];
}

function configPda(): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from('config')], PROGRAM_ID)[0];
}

function borshI64(v: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, BigInt(v), true);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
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
  return Buffer.from(concat(disc, ...parts));
}

function postPriceIx(keeper: PublicKey, asset: string, priceMicroUsd: number, priceTs: number): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: keeper, isSigner: true, isWritable: true },
      { pubkey: configPda(), isSigner: false, isWritable: false },
      { pubkey: postedPricePda(asset), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: instructionData(13, borshI64(priceMicroUsd), borshI64(priceTs), sourceIdBytes(asset)),
  });
}

// Posted price account layout: discriminator 8, source id 32,
// price_micro_usd i64 at 40, price_ts i64 at 48, posted_at i64
// at 56. Returns the price and its age in seconds, or null when
// the account does not exist.
async function readPostedPrice(connection: Connection, asset: string): Promise<{ priceUsd: number; ageSecs: number } | null> {
  const info = await connection.getAccountInfo(postedPricePda(asset));
  if (!info) return null;
  const d = new DataView(info.data.buffer, info.data.byteOffset, info.data.byteLength);
  if (d.byteLength < 64) return null;
  const priceUsd = Number(d.getBigInt64(40, true)) / 1_000_000;
  const priceTs = Number(d.getBigInt64(48, true));
  return { priceUsd, ageSecs: Math.floor(Date.now() / 1000) - priceTs };
}

function lagosDateString(offsetDays: number): string {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

async function fetchTop20Price(asset: string): Promise<number | null> {
  // Today first, then yesterday: an asset that dropped out of
  // today's Top 20 can still have open markets and a cash out
  // to price (AVAX, 12 Dec 2026).
  for (const date of ['', lagosDateString(-1)]) {
  for (const assetClass of ['crypto', 'stocks']) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 8000);
      try {
        const res = await fetch(`${SITE_URL}/api/top20?asset_class=${assetClass}${date ? `&date=${date}` : ''}`, { signal: ctrl.signal });
        if (!res.ok) continue;
        const data: any = await res.json();
        const member = (data?.members || []).find((m: any) => m?.symbol === asset);
        if (!member) continue;
        if (!date) {
          const price = data?.prices?.[member.id]?.priceUsd;
          if (typeof price === 'number' && price > 0) return price;
          return null;
        }
        // Yesterday's stored price is frozen at lock time, so
        // a dropped asset is priced live by its member id.
        const liveUrl = assetClass === 'crypto'
          ? `${SITE_URL}/api/coingecko?endpoint=/simple/price&ids=${encodeURIComponent(member.id)}&vs_currencies=usd`
          : `${SITE_URL}/api/coingecko?endpoint=/rwas/markets&asset_type=stock&per_page=100`;
        const liveRes = await fetch(liveUrl, { signal: ctrl.signal });
        if (!liveRes.ok) return null;
        const live: any = await liveRes.json();
        if (assetClass === 'crypto') {
          const price = live?.[member.id]?.usd;
          return typeof price === 'number' && price > 0 ? price : null;
        }
        const item = (Array.isArray(live) ? live : []).find((r: any) => typeof r?.symbol === 'string' && r.symbol.toUpperCase() === asset);
        const price = item?.tokenized_market_data?.current_price;
        return typeof price === 'number' && price > 0 ? price : null;
      } finally {
        clearTimeout(t);
      }
    } catch {
      continue;
    }
  }
  }
  return null;
}

export default async function handler(req: any, res: any): Promise<void> {
  if (req.method !== 'POST') {
    json(res, 405, { error: 'POST only' });
    return;
  }
  let asset = '';
  try {
    const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    if (b && typeof b.asset === 'string') asset = b.asset.trim().toUpperCase();
  } catch {
    asset = '';
  }
  if (!/^[A-Z0-9]{1,10}$/.test(asset)) {
    json(res, 400, { error: 'asset is required, one symbol, for example SOL' });
    return;
  }
  const walletSecret = process.env.DEPLOY_WALLET_SECRET;
  if (!walletSecret) {
    json(res, 500, { error: 'Keeper wallet not configured' });
    return;
  }
  const connection = new Connection(RPC_URL, 'confirmed');
  const now = Math.floor(Date.now() / 1000);
  let onChain: { priceUsd: number; ageSecs: number } | null = null;
  try {
    onChain = await readPostedPrice(connection, asset);
  } catch {
    onChain = null;
  }
  if (!onChain) {
    json(res, 404, { error: `no posted price account for ${asset}` });
    return;
  }
  // Fresh already: do nothing, the bet that follows reads a
  // price seconds old. This is what bounds the cost.
  if (onChain.ageSecs < FRESH_SECS) {
    json(res, 200, { ok: true, asset, posted: false, priceUsd: onChain.priceUsd, ageSecs: onChain.ageSecs });
    return;
  }
  const livePrice = await fetchTop20Price(asset);
  if (livePrice === null) {
    json(res, 502, { error: `live price unavailable for ${asset}` });
    return;
  }
  let keeper: Keypair;
  try {
    keeper = Keypair.fromSecretKey(base58Decode(walletSecret.trim()));
  } catch {
    json(res, 500, { error: 'Keeper wallet not configured' });
    return;
  }
  // Chain clock, not wall clock: the program rejects a price_ts
  // ahead of the chain clock with 0xe, and the Vercel wall clock
  // runs ahead of devnet often enough that live posts failed
  // twice on 9 Dec 2026. Take the latest block time and step 5
  // seconds back, so price_ts is always behind the chain clock
  // when the transaction executes. Fall back to the wall clock
  // stepped back 10 seconds when the block time is unavailable.
  let priceTs = Math.floor(Date.now() / 1000) - 10;
  try {
    const slot = await connection.getSlot('confirmed');
    const bt = await connection.getBlockTime(slot);
    if (typeof bt === 'number' && bt > 0) priceTs = bt - 5;
  } catch {
    // Fall back to the wall clock value above.
  }
  const tx = new Transaction().add(
    postPriceIx(keeper.publicKey, asset, Math.round(livePrice * 1_000_000), priceTs),
  );
  let sig: string;
  try {
    sig = await connection.sendTransaction(tx, [keeper]);
  } catch (e) {
    json(res, 502, { error: `price post failed: ${String((e as Error)?.message || e)}` });
    return;
  }
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const status = await connection.getSignatureStatus(sig, { searchTransactionHistory: true });
      const v = status?.value;
      if (v && (v.confirmationStatus === 'confirmed' || v.confirmationStatus === 'finalized')) {
        if (v.err) {
          json(res, 502, { error: 'price post failed on chain' });
          return;
        }
        break;
      }
      if (v?.err) {
        json(res, 502, { error: 'price post failed on chain' });
        return;
      }
    } catch {
      // Transient read failure, keep polling until the deadline.
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  const after = await readPostedPrice(connection, asset).catch(() => null);
  if (!after || after.ageSecs > 60) {
    json(res, 502, { error: 'price post did not land fresh' });
    return;
  }
  void now;
  json(res, 200, { ok: true, asset, posted: true, priceUsd: livePrice, ageSecs: after.ageSecs, signature: sig });
}
