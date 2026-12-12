// Tier 2 memecoin series, 11 Dec 2026. User-created pool
// markets on a second program, separate from Tier 1. Creating
// opens a series: one market per duration held in the program
// config, read live from chain, never labelled from constants
// here. Yes is price up, No is price down, and every leg in a
// series shares the starting price, the live price at
// creation. The creator pastes a contract address, Agora
// checks the token, the creator signs and pays the fee held in
// the program config once for the series, and the house seeds
// every leg half Yes half No from the seed vault. Bets are 1
// to 50 USDC, repeat bets and both sides allowed, no multi.
// Legs close at the next UTC calendar boundary for their
// nominal duration, rolling to the following boundary when
// under 300 seconds remains at creation, so the exact close
// time matters more than the duration label. The start
// price carries its exact timestamp (start_price_ts in the
// create args, stored in reserved[0..8]) and settlement
// stamps the close price time in reserved[8..16]. A series
// is public for 24 hours from its earliest leg creation,
// then it leaves the public list even if a leg is open or
// unclaimed. The profile reads every recorded market, so
// claims and creator fees stay reachable after that.
// Shares can be sold back to the pool before close at a live
// value priced on chain from the recorder-attested live price.
// Winners split the pool after a 2 percent fee, 1.5
// percent to Agora and 0.5 percent to the creator. One live
// series per token, max 3 live created series per wallet, both
// checked by the API before creation and the creator block
// enforced on chain at bet time.
//
// Program AupCJcRQi26yVHebP2HnMxWxoyRMrvhuhUedRW4md3nL, devnet.
// Instruction discriminants and account order mirror
// program-tier2/src/instructions.rs: CreateSeriesMarket 10,
// PlaceBet 3, Claim 5, SellShares 13 (built and recorder
// co-signed by the API prepare-sell action, never here, so the
// live price in the instruction is attested server side).
// Account layouts mirror
// program-tier2/src/state.rs, offsets documented there and
// repeated at each decoder below.
import { apiFetch } from './api';
import { plainWalletError } from './walletTx';
import {
  Connection,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  TransactionInstruction,
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddress,
} from '@solana/spl-token';
import { KEEPER_PUBKEY, USDC_MINT_DEVNET, fetchAccountsBatched } from './solana';
import { formatPriceUsd } from './priceFormat';

export const TIER2_PROGRAM_ID = new PublicKey(
  'AupCJcRQi26yVHebP2HnMxWxoyRMrvhuhUedRW4md3nL',
);
export const TIER2_SIDE_YES = 1;
export const TIER2_SIDE_NO = 2;
export const TIER2_MIN_BET_USDC = 1;
export const TIER2_MAX_BET_USDC = 50;
// Fee and seed are read from the config account on chain by
// fetchTier2Config below, never labelled from constants here,
// so the page cannot show stale numbers when config changes.
export const TIER2_FEE_BPS = 200;
export const TIER2_CREATOR_FEE_BPS = 50;
export const TIER2_MAX_LIVE_CREATED = 3;

// Duration label derived from seconds, so a label always
// matches the duration the config or the listing actually
// holds. Whole minutes under an hour, whole or trimmed hours
// under a day, then days.
export function formatTier2DurationLabel(secs: number | null | undefined): string {
  if (secs === null || secs === undefined || !(secs > 0)) return '';
  if (secs < 3600) return `${Math.round(secs / 60)}m`;
  if (secs < 86_400) {
    const hours = secs / 3600;
    return `${Number.isInteger(hours) ? hours : Number(hours.toFixed(1))}h`;
  }
  const days = secs / 86_400;
  return `${Number.isInteger(days) ? days : Number(days.toFixed(1))}d`;
}

// Next UTC calendar boundary for a nominal duration: the
// close is a whole multiple of the duration in unix time.
// When under 300 seconds remains, the close rolls to the
// following boundary, so a leg never opens with under five
// minutes to bet. This mirrors the program close rule and
// is the create fallback when a chain read has not landed.
export function tier2AlignedCloseTs(durationSecs: number, fromTs: number): number {
  const next = (Math.floor(fromTs / durationSecs) + 1) * durationSecs;
  return next - fromTs < 300 ? next + durationSecs : next;
}

// True only when a leg close really sits on the UTC calendar
// boundary for its nominal duration. Legs created before the
// aligned-close change ran the label length from creation, so
// a legacy WIF 30m leg closed at 00:07 and a 1h leg at 00:37
// Lagos time. The rows still claimed "at the UTC calendar
// boundary" for those closes, which was false, 12 Dec 2026.
// Wording must check the actual close, never assume it.
export function tier2CloseIsAligned(
  closeTs: number,
  durationSecs: number | null | undefined,
): boolean {
  if (!(closeTs > 0)) return false;
  if (durationSecs && durationSecs > 0) return closeTs % durationSecs === 0;
  return [1800, 3600, 14400, 86400].some((d) => closeTs % d === 0);
}

// The boundary phrase for a close line, empty for a legacy
// creation-anchored close so the row just states the time.
export function tier2CloseBoundaryPhrase(
  closeTs: number,
  durationSecs: number | null | undefined,
): string {
  return tier2CloseIsAligned(closeTs, durationSecs)
    ? ' at the UTC calendar boundary'
    : '';
}

// Nominal leg duration from chain created and close times,
// for a legacy row with no stored duration. Aligned closes
// run shorter or a little longer than the label, legacy
// closes ran the label length from creation, so the known
// length nearest the actual run names the leg.
export function tier2NominalDurationSecs(
  createdTs: number,
  closeTs: number,
): number | null {
  if (!(closeTs > createdTs)) return null;
  const raw = closeTs - createdTs;
  const known = [1800, 3600, 14400, 86400];
  const nearest = known.reduce((a, b) => (Math.abs(b - raw) < Math.abs(a - raw) ? b : a));
  return Math.abs(nearest - raw) <= 900 ? nearest : raw;
}

export function tier2ConfigPda(): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([Buffer.from('t2config')], TIER2_PROGRAM_ID);
}

export function tier2SeedVaultPda(): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([Buffer.from('t2seedvault')], TIER2_PROGRAM_ID);
}

export function tier2MarketPda(marketId: bigint): [PublicKey, number] {
  const idBytes = new Uint8Array(8);
  new DataView(idBytes.buffer).setBigUint64(0, marketId, true);
  return PublicKey.findProgramAddressSync(
    [Buffer.from('t2market'), idBytes],
    TIER2_PROGRAM_ID,
  );
}

export function tier2VaultPda(market: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('t2vault'), market.toBuffer()],
    TIER2_PROGRAM_ID,
  );
}

export function tier2PositionPda(
  market: PublicKey,
  bettor: PublicKey,
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('t2position'), market.toBuffer(), bettor.toBuffer()],
    TIER2_PROGRAM_ID,
  );
}

function borshU64(v: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, v, true);
  return out;
}

function borshI64(v: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, v, true);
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
  // Borsh enum discriminant is 1 byte, same as Tier 1.
  return Buffer.from(concat(new Uint8Array([discriminant]), ...parts));
}

// CreateSeriesMarket, discriminant 10, and the legacy
// CreateMarket, discriminant 2. Accounts in program order:
// creator (signer, payer), house wallet (fee destination),
// config PDA, market PDA, market vault PDA, house position PDA,
// seed vault PDA, USDC mint, token program, system program,
// rent, recorder (signer). Args append start_price_ts i64
// after duration_index: the exact timestamp of the start
// price, stored in reserved[0..8] on the market. The fee
// and seed amounts are not arguments: the program reads
// both from the config account, so the caller cannot change
// either one. The recorder held
// in config must co-sign, the API signs only after the token
// checks pass, so direct creation cannot exist. The site
// gets a prepared, recorder-signed transaction from the API
// instead of building this instruction itself.
export function tier2CreateSeriesMarketIx(
  creator: PublicKey,
  marketId: bigint,
  tokenMint: PublicKey,
  coingeckoId: string,
  startPriceMicroUsd: bigint,
  durationIndex: number,
  startPriceTs: number,
): TransactionInstruction {
  const [config] = tier2ConfigPda();
  const [market] = tier2MarketPda(marketId);
  const [vault] = tier2VaultPda(market);
  const [housePosition] = tier2PositionPda(market, KEEPER_PUBKEY);
  const [seedVault] = tier2SeedVaultPda();
  const coingeckoIdBytes = new Uint8Array(32);
  coingeckoIdBytes.set(new TextEncoder().encode(coingeckoId).slice(0, 32));
  return new TransactionInstruction({
    programId: TIER2_PROGRAM_ID,
    keys: [
      { pubkey: creator, isSigner: true, isWritable: true },
      { pubkey: KEEPER_PUBKEY, isSigner: false, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: housePosition, isSigner: false, isWritable: true },
      { pubkey: seedVault, isSigner: false, isWritable: true },
      { pubkey: USDC_MINT_DEVNET, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: KEEPER_PUBKEY, isSigner: true, isWritable: false },
    ],
    data: instructionData(
      10,
      borshU64(marketId),
      tokenMint.toBuffer(),
      coingeckoIdBytes,
      borshU64(startPriceMicroUsd),
      new Uint8Array([durationIndex]),
      borshI64(BigInt(startPriceTs)),
    ),
  });
}

// PlaceBet, discriminant 3. Accounts: bettor (signer, payer for
// a new position), market PDA, position PDA, bettor token
// account, market vault PDA, token program, system program,
// rent. Side 1 Yes, 2 No. Amount in USDC base units.
export async function tier2PlaceBetIx(
  bettor: PublicKey,
  market: PublicKey,
  side: number,
  amountBaseUnits: bigint,
): Promise<TransactionInstruction> {
  const [position] = tier2PositionPda(market, bettor);
  const [vault] = tier2VaultPda(market);
  const bettorAta = await getAssociatedTokenAddress(USDC_MINT_DEVNET, bettor);
  return new TransactionInstruction({
    programId: TIER2_PROGRAM_ID,
    keys: [
      { pubkey: bettor, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: position, isSigner: false, isWritable: true },
      { pubkey: bettorAta, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: instructionData(3, new Uint8Array([side]), borshU64(amountBaseUnits)),
  });
}

// Claim, discriminant 5, no args. Accounts: bettor (signer),
// market PDA, position PDA, market vault PDA, destination token
// account, token program. Pays a winner share on a resolved
// market, or the full stake back on a void market.
export async function tier2ClaimIx(
  bettor: PublicKey,
  market: PublicKey,
): Promise<TransactionInstruction> {
  const [position] = tier2PositionPda(market, bettor);
  const [vault] = tier2VaultPda(market);
  const bettorAta = await getAssociatedTokenAddress(USDC_MINT_DEVNET, bettor);
  return new TransactionInstruction({
    programId: TIER2_PROGRAM_ID,
    keys: [
      { pubkey: bettor, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: position, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: bettorAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: instructionData(5),
  });
}

// The creator fee at resolve is paid to the creator USDC token
// account, and a claim pays to the bettor token account. If that
// account does not exist yet, create it in the same transaction
// so resolve and claim never fail on a missing account. Returns
// null when the account already exists.
export async function tier2EnsureUsdcAtaIx(
  conn: Connection,
  payer: PublicKey,
  owner: PublicKey,
): Promise<TransactionInstruction | null> {
  const ata = await getAssociatedTokenAddress(USDC_MINT_DEVNET, owner);
  const info = await conn.getAccountInfo(ata).catch(() => null);
  if (info) return null;
  return createAssociatedTokenAccountInstruction(payer, ata, owner, USDC_MINT_DEVNET);
}

export interface Tier2MarketState {
  address: PublicKey;
  creator: PublicKey;
  tokenMint: PublicKey;
  coingeckoId: string;
  startPriceMicroUsd: bigint;
  closePriceMicroUsd: bigint;
  createdTs: number;
  closeTs: number;
  seedBase: bigint;
  yesTotal: bigint;
  noTotal: bigint;
  distributableBase: bigint;
  resolvedTs: number;
  marketId: bigint;
  status: number;
  winningSide: number;
  startPriceTs: number | null;
  closePriceTs: number | null;
  sellResidualBase: bigint;
  voidPoolRecorded: boolean;
}

// Market account, 220 bytes. Offsets from state.rs: creator 8,
// token mint 40, coingecko id 72 (32 bytes), start price 104,
// close price 112, created 120, close 128, seed 136, yes total
// 144, no total 152, distributable 160, resolved 168, market id
// 176, status 184, winning side 185, reserved 188. Inside
// reserved, [0..8] at 188 is start_price_ts i64 and [8..16]
// at 196 is close_price_ts i64, zero on legacy markets and
// read here as null. Sell residual i64 at 204 is vault minus
// remaining stake totals after sells, void pool flag at 212.
// Status 0 open, 1 resolved, 2 void.
// Winning side 0 none, 1 Yes, 2 No.
export function decodeTier2Market(address: PublicKey, data: Uint8Array): Tier2MarketState {
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    address,
    creator: new PublicKey(data.slice(8, 40)),
    tokenMint: new PublicKey(data.slice(40, 72)),
    coingeckoId: new TextDecoder().decode(data.slice(72, 104)).replace(/\0+$/, ''),
    startPriceMicroUsd: d.getBigUint64(104, true),
    closePriceMicroUsd: d.getBigUint64(112, true),
    createdTs: Number(d.getBigInt64(120, true)),
    closeTs: Number(d.getBigInt64(128, true)),
    seedBase: d.getBigUint64(136, true),
    yesTotal: d.getBigUint64(144, true),
    noTotal: d.getBigUint64(152, true),
    distributableBase: d.getBigUint64(160, true),
    resolvedTs: Number(d.getBigInt64(168, true)),
    marketId: d.getBigUint64(176, true),
    status: data[184],
    winningSide: data[185],
    startPriceTs: Number(d.getBigInt64(188, true)) > 0
      ? Number(d.getBigInt64(188, true))
      : null,
    closePriceTs: Number(d.getBigInt64(196, true)) > 0
      ? Number(d.getBigInt64(196, true))
      : null,
    sellResidualBase: data.length >= 212 ? d.getBigInt64(204, true) : 0n,
    voidPoolRecorded: data.length > 212 && data[212] !== 0,
  };
}

export interface Tier2PositionState {
  bettor: PublicKey;
  market: PublicKey;
  yesAmount: bigint;
  noAmount: bigint;
  claimed: boolean;
}

// Position account, 104 bytes. Offsets from state.rs: bettor 8,
// market 40, yes amount 72, no amount 80, claimed 88.
export function decodeTier2Position(data: Uint8Array): Tier2PositionState {
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    bettor: new PublicKey(data.slice(8, 40)),
    market: new PublicKey(data.slice(40, 72)),
    yesAmount: d.getBigUint64(72, true),
    noAmount: d.getBigUint64(80, true),
    claimed: data[88] !== 0,
  };
}

// Batched account read with the same endpoint fallback as the
// Tier 1 row markets: the /api/rpc proxy first (allowlist
// carries getMultipleAccounts since 12 Dec 2026), the public
// devnet RPC second. Null per address means not read.
export async function fetchTier2Accounts(
  addresses: PublicKey[],
): Promise<({ data: Uint8Array } | null)[] | null> {
  if (addresses.length === 0) return [];
  // One getMultipleAccounts call takes at most 100 accounts.
  // Chunks run in parallel and identical batches share one
  // in-flight request in fetchAccountsBatched, so profile
  // sections mounting together no longer queue duplicate
  // reads behind each other on a hard refresh.
  const chunks: PublicKey[][] = [];
  for (let start = 0; start < addresses.length; start += 100) {
    chunks.push(addresses.slice(start, start + 100));
  }
  try {
    const parts = await Promise.all(chunks.map((chunk) => fetchAccountsBatched(chunk)));
    return parts.flat();
  } catch {
    return null;
  }
}

export interface Tier2Config {
  creatorFeeSol: number;
  seedUsdc: number;
  durationSecs: number;
  seriesDurationsSecs: number[];
}

// Config account layout, program-tier2 state.rs, 153 bytes:
// fee lamports at 40, seed base at 48, legacy duration secs at
// 56, grace at 65, recorder at 73, and the four series
// durations as i64 values at 121, all little endian. An older
// shorter config reads with no series durations, and the page
// then shows no duration labels or totals from constants.
export async function fetchTier2Config(): Promise<Tier2Config | null> {
  const [config] = tier2ConfigPda();
  const infos = await fetchTier2Accounts([config]);
  const info = infos?.[0];
  if (!info || info.data.length < 64) return null;
  const view = new DataView(info.data.buffer, info.data.byteOffset, info.data.byteLength);
  const rawSeriesDurations =
    info.data.length >= 153
      ? [121, 129, 137, 145].map((offset) => Number(view.getBigInt64(offset, true)))
      : [];
  const seriesDurationsSecs =
    rawSeriesDurations.length === 4 && rawSeriesDurations.every((secs) => secs > 0)
      ? rawSeriesDurations
      : [];
  return {
    creatorFeeSol: Number(view.getBigUint64(40, true)) / 1_000_000_000,
    seedUsdc: Number(view.getBigUint64(48, true)) / 1_000_000,
    durationSecs: Number(view.getBigInt64(56, true)),
    seriesDurationsSecs,
  };
}

// Pool maths, same as the program: fees floor at resolve, the
// distributable is the pool minus both fees, a winner takes
// their stake over the winning side total of the distributable.
// The preview adds the new stake to the pool and to its side
// first, because the bet itself moves the split.
export function tier2PayoutPreviewUsdc(
  stakeUsdc: number,
  sideTotalUsdc: number,
  effectivePoolUsdc: number,
  stakePoolUsdc?: number,
): number {
  if (!(stakeUsdc > 0) || sideTotalUsdc < 0 || effectivePoolUsdc < 0) return 0;
  const poolAfter = effectivePoolUsdc + stakeUsdc;
  const stakePoolAfter = (stakePoolUsdc ?? effectivePoolUsdc) + stakeUsdc;
  const feeBase = Math.min(stakePoolAfter, poolAfter);
  const distributable = poolAfter - Math.floor((feeBase * 1_000_000 * 150) / 10_000) / 1_000_000
    - Math.floor((feeBase * 1_000_000 * 50) / 10_000) / 1_000_000;
  return (stakeUsdc / (sideTotalUsdc + stakeUsdc)) * distributable;
}

// Actual money pool for payout maths: remaining stake totals
// plus the tracked sell residual. A discount sell leaves the
// vault above totals, a premium sell below them.
export function tier2EffectivePoolUsdc(market: Tier2MarketState): number {
  return Number(market.yesTotal + market.noTotal + market.sellResidualBase) / 1_000_000;
}

// Payout if this side won now, from the effective pool.
// Fees are 2 percent of the smaller of stake totals and
// the effective pool, matching the program at resolve.
export function tier2WinPayoutUsdc(
  stakeUsdc: number,
  sidePoolUsdc: number,
  stakePoolUsdc: number,
  effectivePoolUsdc: number,
): number {
  if (!(stakeUsdc > 0) || !(sidePoolUsdc > 0)) return 0;
  const feeBase = Math.min(stakePoolUsdc, effectivePoolUsdc);
  const distributable = effectivePoolUsdc
    - Math.floor((feeBase * 1_000_000 * 150) / 10_000) / 1_000_000
    - Math.floor((feeBase * 1_000_000 * 50) / 10_000) / 1_000_000;
  return (stakeUsdc / sidePoolUsdc) * distributable;
}

// Shares display layer. The program splits the pool by
// stake, shares only present that split. The percent on a
// side is its pool split, not a sell price: a sell is priced
// from live win chance, so sell cents per share can sit far
// from the pool split when the pool is one-sided. A new
// stake is shown with itself included, so the estimate is
// honest about moving the split.
export function tier2SharePriceCents(sideUsdc: number, poolUsdc: number): number | null {
  if (!(poolUsdc > 0) || sideUsdc < 0) return null;
  return Math.round((sideUsdc / poolUsdc) * 100);
}
export function tier2SharesForStake(stakeUsdc: number, sideUsdc: number, poolUsdc: number): number {
  if (!(stakeUsdc > 0) || poolUsdc < 0 || sideUsdc < 0) return 0;
  const price = (sideUsdc + stakeUsdc) / (poolUsdc + stakeUsdc);
  return price > 0 ? stakeUsdc / price : 0;
}
export function tier2SharesHeld(stakeUsdc: number, sideUsdc: number, poolUsdc: number): number {
  if (!(stakeUsdc > 0) || !(poolUsdc > 0) || !(sideUsdc > 0)) return 0;
  return stakeUsdc / (sideUsdc / poolUsdc);
}

// Creator fee, same maths as the program at resolve: 0.5
// percent of the final pool, floored, in USDC base units. The
// program pays it straight to the creator wallet at resolve,
// there is no claim. Void markets pay no fee.
export function tier2CreatorFeeBaseUnits(poolBaseUnits: bigint): bigint {
  if (poolBaseUnits <= 0n) return 0n;
  return (poolBaseUnits * BigInt(TIER2_CREATOR_FEE_BPS)) / 10_000n;
}

export function tier2ClaimableUsdc(
  market: Tier2MarketState,
  position: Tier2PositionState,
): number {
  if (position.claimed) return 0;
  if (market.status === 2) {
    const stake = position.yesAmount + position.noAmount;
    if (!market.voidPoolRecorded) return Number(stake) / 1_000_000;
    const totals = market.yesTotal + market.noTotal;
    const vault = market.distributableBase;
    if (vault >= totals) {
      return totals === 0n ? 0 : Number((stake * vault) / totals) / 1_000_000;
    }
    const nonHouse = totals > market.seedBase ? totals - market.seedBase : 0n;
    // House claim is handled by the keeper, profile bettors
    // refund in full while the vault covers non-house stakes.
    if (vault >= nonHouse) return Number(stake) / 1_000_000;
    return nonHouse === 0n ? 0 : Number((stake * vault) / nonHouse) / 1_000_000;
  }
  if (market.status !== 1) return 0;
  const mine = market.winningSide === TIER2_SIDE_YES ? position.yesAmount : position.noAmount;
  const total = market.winningSide === TIER2_SIDE_YES ? market.yesTotal : market.noTotal;
  if (mine === 0n || total === 0n) return 0;
  return Number((mine * market.distributableBase) / total) / 1_000_000;
}

// API contract, built in parallel with this section. The check
// runs every token rule server side: CoinGecko listed, liquidity
// at least 50,000, 24h volume at least 10,000, GT score at least
// 60, mint and freeze authority revoked, one live series per
// token, max 3 live created series per wallet. Reasons come back in
// plain words and are shown as written.
export interface Tier2CheckToken {
  mint: string;
  coingeckoId: string;
  name: string;
  symbol: string;
  image: string | null;
  priceUsd: number;
  liquidityUsd: number;
  volume24hUsd: number;
  gtScore: number;
  mintAuthorityRevoked: boolean;
  freezeAuthorityRevoked: boolean;
}

export interface Tier2CheckResult {
  ok: boolean;
  reasons: string[];
  token: Tier2CheckToken | null;
  liveMarket: {
    marketId: number;
    address: string;
    closeTs: number;
    seriesId: string | null;
    durationSecs: number | null;
  } | null;
  creatorLiveCount: number | null;
}

export async function tier2CheckToken(
  mint: string,
  creator?: string,
): Promise<Tier2CheckResult> {
  const res = await apiFetch('/api/tier2?action=check', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(creator ? { mint, creator } : { mint }),
  }, 15_000, { retry: true });
  if (!res.ok) throw new Error('The token check could not run, try again.');
  const data = await res.json();
  return {
    ok: data.ok === true,
    reasons: Array.isArray(data.reasons) ? data.reasons.map(String) : [],
    token: data.token ?? null,
    liveMarket: data.liveMarket ?? null,
    creatorLiveCount: typeof data.creatorLiveCount === 'number' ? data.creatorLiveCount : null,
  };
}

export interface Tier2PreparedSeriesMarket {
  marketId: number;
  address: string;
  durationSecs: number;
  // Expected aligned close, the next UTC calendar boundary
  // for the nominal duration, rolling when under 300
  // seconds remains. The chain close read after signing is
  // exact and wins over this expectation.
  closeTs: number | null;
}

export interface Tier2PreparedCreate {
  transactions: string[];
  markets: Tier2PreparedSeriesMarket[];
  seriesId: string;
  token: Tier2CheckToken;
  startPriceUsd: number;
  // Exact timestamp of the start price, from CoinGecko
  // last_updated_at where possible, else the server fetch
  // time the recorder attested. Sent in the create args and
  // stored on every leg.
  startPriceTs: number | null;
  startPriceSource: string | null;
  creatorFeeSol: number;
  seedUsdcPerMarket: number;
  seriesSeedUsdc: number;
}

// Ask the API to prepare creation. The API re-runs every token
// check, reads the fee, seed and series durations from the
// program config on chain, builds the series transactions and
// co-signs as recorder. One transaction when the whole series
// fits, otherwise two legs per transaction, so the creator
// signs once or once per transaction. A series without the
// recorder signature cannot be created on chain, so checks
// cannot be bypassed by calling the program directly. The fee
// and seed amounts returned here are the config values, and
// the page shows only these, never constants.
export async function tier2PrepareCreate(
  mint: string,
  creator: string,
): Promise<Tier2PreparedCreate> {
  const res = await apiFetch('/api/tier2?action=prepare-create', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mint, creator }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.ok !== true) {
    const reasons = Array.isArray(data?.reasons) ? data.reasons.map(String) : [];
    throw new Error(reasons[0] || data?.error || 'Could not get the markets ready, try again.');
  }
  const transactions = Array.isArray(data.transactions)
    ? data.transactions.map(String).filter(Boolean)
    : [];
  const markets = Array.isArray(data.markets)
    ? data.markets.map((leg: Record<string, unknown>) => ({
        marketId: Number(leg.marketId),
        address: String(leg.address ?? ''),
        durationSecs: Number(leg.durationSecs),
        closeTs: typeof leg.closeTs === 'number' && leg.closeTs > 0 ? leg.closeTs : null,
      }))
    : [];
  if (transactions.length === 0 || markets.length === 0 || !data.seriesId) {
    throw new Error('Could not get the markets ready, try again.');
  }
  return {
    transactions,
    markets,
    seriesId: String(data.seriesId),
    token: data.token,
    startPriceUsd: Number(data.startPriceUsd),
    startPriceTs:
      typeof data.startPriceTs === 'number' && data.startPriceTs > 0
        ? data.startPriceTs
        : null,
    startPriceSource:
      typeof data.startPriceSource === 'string' ? data.startPriceSource : null,
    creatorFeeSol: Number(data.creatorFeeSol),
    seedUsdcPerMarket: Number(data.seedUsdcPerMarket),
    seriesSeedUsdc: Number(data.seriesSeedUsdc),
  };
}

export interface Tier2SellQuote {
  side: number;
  stakeUsdc: number;
  sharesSold: number;
  payoutUsdc: number;
  minPayoutUsdc: number;
  livePriceUsd: number;
  startPriceUsd: number;
  createdTs: number | null;
  startPriceTs: number | null;
  closePriceTs: number | null;
  winProbability: number;
  sellFeeBps: number;
  sellPriceCents: number;
  poolSplitPercent: number;
  cappedBySeedBuffer: boolean;
  quoteTs: number;
  expiresTs: number;
}

export interface Tier2PreparedSell {
  transaction: string;
  quote: Tier2SellQuote;
}

// Ask the API to price and prepare a sell. The API reads the
// market, position and config from chain, fetches the live
// CoinGecko price, quotes the sell with the same maths the
// program runs, builds the SellShares transaction and co-signs
// as recorder to attest the live price and quote time. The
// seller signs in their wallet. The quote expires quickly and
// the program refuses a stale one, so a fresh quote is fetched
// for every sell attempt.
export async function tier2PrepareSell(args: {
  market: string;
  bettor: string;
  side: number;
  stakeBaseUnits: bigint;
}): Promise<Tier2PreparedSell> {
  const res = await apiFetch('/api/tier2?action=prepare-sell', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      market: args.market,
      bettor: args.bettor,
      side: args.side,
      stakeBaseUnits: Number(args.stakeBaseUnits),
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.ok !== true) {
    const reasons = Array.isArray(data?.reasons) ? data.reasons.map(String) : [];
    throw new Error(reasons[0] || data?.error || 'Could not price that sell, try again.');
  }
  if (!data.transaction || !data.quote) {
    throw new Error('Could not price that sell, try again.');
  }
  return { transaction: String(data.transaction), quote: data.quote as Tier2SellQuote };
}


export interface Tier2SellRecord {
  id: number;
  wallet: string;
  marketAddress: string;
  marketId: number | null;
  seriesId: string | null;
  mint: string | null;
  coingeckoId: string | null;
  symbol: string | null;
  name: string | null;
  image: string | null;
  durationSecs: number | null;
  side: number;
  stakeUsdc: number;
  sharesSold: number | null;
  payoutUsdc: number | null;
  minPayoutUsdc: number | null;
  sellPriceCents: number | null;
  poolSplitPercent: number | null;
  winProbability: number | null;
  sellFeeBps: number | null;
  livePriceUsd: number | null;
  quoteTs: number | null;
  txSignature: string | null;
  soldAt: string | null;
}

// Record a landed sell in Supabase. The server verifies the
// transaction on chain and confirms the quote row prepare-sell
// wrote, so a full sell that leaves a zero position still
// shows in profile history. Best effort here: sell-history
// backfills from chain on the next profile load either way.
export async function tier2RecordSell(args: {
  wallet: string;
  txSignature: string;
  quote: Tier2SellQuote;
}): Promise<Tier2SellRecord[]> {
  const res = await apiFetch('/api/tier2?action=record-sell', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      wallet: args.wallet,
      tx_signature: args.txSignature,
      quote: args.quote,
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.ok !== true || !Array.isArray(data.sells)) {
    throw new Error(data?.error || 'Could not record that sell yet.');
  }
  return data.sells as Tier2SellRecord[];
}

// Confirmed sell history for a wallet, newest first. The API
// backfills any sell missing from Supabase by scanning recent
// wallet transactions, so sells from before the table existed
// show here too.
export async function tier2FetchSellHistory(wallet: string): Promise<Tier2SellRecord[]> {
  const res = await apiFetch(
    `/api/tier2?action=sell-history&wallet=${encodeURIComponent(wallet)}`,
  );
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.ok !== true || !Array.isArray(data.sells)) {
    throw new Error(data?.error || 'Sell history is unavailable right now.');
  }
  return data.sells as Tier2SellRecord[];
}

export interface Tier2MarketListing {
  marketId: number;
  address: string;
  mint: string;
  coingeckoId: string;
  name: string;
  symbol: string;
  image: string | null;
  creator: string;
  startPriceUsd: number;
  closeTs: number;
  status: number;
  winningSide: number;
  closePriceUsd: number | null;
  createdAt: string | null;
  createdTs: number | null;
  startPriceTs: number | null;
  closePriceTs: number | null;
  visibleUntilTs: number | null;
  yesPoolUsdc: number | null;
  noPoolUsdc: number | null;
  distributableUsdc: number | null;
  effectivePoolUsdc: number | null;
  sellResidualUsdc: number | null;
  seedUsdc: number | null;
  seriesId: string | null;
  durationSecs: number | null;
}

function normalizeStatus(value: unknown): number {
  if (typeof value === 'number') return value;
  const text = String(value ?? '').toLowerCase();
  if (text === 'resolved' || text === 'settled') return 1;
  if (text === 'void' || text === 'voided') return 2;
  return 0;
}

function normalizeListing(row: Record<string, unknown>): Tier2MarketListing {
  const ts = (value: unknown): number | null =>
    typeof value === 'number' && value > 0 ? value : null;
  return {
    marketId: Number(row.marketId),
    address: String(row.address ?? ''),
    mint: String(row.mint ?? ''),
    coingeckoId: String(row.coingeckoId ?? ''),
    name: String(row.name ?? ''),
    symbol: String(row.symbol ?? ''),
    image: typeof row.image === 'string' && row.image ? row.image : null,
    creator: String(row.creator ?? ''),
    startPriceUsd: Number(row.startPriceUsd ?? 0),
    closeTs: Number(row.closeTs ?? 0),
    status: normalizeStatus(row.status),
    winningSide: Number(row.winningSide ?? 0),
    closePriceUsd: typeof row.closePriceUsd === 'number' ? row.closePriceUsd : null,
    createdAt: typeof row.createdAt === 'string' && row.createdAt ? row.createdAt : null,
    createdTs: ts(row.createdTs),
    startPriceTs: ts(row.startPriceTs),
    closePriceTs: ts(row.closePriceTs),
    visibleUntilTs: ts(row.visibleUntilTs),
    yesPoolUsdc: typeof row.yesPoolUsdc === 'number' ? row.yesPoolUsdc : null,
    noPoolUsdc: typeof row.noPoolUsdc === 'number' ? row.noPoolUsdc : null,
    distributableUsdc:
      typeof row.distributableUsdc === 'number' ? row.distributableUsdc : null,
    effectivePoolUsdc:
      typeof row.effectivePoolUsdc === 'number' ? row.effectivePoolUsdc : null,
    sellResidualUsdc:
      typeof row.sellResidualUsdc === 'number' ? row.sellResidualUsdc : null,
    seedUsdc: typeof row.seedUsdc === 'number' ? row.seedUsdc : null,
    seriesId: typeof row.seriesId === 'string' && row.seriesId ? row.seriesId : null,
    durationSecs: typeof row.durationSecs === 'number' && row.durationSecs > 0
      ? row.durationSecs
      : null,
  };
}

// Listing reads are shared across every section on the page
// and cached for five seconds. Profile mounts My Long Tail
// bets and My Long Tail together, and both used to fetch the
// same profile list, then re-read the same market accounts,
// doubling the queue on the Edge Function and RPC proxy.
// Five seconds is inside the 15 second poll, so rows still
// refresh on the next tick, and pool totals in the listing
// render at once instead of waiting for a second chain read.
const listingCache = new Map<string, { at: number; rows: Tier2MarketListing[] }>();
const listingInFlight = new Map<string, Promise<Tier2MarketListing[]>>();

async function fetchTier2Listing(path: string): Promise<Tier2MarketListing[]> {
  const cached = listingCache.get(path);
  if (cached && Date.now() - cached.at < 5_000) return cached.rows;
  const shared = listingInFlight.get(path);
  if (shared) return shared;
  const read = (async () => {
    const res = await apiFetch(path);
    if (!res.ok) throw new Error('Long Tail markets are unavailable right now. Trying again.');
    const data = await res.json();
    const rows = Array.isArray(data)
      ? data
      : Array.isArray(data?.markets)
        ? data.markets
        : [
            ...(Array.isArray(data?.live) ? data.live : []),
            ...(Array.isArray(data?.recentlyClosed) ? data.recentlyClosed : []),
          ];
    const listings = rows
      .map((row: Record<string, unknown>) => normalizeListing(row))
      .filter((row: Tier2MarketListing) => row.address.length > 0);
    listingCache.set(path, { at: Date.now(), rows: listings });
    return listings;
  })();
  listingInFlight.set(path, read);
  try {
    return await read;
  } finally {
    listingInFlight.delete(path);
  }
}

// Public list. The API only returns a series for 24 hours
// from its earliest leg creation, closed legs inside that
// window included, then the series is gone from here even
// if a leg is open or unclaimed.
export async function tier2FetchMarkets(): Promise<Tier2MarketListing[]> {
  return fetchTier2Listing('/api/tier2?action=markets');
}

// Profile list: every recorded market, limit 1000 on the
// API, hidden test markets excluded, no 24 hour cut. My
// Long Tail bets and My Long Tail read this so positions,
// claims and creator fees stay reachable after a series
// leaves the public list.
export async function tier2FetchProfileMarkets(): Promise<Tier2MarketListing[]> {
  return fetchTier2Listing('/api/tier2?action=profile-markets');
}

// Market state from the listing alone. The API already read
// the market account to shape the listing, pools included,
// so profile positions can render from it when a second
// browser chain read fails or queues behind everything else
// on a hard refresh. The chain read still refreshes this
// when it lands. Null pools mean the listing predates pool
// totals, and the caller keeps waiting for the chain read.
export function tier2MarketStateFromListing(
  row: Tier2MarketListing,
): Tier2MarketState | null {
  if (row.yesPoolUsdc === null || row.noPoolUsdc === null) return null;
  try {
    const yesTotal = BigInt(Math.round(row.yesPoolUsdc * 1_000_000));
    const noTotal = BigInt(Math.round(row.noPoolUsdc * 1_000_000));
    return {
      address: new PublicKey(row.address),
      creator: new PublicKey(row.creator),
      tokenMint: new PublicKey(row.mint),
      coingeckoId: row.coingeckoId,
      startPriceMicroUsd: BigInt(Math.round(row.startPriceUsd * 1_000_000)),
      closePriceMicroUsd: BigInt(Math.round((row.closePriceUsd ?? 0) * 1_000_000)),
      createdTs: row.createdTs ?? 0,
      closeTs: row.closeTs,
      seedBase: BigInt(Math.round((row.seedUsdc ?? 0) * 1_000_000)),
      yesTotal,
      noTotal,
      distributableBase:
        row.distributableUsdc !== null
          ? BigInt(Math.round(row.distributableUsdc * 1_000_000))
          : ((yesTotal + noTotal) * BigInt(10_000 - TIER2_FEE_BPS)) / 10_000n,
      resolvedTs: 0,
      marketId: BigInt(row.marketId),
      status: row.status,
      winningSide: row.winningSide,
      startPriceTs: row.startPriceTs,
      closePriceTs: row.closePriceTs,
      sellResidualBase: BigInt(Math.round((row.sellResidualUsdc ?? 0) * 1_000_000)),
      voidPoolRecorded: row.status === 2 && row.distributableUsdc !== null,
    };
  } catch {
    return null;
  }
}

// Record a created market after the create transaction
// confirms, so the list, the one-live-market check and the
// keeper all see it. The full listing is sent, the server keeps
// what it needs.
export async function tier2RecordMarket(record: {
  marketId: number;
  address: string;
  mint: string;
  coingeckoId: string;
  name: string;
  symbol: string;
  image: string | null;
  creator: string;
  startPriceUsd: number;
  startPriceTs?: number | null;
  durationSecs?: number | null;
  closeTs: number;
  signature: string;
}): Promise<void> {
  const res = await apiFetch('/api/tier2?action=markets', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...record, createTx: record.signature }),
  });
  if (!res.ok) throw new Error('record failed');
}

// Record a created series after every create transaction
// confirms, so the list, the one live series check and the
// keeper all see every leg. The server verifies each leg on
// chain before inserting the rows.
export async function tier2RecordSeries(record: {
  seriesId: string;
  markets: { marketId: number; address: string; durationSecs: number; closeTs: number }[];
  mint: string;
  coingeckoId: string;
  name: string;
  symbol: string;
  image: string | null;
  creator: string;
  startPriceUsd: number;
  startPriceTs?: number | null;
  createTx: string;
}): Promise<void> {
  const res = await apiFetch('/api/tier2?action=markets', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(record),
  });
  if (!res.ok) throw new Error('record failed');
}

// Live prices for the listed tokens, through the same
// /api/coingecko proxy the Tier 1 prices use, so the key stays
// server side. One call for every CoinGecko id on the list.
// last_updated_at drives the price age line, same trust UI as
// Tier 1. A missing price shows as unavailable, never a guess.
export async function tier2FetchLivePrices(
  coingeckoIds: string[],
): Promise<Record<string, { priceUsd: number; updatedAt: number } | null>> {
  const out: Record<string, { priceUsd: number; updatedAt: number } | null> = {};
  const ids = [...new Set(coingeckoIds.filter(Boolean))];
  for (const id of ids) out[id] = null;
  if (ids.length === 0) return out;
  try {
    const res = await apiFetch(
      `/api/coingecko?ids=${encodeURIComponent(ids.join(','))}&vs_currencies=usd&include_last_updated_at=true`,
      {},
      8_000,
    );
    if (!res.ok) return out;
    const data = await res.json();
    for (const id of ids) {
      const entry = data?.[id];
      const price = entry?.usd;
      if (typeof price === 'number' && price > 0) {
        out[id] = {
          priceUsd: price,
          updatedAt: typeof entry.last_updated_at === 'number'
            ? entry.last_updated_at
            : Math.floor(Date.now() / 1000),
        };
      }
    }
  } catch {
    // Prices stay unavailable, the rows still show pools.
  }
  return out;
}

// Plain language for a failed Tier 2 transaction. Program error
// codes from program-tier2/src/errors.rs: 2 market not open, 3
// market closed for betting, 4 bet too small, 5 bet too large,
// 6 creator cannot bet, 7 already claimed, 8 nothing to claim.
export function tier2PlainTxError(err: unknown): string {
  const walletPlain = plainWalletError(err);
  if (walletPlain) return walletPlain;
  const text = err instanceof Error ? `${err.message} ${err.name}` : String(err);
  if (/Custom: 6|0x6\b|CreatorCannotBet/i.test(text)) {
    return 'You created this market, so you cannot bet on it.';
  }
  if (/Custom: 3|0x3\b|MarketClosedForBetting/i.test(text)) {
    return 'This market has closed for betting.';
  }
  if (/Custom: 2|0x2\b|MarketNotOpen/i.test(text)) {
    return 'This market is not open any more.';
  }
  if (/Custom: 4|0x4\b|BetTooSmall/i.test(text)) {
    return `The smallest bet is ${TIER2_MIN_BET_USDC} USDC.`;
  }
  if (/Custom: 5|0x5\b|BetTooLarge/i.test(text)) {
    return `The biggest bet is ${TIER2_MAX_BET_USDC} USDC.`;
  }
  if (/Custom: 7|0x7\b|AlreadyClaimed/i.test(text)) {
    return 'That payout was already claimed.';
  }
  if (/Custom: 8|0x8\b|NothingToClaim/i.test(text)) {
    return 'There is nothing to claim on this market.';
  }
  if (/Custom: 21|0x15\b|VoidTooEarly/i.test(text)) {
    return 'This market cannot be cancelled yet.';
  }
  if (/Custom: 22|0x16\b|RecorderNotSet/i.test(text)) {
    return 'Market creation is unavailable right now. Try again in a moment.';
  }
  if (/Custom: 23|0x17\b|NotRecorder/i.test(text)) {
    return 'These markets were not approved by Agora checks, so they cannot be created.';
  }
  if (/Custom: 26|0x1a\b|SeedCapExceeded/i.test(text)) {
    return 'Long Tail is full for now. Try again after some markets close.';
  }
  if (/Custom: 28|0x1c\b|SellNotConfigured/i.test(text)) {
    return 'Selling is not switched on yet.';
  }
  if (/Custom: 29|0x1d\b|QuoteStale/i.test(text)) {
    return 'That sell quote expired. Get a fresh quote and try again.';
  }
  if (/Custom: 30|0x1e\b|PayoutBelowMinimum/i.test(text)) {
    return 'The payout moved below your quote. Get a fresh quote and try again.';
  }
  if (/Custom: 31|0x1f\b|InsufficientPosition/i.test(text)) {
    return 'You hold less than that on this side.';
  }
  if (/insufficient funds|insufficient lamports/i.test(text)) {
    return 'Not enough in your wallet for that. Check your SOL and USDC, then try again.';
  }
  if (/user rejected|rejected the request/i.test(text)) {
    return 'You cancelled it in your wallet.';
  }
  if (/simulation failed/i.test(text)) {
    return 'That did not go through. Check the amount and try again.';
  }
  return '';
}

export function formatTokenPriceUsd(price: number, referenceUsd?: number): string {
  if (!(price > 0)) return 'Price unavailable';
  return formatPriceUsd(price, referenceUsd);
}
