import { apiUrl } from './lib/api';
import { plainWalletError, sendWalletTransaction } from './lib/walletTx';
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PublicKey, Transaction } from '@solana/web3.js';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import { WalletMultiButton, useWalletModal } from '@solana/wallet-adapter-react-ui';
import {
  SIDE_NO,
  SIDE_YES,
  HOUSE_LAST_MIN_SECS,
  HOUSE_MAX_BET_LAST_MIN_USDC,
  HOUSE_MAX_BET_USDC,
  HOUSE_MAX_PAYOUT_USDC,
  assetForSourceId,
  sourceIdForAsset,
  cashOutIx,
  cashOutMultiIx,
  claimIx,
  claimMultiIx,
  confirmTransactionHttps,
  connection as makeConnection,
  decodeMarket,
  decodeMultiBet,
  decodePosition,
  configPda,
  decodeConfig,
  fetchAccountInfoWithRetry,
  fetchAccountsBatched,
  fetchWalletUsdcBalance,
  marketPda,
  microUsdToUsd,
  multiPda,
  placeBetIx,
  placeMultiBetIx,
  positionPda,
  refreshLivePrice,
  RPC_ENDPOINTS,
  siblingMarketPdas,
  siblingMarketPdasForLegs,
  usdcToBaseUnits,
  type ConfigState,
} from './lib/solana';
import {
  KEEPER_CREATOR,
  KEEPER_CREATORS,
  SERIES,
  closeTsFor,
  marketIdFor,
  formatThresholdUsd,
  questionFor,
  roundThresholdUsd,
  seriesForAsset,
  tierSeriesForIndex,
  type Series,
} from './lib/recurring';
import { formatPriceUsd } from './lib/priceFormat';
import { fetchLiveBtcPrice, fetchLiveEthPrice, fetchLivePrice, fetchPostedPrice, fetchPostedPriceAge, fetchPostedPrices, fetchTopCrypto, fetchTopStocks, type LivePrice, type TierRow } from './lib/coingecko';
import { AGGREGATE_MAX_LIABILITY_USDC, aggregateCapBlocks, aggregateLiabilities, aggregateSideStale, cappedPayoutFor, formatOdds, houseOdds, massiveOddsShift, multiCappedPayoutBase, multiCashOutPayoutBase, oddsMilli, sigmaUsdForMarket, singleCashOutPayoutBase } from './lib/houseOdds';
import {
  MULTI_MAX_LEGS,
  MULTI_MAX_PAYOUT_USDC,
  MULTI_MIN_LEGS,
  MULTI_MIN_STAKE_USDC,
  cappedPayoutUsdc,
  combinedOdds,
  legResult,
  maxStakeForCap,
  multiProgress,
  progressText,
  type SlipLeg,
} from './lib/multi';
import {
  fetchFearGreedCached,
  fetchGlobalMetricsCached,
  fetchTrendingCached,
  loadSentimentSamples,
  recordSentimentSample,
  seedSentimentHistory,
  type Sentiment,
  type SentimentSample,
} from './lib/sentiment';
import { AGORA_LOGO_URL } from './lib/logo';
import { pollWhileVisible, scrollBehavior, useNowSecs } from './lib/polling';
// Long Tail and profile panels load on demand, 12 Dec 2026:
// they are not on the first screen, and keeping them out of
// the first bundle leaves the phone less JavaScript to parse
// before the board can scroll smoothly.
const Tier2 = lazy(() => import('./Tier2'));
const CreatorMarkets = lazy(() => import('./CreatorMarkets'));
const LongTailPositions = lazy(() => import('./LongTailPositions'));
import {
  fetchMyBets,
  fetchMyMultiBets,
  recordBet,
  recordCashOut,
  recordMultiBet,
  recordMultiCashOut,
  refreshMarket as refreshMarketInSupabase,
  refreshMultiBet,
  signAuth,
  type BetAuth,
  type BetInput,
  type BetRow,
  type MultiBetInput,
  type MultiBetRow,
  type ServerAuth,
} from './lib/mybets';
import {
  copyShare,
  createBookingShareAnonymous,
  createBookingShareDetailed,
  createMultiShareDetailed,
  extractShareCode,
  resolveShare,
  type BookingBetInput,
  type ShareRow,
} from './lib/share';
import {
  fetchProfile,
  loadLocalUsername,
  saveLocalUsername,
  signIn as signInToAgora,
  signOut as clearSignIn,
  storedSignIn,
  updateUsername,
  type Session,
  type SignedIn,
} from './lib/auth';
import {
  drawSlipImage,
  shareSlipImage,
  slipImageFilename,
  type SlipImageData,
  type SlipImageLeg,
  type SlipImageOutcome,
} from './lib/slipImage';

// Cash out v3, 5 Dec 2026: a cash out is priced on a live
// CoinGecko price, posted on chain by the keeper, so its price
// must be at most 300 seconds old, per asset. CoinGecko updates
// on a slower cadence than an on-chain feed, so the window is 5
// minutes. Same limit as the program, MAX_CASHOUT_PRICE_AGE_SECS.
const CASHOUT_MAX_PRICE_AGE_SECS = 300;

// Trust UI, 11 Dec 2026: the bettor sees how old the price is
// before they bet. A price at most 120 seconds old reads fresh,
// older reads stale, same line the site refresh uses. A bet is
// never placed on a price older than the program limit, 600
// seconds: the site fetches a fresh price first, and if the
// price is still too old it says so plainly and places nothing,
// instead of letting the bet fail on chain.
const FRESH_PRICE_MAX_AGE_SECS = 120;
const BET_MAX_PRICE_AGE_SECS = 600;

// Multi bet reprice, 7 Dec 2026: the page re-checks every leg's
// live odds before it confirms a slip. The program accepts prices
// up to 600 seconds old, so the preview uses 300, well inside
// what the chain allows, instead of the 120 second cash out
// limit that kept marking slips stale and blocking placement.
const MULTI_REPRICE_MAX_PRICE_AGE_SECS = 300;

// All twelve old series the keeper creates, house odds only,
// 30m, 1h, 4h, 1d, SOL, ETH and BTC. The picker only shows the four
// series of the picked asset, but a wallet can have bets in any of
// the twelve, so the repair scan below walks all of them. Tier 1d
// series are not listed here: they come from the Top 20 lock at
// run time, and the repair scan builds them from the lock lists.
// Old parimutuel markets are not scanned any more: every parimutuel
// position is settled and claimed, and the old rows already saved
// in Supabase still show in My bets.
const ALL_SERIES: { label: string; seconds: number; baseId: number; asset: string }[] = [
  { label: '30m', seconds: 1800, baseId: 5000000, asset: 'SOL' },
  { label: '1h', seconds: 3600, baseId: 6000000, asset: 'SOL' },
  { label: '4h', seconds: 14400, baseId: 7000000, asset: 'SOL' },
  { label: '1d', seconds: 86400, baseId: 8000000, asset: 'SOL' },
  { label: '30m', seconds: 1800, baseId: 15000000, asset: 'ETH' },
  { label: '1h', seconds: 3600, baseId: 16000000, asset: 'ETH' },
  { label: '4h', seconds: 14400, baseId: 17000000, asset: 'ETH' },
  { label: '1d', seconds: 86400, baseId: 18000000, asset: 'ETH' },
  { label: '30m', seconds: 1800, baseId: 25000000, asset: 'BTC' },
  { label: '1h', seconds: 3600, baseId: 26000000, asset: 'BTC' },
  { label: '4h', seconds: 14400, baseId: 27000000, asset: 'BTC' },
  { label: '1d', seconds: 86400, baseId: 28000000, asset: 'BTC' },
];

type FoundBet = {
  marketId: number;
  address: ReturnType<typeof marketPda>[0];
  market: ReturnType<typeof decodeMarket>;
  position: ReturnType<typeof decodePosition>;
  positionAddress: ReturnType<typeof positionPda>[0];
};

// How far back the once per session full repair scan looks, in
// markets per series. 50 covers about 25 hours of 30m markets,
// about 2 days of 1h, about 8 days of 4h and 50 days of 1d. The
// old last 10 only covered 5 hours of 30m markets, so a 5 USDC
// bet on 30m market 1997989, 27 epochs back, was never repaired.
// The per load diff below still uses 10, only the full scan uses
// 50, so the cost lands once per page session, not every load.
// Scan the last few markets in one series from the chain and
// return the bets this wallet placed there. Market and position
// reads run six at a time, so a full scan does not take a minute.
// Agora has one keeper creator, so only that creator is checked.
// Batched account reads in chunks of 100, the getMultipleAccounts
// limit, chunks in parallel. A failed chunk reads as all null
// instead of failing the whole scan, same contract the old
// one-by-one reads had per account.
async function fetchAccountsChunked(
  addresses: import('@solana/web3.js').PublicKey[],
): Promise<({ data: Uint8Array } | null)[]> {
  const chunks: import('@solana/web3.js').PublicKey[][] = [];
  for (let i = 0; i < addresses.length; i += 100) {
    chunks.push(addresses.slice(i, i + 100));
  }
  const parts = await Promise.all(
    chunks.map(async (chunk) => {
      try {
        return await fetchAccountsBatched(chunk);
      } catch {
        return chunk.map(() => null);
      }
    }),
  );
  return parts.flat();
}

async function scanSeriesBets(
  conn: ReturnType<typeof makeConnection>,
  wallet: import('@solana/web3.js').PublicKey,
  def: { label: string; seconds: number; baseId: number },
  count: number,
): Promise<FoundBet[]> {
  void conn;
  const nowSecs = Math.floor(Date.now() / 1000);
  const epoch = Math.floor(nowSecs / def.seconds);
  const ids: { id: bigint; creator: import('@solana/web3.js').PublicKey }[] = [];
  for (const creator of KEEPER_CREATORS) {
    for (let offset = 1; offset <= count; offset += 1) {
      ids.push({ id: BigInt(def.baseId + epoch - offset), creator });
    }
  }
  // Batched reads, 12 Dec 2026. The old scan read every market
  // and position one by one, six at a time, each read trying
  // the proxy then the public RPC with an 8 second timeout per
  // endpoint. The once-per-session repair scan walks about 900
  // markets, so in a wallet in-app browser it ran for minutes,
  // My bets sat on Loading, and every other profile read queued
  // behind it. Markets now read in getMultipleAccounts chunks,
  // and positions only for markets that exist.
  const marketAddrs: (import('@solana/web3.js').PublicKey | null)[] = ids.map(
    ({ id, creator }) => {
      try {
        return marketPda(creator, id)[0];
      } catch {
        return null;
      }
    },
  );
  const readable = marketAddrs.filter(
    (a): a is import('@solana/web3.js').PublicKey => a !== null,
  );
  const marketInfos = await fetchAccountsChunked(readable);
  const infoByAddr = new Map<string, { data: Uint8Array } | null>();
  readable.forEach((addr, i) => infoByAddr.set(addr.toBase58(), marketInfos[i] ?? null));

  const candidates: {
    id: bigint;
    addr: import('@solana/web3.js').PublicKey;
    market: ReturnType<typeof decodeMarket>;
    positionAddress: import('@solana/web3.js').PublicKey;
  }[] = [];
  ids.forEach(({ id }, i) => {
    const addr = marketAddrs[i];
    if (!addr) return;
    const info = infoByAddr.get(addr.toBase58());
    if (!info) return;
    let decoded;
    try {
      decoded = decodeMarket(addr, info.data);
    } catch {
      return;
    }
    try {
      const [positionAddress] = positionPda(addr, wallet);
      candidates.push({ id, addr, market: decoded, positionAddress });
    } catch {
      // No position address, no bet to find here.
    }
  });

  const positionInfos = await fetchAccountsChunked(
    candidates.map((c) => c.positionAddress),
  );
  const found: FoundBet[] = [];
  candidates.forEach((candidate, i) => {
    const posInfo = positionInfos[i];
    if (!posInfo) return;
    let pos;
    try {
      pos = decodePosition(posInfo.data);
    } catch {
      return;
    }
    if (pos.amountYes + pos.amountNo === 0n) return;
    found.push({
      marketId: Number(candidate.id),
      address: candidate.addr,
      market: candidate.market,
      position: pos,
      positionAddress: candidate.positionAddress,
    });
  });
  return found;
}

function labelForMarketId(marketId: number): string {
  const base = Math.floor(marketId / 1000000) * 1000000;
  // Tier bases, 8 Dec 2026: 1d bases 100000000 to 139000000
  // are all 1d, short bases 200000000 and up are one million
  // block per duration, slot 0 is 30m, slot 1 is 1h, slot 2
  // is 4h, three million blocks per lock index.
  if (base >= 100_000_000 && base < 140_000_000) return '1d';
  if (base >= 200_000_000 && base < 320_000_000) {
    return ['30m', '1h', '4h'][Math.floor(((base - 200_000_000) % 3_000_000) / 1_000_000)] ?? '30m';
  }
  const labels: Record<number, string> = {
    1000000: '30m', 2000000: '1h', 3000000: '4h', 4000000: '1d',
    5000000: '30m', 6000000: '1h', 7000000: '4h', 8000000: '1d',
    11000000: '30m', 12000000: '1h', 13000000: '4h', 14000000: '1d',
    15000000: '30m', 16000000: '1h', 17000000: '4h', 18000000: '1d',
    21000000: '30m', 22000000: '1h', 23000000: '4h', 24000000: '1d',
    25000000: '30m', 26000000: '1h', 27000000: '4h', 28000000: '1d',
  };
  return labels[base] ?? '30m';
}

/** Asset for a market id, same rule as the program, for the
 * old three assets only. A Tier 1d market id carries no asset
 * in the id: its asset is the source id stored on the market,
 * so callers that have the market use that instead. */
function assetForMarketId(marketId: number): string {
  if (marketId >= 21_000_000 && marketId <= 28_999_999) return 'BTC';
  return marketId >= 11_000_000 && marketId <= 18_999_999 ? 'ETH' : 'SOL';
}

/** Slot identity guard, 12 Dec 2026: market ids are slot
 * based, so when the daily Top 20 lock reorders (SPCX and
 * CRCL swapped stock slots 1 and 2), a market created
 * before Lagos midnight sits in the slot the new lock
 * gives another asset. Its stored source is the truth:
 * the SPCX row read CRCL's $44.56 threshold against the
 * SPCX price $143.7. A slot market stored for another
 * asset shows no question, no odds, and cannot be picked;
 * it settles as its own asset and the next epoch is
 * created under the new lock. Empty stored source is a
 * legacy market and matches. */
function slotMarketMatchesAsset(sourceId: string, symbol: string): boolean {
  if (!sourceId) return true;
  return assetForSourceId(sourceId) === symbol;
}

function betInputFor(found: FoundBet): BetInput {
  return {
    market_address: found.address.toBase58(),
    market_id: found.marketId,
    // The asset is the source id stored on the market, the
    // authority, never guessed from the market id: a Tier 1d
    // id carries no asset in it.
    asset: found.market.sourceId || assetForMarketId(found.marketId),
    series: labelForMarketId(found.marketId),
    side: found.position.side,
    stake_usdc: Number(found.position.amountYes + found.position.amountNo) / 1000000,
    locked_odds_milli: found.position.lockedOddsMilli > 0 ? found.position.lockedOddsMilli : null,
    threshold_usd: Number(found.market.thresholdMicroUsd) / 1000000,
    close_ts: Number(found.market.closeTs),
  };
}

// Price age for the trust UI, 11 Dec 2026: compact shape, so
// "updated 12s ago" and "updated 4m 05s ago" read like the
// rest of the site.
function formatPriceAge(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m ${String(s % 60).padStart(2, '0')}s`;
}

// Clock labels, 5 Dec 2026: formatTimeLeft used to return a bare
// "18:32" under an hour, which reads as 18 hours 32 minutes, it
// is 18 minutes 32 seconds. The closes line used to show a local
// wall clock with no timezone, so a judge in another timezone
// saw a different time. Both now name the unit and the zone, so
// the countdown and the closes time are one clock, not two.
function formatCloseTime(tsSecs: number): string {
  return new Date(tsSecs * 1000).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
}

function formatCloseDateTime(tsSecs: number): string {
  return new Date(tsSecs * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
}

export default function App() {
  const { connection } = useConnection();
  const { publicKey, sendTransaction, signMessage } = useWallet();
  // Wallet gate, 10 Dec 2026: the gate sits at the place step,
  // not the pick step. Anyone can build a slip without a wallet,
  // and tapping Place bet with no wallet opens this modal.
  const { setVisible: setWalletModalVisible } = useWalletModal();
  // Featured asset, default SOL. No picker in the UI any more,
  // 10 Dec 2026: rows are not tappable, only their Yes and No
  // buttons do anything. The featured asset drives the LIVE
  // line, the loaded market for cash out and claim, and the
  // live odds on its row. The asset class tabs can still move
  // it, SOL for crypto, the top stock for stocks.
  const [asset, setAsset] = useState<string>('SOL');
  // Serious SportyBet layout, 8 Dec 2026: Crypto and Stocks tabs
  // across the top, a market list in the centre, and a sticky
  // bet slip on the right, with Cash Out and My Bets tabs below it.
  const [assetClass, setAssetClass] = useState<'crypto' | 'stocks' | 'memecoins'>(() => new URLSearchParams(window.location.search).get('tab') === 'longtail' ? 'memecoins' : 'stocks');
  // Mobile bottom navigation choice, 11 Dec 2026. The bar mirrors
  // existing views only: Home is the Stocks market list, Long Tail
  // is the memecoins tab, Open Bets is the My Bets slip tab, and
  // Profile is the /profile page or the wallet modal.
  const [bottomChoice, setBottomChoice] = useState<'home' | 'longtail' | 'openbets' | 'profile'>(() => new URLSearchParams(window.location.search).get('tab') === 'longtail' ? 'longtail' : 'home');
  // The slip is one panel now, always visible, so the tabs below
  // it only switch Cash Out and My Bets. One pick on the slip
  // places as a single bet, two or more place as one slip.
  const [slipTab, setSlipTab] = useState<'cashout' | 'mybets'>('cashout');
  const [tierCrypto, setTierCrypto] = useState<TierRow[]>([]);
  const [tierStocks, setTierStocks] = useState<TierRow[]>([]);
  const [tierLoading, setTierLoading] = useState(false);
  const [tierError, setTierError] = useState('');
  const [tierPriceStale, setTierPriceStale] = useState(false);
  const [liveSolPrice, setLiveSolPrice] = useState<LivePrice | null>(null);
  const [liveEthPrice, setLiveEthPrice] = useState<LivePrice | null>(null);
  const [liveBtcPrice, setLiveBtcPrice] = useState<LivePrice | null>(null);
  // Live price of the picked asset. The old three are fetched
  // on their own tick below. A Tier asset takes its live price
  // from its Top 20 row, refreshed on the same 10 second tick
  // as the list, so no extra price fetch is needed per asset.
  const tierRowForAsset = tierCrypto.find((r) => r.symbol === asset)
    ?? tierStocks.find((r) => r.symbol === asset)
    ?? null;
  const tierLivePrice: LivePrice | null = tierRowForAsset && tierRowForAsset.priceUsd !== null
    ? { priceUsd: tierRowForAsset.priceUsd, confUsd: 0, publishTime: new Date(), ageSeconds: 0, source: 'CoinGecko' }
    : null;
  const livePrice = asset === 'BTC' ? liveBtcPrice : asset === 'ETH' ? liveEthPrice : asset === 'SOL' ? liveSolPrice : tierLivePrice;
  // Live price per asset, for multi leg pricing and row odds:
  // the old three from the price tick, a Tier asset from its
  // Top 20 row, refreshed every 10 seconds. Defined up here,
  // before the My multis block that prices legs, so no leg is
  // ever priced with another asset's price. Before this a Tier
  // leg fell through to the SOL price.
  const liveByAsset: Record<string, LivePrice | null> = { SOL: liveSolPrice, ETH: liveEthPrice, BTC: liveBtcPrice };
  for (const row of [...tierCrypto, ...tierStocks]) {
    if (row.priceUsd !== null) {
      liveByAsset[row.symbol] = { priceUsd: row.priceUsd, confUsd: 0, publishTime: new Date(), ageSeconds: 0, source: 'CoinGecko' };
    }
  }
  const [priceError, setPriceError] = useState('');
  const [, setSentiment] = useState<Sentiment | null>(null);
  const [, setSentimentSamples] = useState<SentimentSample[]>(() =>
    loadSentimentSamples(),
  );
  const livePriceRef = useRef<LivePrice | null>(null);
  const [duration, setDuration] = useState(0);
  const [market, setMarket] = useState<ReturnType<typeof decodeMarket> | null>(null);
  // marketError is written by loadMarket but read nowhere now
  // the detail card is gone, 10 Dec 2026, so only the setter
  // is kept and the value is dropped.
  const [, setMarketError] = useState('');
  // Live limits from the config account on chain, read in
  // loadMarket alongside the market. Null until the first
  // read succeeds, or when the config does not exist yet:
  // every cap below falls back to the defaults then, and
  // no side is ever disabled on a missing config.
  const [configLimits, setConfigLimits] = useState<ConfigState | null>(null);
  // Sibling markets for the aggregate exposure cap, fix 3, 5 Dec
  // 2026: the other three durations of this asset, same creator,
  // read in loadMarket alongside the market itself. Missing
  // siblings stay out of the list and count as zero liability,
  // the program still takes their PDAs, so the aggregate the
  // page shows is the aggregate the program reads.
  const [siblingMarkets, setSiblingMarkets] = useState<ReturnType<typeof decodeMarket>[]>([]);
  // Row markets for the market list, real odds fix, 10 Dec 2026:
  // the market account for every row on the current tab, keyed
  // by market address, so each row shows the real threshold and
  // the real odds for its own duration. Keyed by address, not
  // by symbol, 10 Dec 2026: a symbol-keyed map held the market
  // of whichever duration tab was last loaded, so a tap after a
  // tab switch recorded the previous tab's threshold against the
  // new tab's market address. The old preview used the current
  // price as the threshold, so every non-featured row read 1.90x
  // on both sides. A row whose market has not been read yet has
  // no entry here, and rowOdds shows no odds for it, never the
  // preview as if it were real.
  const [rowMarkets, setRowMarkets] = useState<Record<string, ReturnType<typeof decodeMarket>>>({});
  const rowMarketsInFlight = useRef(false);
  // Last ten settled markets, public results, fix 4, 5 Dec 2026:
  // read from the market accounts on chain, previous epochs of
  // the twelve house series plus the Tier 1d series from the
  // daily Top 20 lock, both keeper creators, newest close first.
  // Rows show asset, duration, close time, opening and close
  // price, and the winning side only (12 Dec 2026). Yes/No won
  // links to the settlement transaction on Solana Explorer
  // devnet, the transaction that resolved the market. Only
  // when that signature could not be found does the row fall
  // back to a separate link labelled market account. The API
  // still returns bet counts, stakes and odds for other readers.
  // This is a public list of settled markets only, never
  // personal bet history.
  type SettledMarket = {
    marketId: number;
    address: string;
    asset: string;
    label: string;
    thresholdUsd: number;
    closeTs: number;
    resolvedPriceUsd: number;
    winningSide: number;
    betCount: number | null;
    stakedUsdc: number | null;
    settlementSignature: string | null;
  };
  const [settledMarkets, setSettledMarkets] = useState<SettledMarket[]>([]);
  const [settledError, setSettledError] = useState('');
  const [settledLoaded, setSettledLoaded] = useState(false);
  const settledInFlight = useRef(false);
  // Sibling-only aggregate liabilities for multi slip legs,
  // fix 3, 5 Dec 2026: per asset, the aggregate Yes and No
  // liabilities of the sibling markets of the open leg markets,
  // open and before close only. The multi cash out preview adds
  // the slip's own leg markets on top, exactly as the program
  // sums leg markets plus siblings, so the preview prices from
  // the same aggregate book as the program.
  const [multiSibAggByAsset, setMultiSibAggByAsset] = useState<Record<string, { yes: number; no: number }>>({});
  const [position, setPosition] = useState<ReturnType<typeof decodePosition> | null>(null);
  // My bets, from Supabase through /api/bets, full history, no
  // row limit, newest first. The old stopgap only ever loaded the
  // last 3 markets from the chain, so a bet vanished from the page
  // once the epoch rolled over and its Claim button went dead.
  // Each entry keeps its saved row plus the live market and
  // position from the chain, so Settle and Claim still work per
  // entry. When Supabase has no rows for a wallet yet, the page
  // backfills the last 50 markets from the chain, both keeper
  // creators, and saves them, then refreshes any that already
  // resolved so the profile counts the win and the payout.
  const [myBets, setMyBets] = useState<
    { row: BetRow; market: ReturnType<typeof decodeMarket>; position: ReturnType<typeof decodePosition> }[]
  >([]);
  const myBetsInFlight = useRef(false);
  // My bets filter: All bets, Single bets or Multi bets.
  // Default All, so single bets and multi slips show together.
  const [betsFilter, setBetsFilter] = useState<'all' | 'single' | 'multi'>('all');
  // My bets status filter: All, Active, Won, Lost or Cashed out.
  // Default All, so every status shows. It filters the rows
  // already loaded, no new read, and combines with the type
  // filter above: type AND status.
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'won' | 'lost' | 'cashed_out'>('all');
  // The filter menus are custom, not native <select>s, so they
  // match the Agora theme instead of the phone system menu.
  const [betsFilterOpen, setBetsFilterOpen] = useState(false);
  const [statusFilterOpen, setStatusFilterOpen] = useState(false);
  // The one info panel left, the multi rule on the slip confirm.
  // It opens only from the "i" button on the "Place this slip?"
  // paragraph, which only shows for a multi, so the rule is
  // never shown for a single pick.
  const [openInfo, setOpenInfo] = useState<Set<string>>(new Set());
  const toggleInfo = (key: string) =>
    setOpenInfo((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const infoOpen = (key: string) => openInfo.has(key);
  // True while My bets or My multi bets are loading, so the
  // section can say Loading instead of "No bets yet" while the
  // first load is still running.
  const [myBetsLoading, setMyBetsLoading] = useState(false);
  const [myMultisLoading, setMyMultisLoading] = useState(false);
  // The full repair scan runs once per wallet per page session,
  // not on every 30 second reload, because it reads all eight
  // series. The selected series diff below runs every load.
  const fullBackfillWallet = useRef<string | null>(null);
  // The profile is refreshed every time a stored sign-in is
  // restored, on every load, not only once per wallet per page
  // session. Before this it was refreshed once, so a bet placed
  // before Supabase could record it, or a save that failed,
  // stayed missing from the profile until the next bet or a
  // manual Refresh tap.
  const authRef = useRef<BetAuth | null>(null);
  // The long session token, issued at sign-in, valid 30 days.
  // It is the first proof getAuth tries, so a signed-in wallet
  // never signs again until the token expires.
  const sessionRef = useRef<Session | null>(null);
  // Share codes. A link looks like /bet/ABC123. The code is read
  // from the address, the shared bet is loaded from /api/share
  // with no sign in, and Copy this bet fills the bet card with
  // the same side and stake, at the current odds. There is no
  // referral here: a share code only copies a bet, referred_by
  // is a per-user code given at sign-up, in the registration step.
  // The code can also be pasted into the box below, as a code on
  // its own or as a full link, and the same shared bet loads.
  const [sharedCode, setSharedCode] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const m = window.location.pathname.match(/^\/bet\/([A-Za-z0-9]{6,10})\/?$/);
    return m ? m[1].toUpperCase() : null;
  });
  // /profile is a profile-only page, like /bet/<code> is a shared-bet
  // page. On /profile the profile shows even with no wallet, with
  // the connect prompt. On / the profile stays hidden until a
  // wallet is connected.
  const [isProfilePage] = useState(() => {
    if (typeof window === 'undefined') return false;
    return /^\/profile\/?$/.test(window.location.pathname);
  });
  const [pasteInput, setPasteInput] = useState('');
  const [pasteError, setPasteError] = useState(false);
  const [sharedBet, setSharedBet] = useState<ShareRow | null>(null);
  const [sharedBetMissing, setSharedBetMissing] = useState(false);
  const [copiedShared, setCopiedShared] = useState(false);
  // SportyBet style code load, 11 Dec 2026: a loaded booking code
  // shows live odds now per open leg, finished legs marked with
  // their result, and a live total that is the product of the
  // open legs only. Locked odds stay shown separately. Keyed by
  // market address.
  const [sharedLive, setSharedLive] = useState<Record<string, { odds: number | null; finished: boolean; result: string; livePriceUsd: number | null }>>({});
  const [shareBusy, setShareBusy] = useState(false);
  // Multi bet slip. One slip, several picks, one stake, combined
  // odds multiply, max payout 1000 USDC. Tapping Yes or No on a
  // market adds that pick at the live house odds shown at the
  // time. Tapping the same pick again removes it, tapping the
  // opposite side swaps it. The slip stays while the page switches
  // between times, so picks from different markets collect in it.
  // Odds lock on chain when the slip is placed, not when a pick
  // is added, and the saved slip reads the locked odds back from
  // the chain. A pick whose market closed while the slip was
  // being built is dropped from the slip, with a plain note.
  // One pick on the slip places as a single bet, two or more
  // place as one slip.
  const [slipLegs, setSlipLegs] = useState<SlipLeg[]>([]);
  // Live slip odds, 12 Dec 2026: every slip leg reprices
  // automatically while the slip is being built, loaded code
  // or hand built, no refresh button. Odds lock only when
  // the bet is placed. Keyed by market address plus side.
  const [slipLiveOdds, setSlipLiveOdds] = useState<Record<string, number>>({});
  const [multiStake, setMultiStake] = useState('5');
  const [multiConfirm, setMultiConfirm] = useState(false);
  // Bet confirmation, 7 Dec 2026: after a bet lands, show the
  // confirmation right where the user placed it, so they do not
  // have to scroll to the top to see it worked. The panel also
  // holds the slip section open, so the page does not jump to
  // the bottom when the slip clears.
  const [confirmedMulti, setConfirmedMulti] = useState<{ sig: string; legs: number; stake: number; odds: number; payout: number; lockedPrices?: Array<{ asset: string; priceUsd: number; ageSeconds: number }> } | null>(null);
  const [confirmedSingle, setConfirmedSingle] = useState<{ sig: string; side: number; amount: number; odds: number; payout: number; question: string; lockedPrice?: { asset: string; priceUsd: number; ageSeconds: number } | null } | null>(null);
  // The legs of the multi slip just placed, kept so the shareable
  // slip image can show the placed bets, not only the totals.
  const [confirmedMultiLegs, setConfirmedMultiLegs] = useState<SlipLeg[] | null>(null);
  // Shareable slip image, SportyBet style, browser only. The
  // image is drawn on a canvas in the browser and downloaded or
  // shared from there. It is never uploaded and never saved to
  // Supabase: Supabase only stores the username and the toggle,
  // and the bet and slip records themselves.
  const [usernameInput, setUsernameInput] = useState(() => loadLocalUsername().username);
  const [showUsernameOnSlip, setShowUsernameOnSlip] = useState(() => loadLocalUsername().showUsername);
  const [usernameBusy, setUsernameBusy] = useState(false);
  const [editingUsername, setEditingUsername] = useState(false);
  const [slipImageBusy, setSlipImageBusy] = useState<string | null>(null);
  // Cash out v3, 5 Dec 2026: the age in seconds of the keeper
  // posted CoinGecko price per asset, read from the chain, not
  // from the display price. A fallback display price has age 0
  // always, so it cannot tell a fresh posted price from a stale
  // one. Null or missing means unknown, treated as stale, cash
  // out pauses.
  const [priceAge, setPriceAge] = useState<Record<string, number | null>>({});
  // Trust UI, 11 Dec 2026: keeper posted price and its post time
  // for every Top 20 asset, polled in one batched read, so each
  // market row can show how old its price is. Null means the
  // price could not be read, shown as stale, never as fresh.
  const [postedPrices, setPostedPrices] = useState<Record<string, { priceUsd: number; postedAt: number } | null>>({});
  // Cash out v3, 5 Dec 2026: the slip re-priced at confirm time
  // with fresh CoinGecko prices, one per leg, read from the chain.
  // The preview odds from when legs were added go stale, and the
  // program locks live odds at placement, so a slip that looked
  // placeable at add time can be over 1000x at confirm time.
  // Null means no reprice has run yet for this slip.
  const [slipReprice, setSlipReprice] = useState<{ combined: number; maxStake: number; tooBig: boolean; stale: boolean; aggBlocked: boolean; aggBlockedText: string; staleText: string; siblings: string[] } | null>(null);
  // Max stake auto-adjust note, 7 Dec 2026: set when the reprice
  // brings the stake down because the odds moved.
  const [stakeAdjustedNote, setStakeAdjustedNote] = useState<string | null>(null);
  const [slipRepriceBusy, setSlipRepriceBusy] = useState(false);
  // The slip id of the multi bet just placed, so the save after
  // the transaction lands reads back the same slip account.
  const placedMultiId = useRef<bigint | null>(null);
  // The single bet just placed from the slip, so the save after
  // the transaction lands records the slip pick, not the market
  // shown now, which can be a different market. Set before the
  // transaction runs, cleared by the save.
  const placedSingle = useRef<{ leg: SlipLeg; stake: number } | null>(null);
  // Book Bet: the code made for the current slip, cleared the
  // moment the slip changes, so a shown code is always for the
  // picks on screen now.
  const [bookedShare, setBookedShare] = useState<{ code: string; link: string } | null>(null);
  const [bookBusy, setBookBusy] = useState(false);
  // My multi bets, from Supabase through /api/multi, each with
  // its legs and the live leg markets from the chain, so the
  // slip shows each leg Won or Lost and Claim only when every
  // leg has won. The save after placement is the fast record,
  // and the list API backfills any slip it missed from chain.
  const [myMultis, setMyMultis] = useState<
    { row: MultiBetRow; legs: { leg: MultiBetRow['legs'][number]; market: ReturnType<typeof decodeMarket> | null }[] }[]
  >([]);
  const myMultisInFlight = useRef(false);
  const [multiShareByAddress, setMultiShareByAddress] = useState<Record<string, ShareRow>>({});
  const [multiCashOutConfirm, setMultiCashOutConfirm] = useState<string | null>(null);
  // Confirm state for a single cash out in My Bets, by market
  // address, same pattern as the multi one above. Only one
  // single confirm panel is open at a time.
  const [singleCashOutConfirm, setSingleCashOutConfirm] = useState<string | null>(null);
  // Registration. Connecting a wallet is temporary, signing in
  // registers the wallet: the wallet signs "Sign in to Agora",
  // no password, no email, no gas. The profile holds the wallet's
  // referral code, one per user, given at sign-up, and its totals.
  // The referral code is not a share code, and there is no
  // incentive on it. Signing out clears the sign-in, the wallet
  // stays registered.
  const [signedIn, setSignedIn] = useState<SignedIn | null>(null);
  // True while a profile refresh is in flight, so the profile
  // section can say it is updating instead of showing old
  // totals with no sign anything is happening.
  const [profileLoading, setProfileLoading] = useState(false);
  // The wallet's USDC balance, read from its token account only.
  // Null until the read lands, so the card shows Loading, not a
  // wrong zero, and a failed read never blocks the stats.
  const [walletUsdc, setWalletUsdc] = useState<number | null>(null);
  const [walletUsdcKnown, setWalletUsdcKnown] = useState(false);
  const [referralInput, setReferralInput] = useState('');
  const [accountBusy, setAccountBusy] = useState(false);
  const [cashOutConfirm, setCashOutConfirm] = useState(false);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [slipFull, setSlipFull] = useState(false);
  const nowSecs = useNowSecs();
  const loadInFlightAddr = useRef<string | null>(null);

  // Lock index of the picked asset in the day's combined Top
  // 20, crypto 0 to 19 then stocks 20 to 39, read from the lock
  // lists at run time. The old three need no index: their series
  // are fixed. A Tier asset without an index yet, lock still
  // loading, has no series until the lock lands.
  const tierIndex = useMemo(() => {
    const ci = tierCrypto.findIndex((r) => r.symbol === asset);
    if (ci >= 0) return ci;
    const si = tierStocks.findIndex((r) => r.symbol === asset);
    if (si >= 0) return 20 + si;
    return undefined;
  }, [asset, tierCrypto, tierStocks]);
  const assetSeries = seriesForAsset(asset, tierIndex);
  const series = assetSeries[duration] ?? assetSeries[0] ?? SERIES[duration];
  const seriesClose = closeTsFor(series, nowSecs);
  const previewThreshold = livePrice ? roundThresholdUsd(livePrice.priceUsd, asset) : null;

  // marketId is a bigint that only changes when the epoch
  // rolls, so the market address below is stable for the whole epoch.
  // Before this, the address was rebuilt every second from nowSecs,
  // which rebuilt loadMarket every second, which fired a fresh RPC
  // read every second and flooded the public RPC into rate limiting.
  const marketId = marketIdFor(series, nowSecs);
  const marketAddress = useMemo(() => {
    try {
      return marketPda(KEEPER_CREATOR, marketId)[0];
    } catch {
      return null;
    }
  }, [marketId]);

  // Selection changed, 8 Dec 2026: drop the loaded market
  // before paint, so the page never shows the previous asset's
  // market under the new asset, not even for one frame. Before
  // this, tapping BTC while the NVDA market was loaded kept the
  // NVDA threshold on screen with the BTC live price, and the
  // LIVE line showed +35879% (47665 vs 132.48). The new market
  // loads right after, the preview covers the gap.
  useLayoutEffect(() => {
    setMarket(null);
    setSiblingMarkets([]);
    setPosition(null);
    setMarketError('');
  }, [marketAddress]);

  const loadMarket = useCallback(async () => {
    if (!marketAddress) return;
    const addr = marketAddress;
    // Same market already loading: skip the duplicate. A load
    // for a different market is allowed to run alongside, its
    // completion is checked below, so switching assets never
    // leaves the new load dropped while the old one installs
    // a stale market, which the old boolean guard did.
    if (loadInFlightAddr.current === addr.toBase58()) return;
    loadInFlightAddr.current = addr.toBase58();
    const stillCurrent = () => loadInFlightAddr.current === addr.toBase58();
    try {
      // One batched read for the whole refresh, 12 Dec 2026,
      // Vercel CPU cut: market, config, the sibling durations
      // and the wallet position in a single getMultipleAccounts
      // call through /api/rpc. This used to be up to six
      // separate calls every 10 seconds, about 2,160 an hour
      // from one open tab, and /api/rpc was the top CPU
      // consumer on Vercel. Sibling PDAs derive under the
      // keeper creator, the same creator this market address
      // itself derives under, so they are known before the
      // market is decoded. A Tier market has no siblings, the
      // list is simply shorter. Nothing on screen changes:
      // same accounts, same decode, same guards below.
      const nowSecsLoad = Math.floor(Date.now() / 1000);
      const sibAddrs = siblingMarketPdas(KEEPER_CREATOR, Number(marketId), nowSecsLoad);
      const posAddr = publicKey ? positionPda(marketAddress, publicKey)[0] : null;
      const batchAddrs = [
        marketAddress,
        configPda()[0],
        ...sibAddrs,
        ...(posAddr ? [posAddr] : []),
      ];
      let batch: ({ data: Uint8Array } | null)[];
      try {
        batch = await fetchAccountsBatched(batchAddrs);
      } catch (e) {
        if (!stillCurrent()) return;
        const reason = e instanceof Error ? e.message : 'unknown error';
        console.error('[Agora] market load failed', marketAddress.toBase58(), reason);
        setMarket(null);
        setMarketError(`Could not load this market. Trying again.`);
        return;
      }
      const info = batch[0] ?? null;
      if (!info) {
        if (!stillCurrent()) return;
        setMarket(null);
        setSiblingMarkets([]);
        setMarketError('This market opens soon, pick another time or wait a moment.');
        return;
      }
      let decoded: ReturnType<typeof decodeMarket>;
      try {
        decoded = decodeMarket(marketAddress, info.data);
      } catch (e) {
        if (!stillCurrent()) return;
        const reason = e instanceof Error ? e.message : 'unknown error';
        console.error('[Agora] market decode failed', marketAddress.toBase58(), reason);
        setMarket(null);
        setMarketError(`Could not read this market. Trying again.`);
        return;
      }
      if (!stillCurrent()) return;
      // Slot identity guard, 12 Dec 2026: after a lock
      // reorder the slot market can belong to another asset
      // (SPCX/CRCL swap). Never show its threshold under
      // this asset or let a bet land on it from here.
      if (!slotMarketMatchesAsset(decoded.sourceId, series.asset)) {
        setMarket(null);
        setSiblingMarkets([]);
        setPosition(null);
        setMarketError(`${series.asset} market opens next round.`);
        return;
      }
      setMarketError('');
      setMarket(decoded);
      // Live limits from the config account, read in the same
      // batch above. Best effort: a missing or unreadable
      // config keeps the last config, or null, and the caps
      // below fall back to the defaults.
      const cfgInfo = batch[1] ?? null;
      if (cfgInfo) {
        const cfg = decodeConfig(cfgInfo.data);
        if (cfg) setConfigLimits(cfg);
      }
      // Sibling markets for the aggregate book, fix 3, 5 Dec
      // 2026: the other three durations of this asset, same
      // creator as this market. A sibling that does not exist
      // yet is skipped here and counts as zero, the program
      // still takes its PDA. Program exact, 12 Dec 2026: the
      // program has no Tier siblings, so a Tier bet passes no
      // sibling accounts on chain and its aggregate book is
      // the leg markets only. Same siblings as the
      // transaction now, nothing more. They arrive in the
      // same batched read as the market itself.
      const sibs: ReturnType<typeof decodeMarket>[] = [];
      sibAddrs.forEach((sibAddr, i) => {
        const sibInfo = batch[2 + i] ?? null;
        if (!sibInfo) return;
        try {
          sibs.push(decodeMarket(sibAddr, sibInfo.data));
        } catch {
          // Unreadable sibling counts as zero.
        }
      });
      if (!stillCurrent()) return;
      setSiblingMarkets(sibs);
      setCashOutConfirm(false);
      if (posAddr) {
        const posInfo = batch[2 + sibAddrs.length] ?? null;
        try {
          setPosition(posInfo ? decodePosition(posInfo.data) : null);
        } catch {
          if (stillCurrent()) setPosition(null);
        }
      }
    } finally {
      if (loadInFlightAddr.current === addr.toBase58()) loadInFlightAddr.current = null;
    }
  }, [marketAddress, marketId, publicKey, series.asset]);

  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const [sol, eth, btc] = await Promise.all([
          fetchLivePrice('SOL', connection),
          fetchLiveEthPrice(connection),
          fetchLiveBtcPrice(connection),
        ]);
        if (stop) return;
        if (sol) setLiveSolPrice(sol);
        if (eth) setLiveEthPrice(eth);
        if (btc) setLiveBtcPrice(btc);
        if (sol || eth || btc) {
          setPriceError('');
        } else {
          setPriceError('Live price is unavailable right now. Trying again.');
        }
      } catch {
        if (!stop) setPriceError('Live price is unavailable right now. Trying again.');
      }
    };
    tick();
    const t = pollWhileVisible(tick, 10_000);
    return () => {
      stop = true;
      t();
    };
  }, [connection]);
  // Tier 1 list, 8 Dec 2026: top 20 crypto and top 20 stocks
  // from CoinGecko, through /api/coingecko, so the key stays
  // server side. All 40 are on chain as 1d markets, SOL, ETH
  // and BTC on their old series plus a 1d market each, the rest
  // on a Tier 1d series each, so every row shows live odds and
  // is pickable, never a faked market.
  // Daily lock: the Top 20 membership is locked once per
  // Africa/Lagos calendar day in localStorage, in the
  // coingecko lib. This effect fetches on every load and
  // every 10s tick, but the lib only refetches the
  // membership on a new Lagos day. Prices for the
  // locked members are fetched fresh on every tick.
  useEffect(() => {
    let stop = false;
    let running = false;
    const load = async (): Promise<boolean> => {
      if (assetClass === 'memecoins' || running) return true;
      running = true;
      setTierLoading(true);
      try {
        const rows = assetClass === 'crypto' ? await fetchTopCrypto() : await fetchTopStocks();
        if (stop) return true;
        if (assetClass === 'crypto') setTierCrypto(rows);
        else setTierStocks(rows);
        const stale = rows.some((r) => r.priceStale);
        setTierPriceStale(stale);
        if (rows.length === 0) {
          setTierError(assetClass === 'crypto'
            ? 'Crypto markets are unavailable right now. Trying again.'
            : 'Stock markets are unavailable right now. Trying again.');
          return false;
        }
        setTierError('');
        return !stale;
      } catch {
        if (!stop) setTierError('Markets are unavailable right now. Trying again.');
        return false;
      } finally {
        running = false;
        if (!stop) setTierLoading(false);
      }
    };
    // First load after the Supabase switch could land on a cold
    // Edge Function and show last known prices until the next
    // 10 second poll, or a manual reload. Retry quickly at
    // first load instead, then settle into the normal poll.
    void (async () => {
      for (const delayMs of [0, 1_500, 3_000, 5_000]) {
        if (stop) return;
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (stop || await load()) return;
      }
    })();
    const timer = pollWhileVisible(() => { void load(); }, 10_000);
    return () => {
      stop = true;
      timer();
    };
  }, [assetClass]);

  // A stock picked on the Stocks tab must not stay selected
  // under Top 20 crypto, and a crypto asset must not stay
  // selected under Top 20 stocks, 8 Dec 2026. Before this, a
  // stock market (NVDA) could sit under the crypto heading
  // with its question in the line below it. Switching tabs
  // moves the pick to the first asset of the new class, SOL
  // for crypto, the top stock once its list has loaded.
  useEffect(() => {
    if (assetClass === 'crypto') {
      if (tierStocks.some((r) => r.symbol === asset)) setAsset('SOL');
    } else if (assetClass === 'stocks' && tierStocks.length > 0) {
      if (!tierStocks.some((r) => r.symbol === asset)) setAsset(tierStocks[0].symbol);
    }
  }, [assetClass, asset, tierCrypto, tierStocks]);

  // Cash out v3, 5 Dec 2026: poll the keeper posted price age
  // for the assets that have an open cash out, every 10 seconds,
  // same cadence as the live price tick. Only assets with an open
  // single position or an open multi leg are read, so the page
  // does not spend RPC reads when nothing can be cashed out.
  // An age over 300 seconds, or an unreadable price, pauses the
  // cash out, it never shows a stale figure.
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      const assets = new Set<string>();
      if (position && market && market.status === 0 && !position.claimed && position.lockedOddsMilli > 0) {
        assets.add(assetForSourceId(market.sourceId));
      }
      for (const m of myMultis) {
        if (m.row.status !== 'open') continue;
        for (const l of m.row.legs) assets.add(l.asset ?? 'SOL');
      }
      if (assets.size === 0) {
        if (!stop) setPriceAge({});
        return;
      }
      const entries = await Promise.all(
        [...assets].map(async (a) => {
          const age = await fetchPostedPriceAge(a, connection);
          return [a, age] as const;
        }),
      );
      if (stop) return;
      setPriceAge(Object.fromEntries(entries));
    };
    tick();
    const t = pollWhileVisible(tick, 10_000);
    return () => {
      stop = true;
      t();
    };
  }, [connection, position, market, myMultis]);

  // Trust UI, 11 Dec 2026: poll the keeper posted price for
  // every Top 20 asset, one batched account read, so every
  // market row shows a live price age. The age itself is worked
  // out at render from postedAt and the ticking clock, so it
  // counts up every second between polls, and a 30 second poll
  // is plenty next to the keeper posting every minute. Same
  // endpoint fallback as the row markets read: the /api/rpc
  // proxy allows getMultipleAccounts since 12 Dec 2026, so
  // the batched read lands there first, public devnet second.
  // A failed poll keeps the last known prices, the ages just
  // keep counting up, which is the honest number anyway.
  useEffect(() => {
    const symbols = [...new Set([
      'SOL', 'ETH', 'BTC',
      ...tierCrypto.map((r) => r.symbol),
      ...tierStocks.map((r) => r.symbol),
      // Leg assets from yesterday's lock can drop out of
      // today's Top 20 while the slip is still open (AVAX,
      // 12 Dec 2026). Their cash out prices from the posted
      // on-chain price, so poll those accounts too.
      ...myMultis.flatMap((m) => m.row.legs.map((l) => l.asset ?? 'SOL')),
      ...myBets.map((b) => assetForSourceId(b.market.sourceId)),
    ])];
    let stop = false;
    const tick = async () => {
      for (const url of RPC_ENDPOINTS) {
        try {
          const prices = await Promise.race([
            fetchPostedPrices(symbols, makeConnection(url)),
            new Promise<never>((_resolve, reject) =>
              setTimeout(() => reject(new Error('request timed out')), 8_000),
            ),
          ]);
          if (Object.values(prices).some((p) => p !== null)) {
            if (!stop) setPostedPrices(prices);
            return;
          }
        } catch {
          // Try the next endpoint.
        }
      }
    };
    tick();
    const t = pollWhileVisible(tick, 30_000);
    return () => {
      stop = true;
      t();
    };
  }, [tierCrypto, tierStocks, myMultis, myBets]);

  useEffect(() => {
    livePriceRef.current = livePrice;
  }, [livePrice]);

  useEffect(() => {
    // Market sentiment, per timeframe, not a static card.
    // Every Fear and Greed fetch records a sample with the live SOL
    // price at that moment. Samples are still recorded, but they no
    // longer move the preview odds: the on chain program takes no
    // sentiment input, so the program is the authority.
    // Each feed has its own interval, approved 4 Dec 2026: Fear
    // and Greed every 2 hours, global metrics every 1 hour,
    // community trending every 30 minutes. Live SOL price stays
    // every 10 seconds in its own effect, untouched.
    let stop = false;
    const emptySentiment: Sentiment = { fearGreed: null, globalMetrics: null, trending: null };
    const tickFearGreed = async () => {
      try {
        const fearGreed = await fetchFearGreedCached();
        if (stop) return;
        setSentiment((prev) => ({ ...(prev ?? emptySentiment), fearGreed }));
        if (fearGreed) {
          setSentimentSamples(
            recordSentimentSample(fearGreed, livePriceRef.current?.priceUsd ?? null),
          );
        }
      } catch {
        if (!stop) setSentiment((prev) => ({ ...(prev ?? emptySentiment), fearGreed: null }));
      }
    };
    const tickGlobal = async () => {
      try {
        const globalMetrics = await fetchGlobalMetricsCached();
        if (stop) return;
        setSentiment((prev) => ({ ...(prev ?? emptySentiment), globalMetrics }));
      } catch {
        if (!stop) setSentiment((prev) => ({ ...(prev ?? emptySentiment), globalMetrics: null }));
      }
    };
    const tickTrending = async () => {
      try {
        const trending = await fetchTrendingCached();
        if (stop) return;
        setSentiment((prev) => ({ ...(prev ?? emptySentiment), trending }));
      } catch {
        if (!stop) setSentiment((prev) => ({ ...(prev ?? emptySentiment), trending: null }));
      }
    };
    tickFearGreed();
    tickGlobal();
    tickTrending();
    seedSentimentHistory()
      .then((seeded) => {
        if (!stop) setSentimentSamples(seeded);
      })
      .catch(() => {});
    const tFearGreed = pollWhileVisible(tickFearGreed, 2 * 60 * 60_000);
    const tGlobal = pollWhileVisible(tickGlobal, 60 * 60_000);
    const tTrending = pollWhileVisible(tickTrending, 30 * 60_000);
    return () => {
      stop = true;
      tFearGreed();
      tGlobal();
      tTrending();
    };
  }, []);

  // The session token first, a fresh signature only when there
  // is no token. A signed-in wallet sends the token, valid 30
  // days, kept in localStorage, so there is no 9 minute re-sign
  // and no per tab re-sign. A wallet that has never signed in
  // signs once, as before, so My bets still works for it.
  const getAuth = useCallback(async (): Promise<ServerAuth | null> => {
    if (!publicKey) return null;
    const session = sessionRef.current;
    if (session && session.wallet === publicKey.toBase58()) {
      if (new Date(session.expires_at).getTime() > Date.now()) {
        return { wallet: session.wallet, token: session.token };
      }
      sessionRef.current = null;
    }
    const nowSecs = Math.floor(Date.now() / 1000);
    if (authRef.current) {
      const signedAt = Number(authRef.current.message.split('\n')[2]?.replace('Time: ', ''));
      if (Number.isFinite(signedAt) && nowSecs - signedAt < 540) return authRef.current;
    }
    const auth = await signAuth(publicKey, signMessage);
    if (auth) authRef.current = auth;
    return auth;
  }, [publicKey, signMessage]);

  // Restore a sign-in from localStorage, while the token is
  // still valid, up to 30 days. A stored sign-in for another
  // wallet is ignored. The profile is refreshed on every
  // restore, with the token, so the totals are never stale on
  // load. The wallet USDC balance is read here too, from the
  // token account only, and it never blocks the stats: a slow
  // or failed balance read leaves the stats alone.
  useEffect(() => {
    if (!publicKey) {
      setSignedIn(null);
      sessionRef.current = null;
      setWalletUsdc(null);
      setWalletUsdcKnown(false);
      return;
    }
    const stored = storedSignIn(publicKey.toBase58());
    if (stored) {
      setSignedIn(stored);
      sessionRef.current = stored.session;
      void refreshProfile();
    } else {
      setSignedIn(null);
      sessionRef.current = null;
    }
    let cancelled = false;
    setWalletUsdcKnown(false);
    // Retry until a balance lands, then keep it fresh on the
    // same 30 second rhythm as My bets. One read on connect
    // used to decide the card forever: a stalled or failed
    // read in a wallet in-app browser left a dash on a wallet
    // holding real USDC, 12 Dec 2026.
    const readBalance = async () => {
      const balance = await fetchWalletUsdcBalance(connection, publicKey);
      if (cancelled) return;
      if (balance !== null) setWalletUsdc(balance);
      setWalletUsdcKnown(true);
    };
    void readBalance();
    const t = pollWhileVisible(() => void readBalance(), 30_000);
    return () => {
      cancelled = true;
      t();
    };
  }, [publicKey]);

  // Username from the profile, when the server has one: it
  // overrides the device copy, so a name set on another device
  // shows here too. A profile with no username keeps the device
  // copy, so a name saved before Supabase is set up is not lost.
  useEffect(() => {
    if (!signedIn) return;
    if (signedIn.profile.username) {
      setUsernameInput(signedIn.profile.username);
      saveLocalUsername(signedIn.profile.username, signedIn.profile.show_username_on_slip);
    }
    setShowUsernameOnSlip(signedIn.profile.show_username_on_slip);
  }, [signedIn]);

  // Sign in to Agora, or sign up on first sign-in. The referral
  // code box is optional, and only counts on a first sign-up.
  async function signInNow(): Promise<void> {
    if (!publicKey) {
      setNotice('Connect a wallet first.');
      return;
    }
    // Sign-in always signs fresh: the signature is the proof
    // at sign-in, and the server issues the 30 day token for it.
    const auth = await signAuth(publicKey, signMessage);
    if (!auth) {
      setNotice('Connect a wallet first.');
      return;
    }
    setAccountBusy(true);
    try {
      const done = await signInToAgora(auth, referralInput || undefined);
      if (done) {
        setSignedIn(done);
        sessionRef.current = done.session;
        setReferralInput('');
        setNotice('Signed in to Agora.');
      } else {
        setNotice('Could not sign in, try again.');
      }
    } finally {
      setAccountBusy(false);
    }
  }

  // Refresh the profile from the server, with totals counted
  // fresh from the bets table.
  async function refreshProfile(): Promise<void> {
    if (!publicKey) return;
    setProfileLoading(true);
    try {
      const session = sessionRef.current;
      if (session && session.wallet === publicKey.toBase58()) {
        const done = await fetchProfile(session);
        if (done) {
          setSignedIn(done);
          sessionRef.current = done.session;
        } else {
          // The token expired or was revoked, sign in again.
          setSignedIn(null);
          sessionRef.current = null;
        }
        return;
      }
      const auth = await getAuth();
      if (!auth) return;
      const done = await fetchProfile(auth);
      if (done) {
        setSignedIn(done);
        sessionRef.current = done.session;
      }
    } finally {
      setProfileLoading(false);
    }
  }

  async function signOutNow(): Promise<void> {
    await clearSignIn(sessionRef.current);
    sessionRef.current = null;
    authRef.current = null;
    setSignedIn(null);
    setNotice('Signed out.');
  }

  // Load My bets from Supabase, then enrich each saved row with
  // the live market and position from the chain, so the Settle and
  // Claim buttons know the real status. Rows that are already
  // settled and claimed need no chain read, the saved row is
  // enough. The backfill diffs the chain against the saved rows
  // on every load, all eight series once per page session and the
  // selected series every load, and records any bet it finds
  // missing, so a bet placed before Supabase could record it, or
  // a save that failed, is repaired on the next load instead of
  // staying missing from the profile forever.
  const loadMyBets = useCallback(async () => {
    if (!publicKey) {
      setMyBets([]);
      return;
    }
    // Wait out a load already running instead of dropping this
    // reload: the reload after placing a bet must read after
    // the record save, not be skipped because a poll was first.
    for (let waited = 0; myBetsInFlight.current && waited < 80; waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (myBetsInFlight.current) return;
    myBetsInFlight.current = true;
    setMyBetsLoading(true);
    const conn = makeConnection();
    try {
      // Enrich saved rows with the live market and position.
      // Settled and claimed rows need no chain read.
      const enrichRows = async (rowsToEnrich: BetRow[]): Promise<{ row: BetRow; market: ReturnType<typeof decodeMarket>; position: ReturnType<typeof decodePosition> }[]> => {
      // Enrich every saved row with the live market and position.
      // Settled and claimed rows need no chain read.
      const enriched: { row: BetRow; market: ReturnType<typeof decodeMarket>; position: ReturnType<typeof decodePosition> }[] = [];
      // Markets and positions in batched reads, not two
      // sequential reads per row: a wallet with many saved
      // bets waited on every read in turn before My bets
      // showed anything, 12 Dec 2026.
      const rowAddrs = rowsToEnrich.map((row) => new PublicKey(row.market_address));
      const rowPosAddrs = rowAddrs.map((addr) => positionPda(addr, publicKey)[0]);
      const [marketInfos, positionInfos] = await Promise.all([
        fetchAccountsChunked(rowAddrs),
        fetchAccountsChunked(rowPosAddrs),
      ]);
      for (let rowIndex = 0; rowIndex < rowsToEnrich.length; rowIndex += 1) {
        const row = rowsToEnrich[rowIndex];
        const addr = rowAddrs[rowIndex];
        let decoded: ReturnType<typeof decodeMarket> | null = null;
        let pos: ReturnType<typeof decodePosition> | null = null;
        try {
          const info = marketInfos[rowIndex];
          if (info) decoded = decodeMarket(addr, info.data);
        } catch {
          decoded = null;
        }
        try {
          const posInfo = positionInfos[rowIndex];
          if (posInfo) pos = decodePosition(posInfo.data);
        } catch {
          pos = null;
        }
        if (!decoded || !pos) {
          // The chain read failed for this bet. Show the saved
          // row anyway, with the saved result, rather than
          // dropping the bet from the list. Settle and Claim
          // still work from the saved address.
          const stubMarket = {
            address: addr,
            creator: KEEPER_CREATOR,
            question: `Will ${row.asset ?? 'SOL'} close above ${formatThresholdUsd(row.asset ?? 'SOL', row.threshold_usd)} in ${row.series}?`,
            thresholdMicroUsd: BigInt(Math.round(row.threshold_usd * 1000000)),
            sourceId: sourceIdForAsset(row.asset ?? 'SOL'),
            closeTs: BigInt(row.close_ts),
            settleDeadline: BigInt(row.close_ts + 600),
            graceDeadline: BigInt(row.close_ts + 7 * 24 * 3600),
            totalYes: 0n,
            totalNo: 0n,
            status: row.status === 'open' || row.status === 'cashed_out' ? 0 : row.status === 'cancelled' ? 2 : 1,
            winningSide: row.status === 'won' ? row.side : row.side === SIDE_YES ? SIDE_NO : SIDE_YES,
            resolvedPriceMicroUsd: BigInt(Math.round(row.threshold_usd * 1000000)),
            resolvedAt: BigInt(row.close_ts),
            yesLiability: 0n,
            noLiability: 0n,
            sigmaBps: 0,
          };
          const stakeBase = BigInt(Math.round(row.stake_usdc * 1000000));
          const stubPosition = {
            market: addr,
            bettor: publicKey,
            side: row.side,
            claimed: row.claimed,
            amountYes: row.side === SIDE_YES ? stakeBase : 0n,
            amountNo: row.side === SIDE_NO ? stakeBase : 0n,
            lockedOddsMilli: row.locked_odds_milli ?? 0,
          };
          enriched.push({ row, market: stubMarket, position: stubPosition });
          continue;
        }
        enriched.push({ row, market: decoded, position: pos });
      }
      return enriched;
      };
      const auth = await getAuth();
      let rows: BetRow[] | null = auth ? await fetchMyBets(auth) : null;
      if (rows !== null) {
        // Show the saved bets right away, before the slow
        // backfill scan below, so My bets loads on its own
        // in seconds instead of only once the scan finishes.
        const enriched = await enrichRows(rows);
        setMyBets(enriched);
        // Saved bets are on screen. The repair scan below is
        // background work, it must not keep the section on
        // Loading while it runs.
        setMyBetsLoading(false);
        // Refresh saved rows that are still open. Before this,
        // only a bet found missing by the backfill below was
        // ever refreshed, so a bet recorded as open stayed open
        // in Supabase forever, even after its market resolved
        // and the bettor claimed it on chain. That is why the
        // profile showed 8 bets, 1 won, 0 lost, 53 staked, 20
        // won on 5 Dec 2026, when the chain truth was 4 won,
        // 2 lost, 1 cashed out, 41.96 won: only the row that
        // was filled in by hand as claimed was ever counted as
        // a win. A row whose market is still open and whose
        // position is unclaimed is skipped, it has no result
        // yet. A row whose market is still open but whose
        // position is claimed was cashed out, record that with
        // no amount, the amount is not on chain. A row whose
        // market resolved or cancelled is refreshed from the
        // chain, which sets won, lost, claimed or refunded
        // with the payout, and a lost bet with a claimed
        // position is a cash out, not a loss, see api/bets.ts.
        if (auth) {
          let refreshedAny = false;
          for (const item of enriched) {
            if (item.row.status !== 'open') continue;
            if (item.market.status === 0 && !item.position.claimed) continue;
            const addr = item.market.address.toBase58();
            const [posAddr] = positionPda(item.market.address, publicKey);
            try {
              if (item.market.status === 0) {
                const done = await recordCashOut(
                  auth,
                  {
                    market_address: addr,
                    market_id: item.row.market_id,
                    asset: item.row.asset ?? 'SOL',
                    series: item.row.series,
                    side: item.row.side,
                    stake_usdc: item.row.stake_usdc,
                    locked_odds_milli: item.row.locked_odds_milli,
                    threshold_usd: item.row.threshold_usd,
                    close_ts: item.row.close_ts,
                  },
                  null,
                  undefined,
                  posAddr.toBase58(),
                );
                if (done) refreshedAny = true;
              } else {
                await refreshMarketInSupabase(auth, addr, posAddr.toBase58());
                refreshedAny = true;
              }
            } catch (e) {
              console.error('[Agora] saved bet refresh failed', addr, e instanceof Error ? e.message : 'unknown error');
            }
          }
          if (refreshedAny) {
            const fresh = await fetchMyBets(auth);
            if (fresh) setMyBets(await enrichRows(fresh));
          }
        }
      }
      // Backfill, every load, not only when Supabase has zero rows.
      // Before this, the backfill only ran when rows.length was 0,
      // so once any one bet was saved the older bets were never
      // repaired, and a bet placed before Supabase could record it
      // stayed missing from the profile forever. Now the page diffs
      // the chain against the saved rows on every load and records
      // any bet it finds missing, so a failed save is retried on
      // the next load instead of being lost silently.
      // The full repair runs once per wallet per page session: all
      // twelve series, both creators, last 50 markets each. Every
      // load after that diffs only the
      // selected series, last 10 markets, both creators, which is
      // cheap because the reads are cached.
      // A bet found on chain but missing from Supabase is recorded
      // with its position as proof, exactly like a bet that just
      // landed, so the server still checks chain truth first.
      if (auth) {
        const savedAddrs = new Set((rows ?? []).map((r) => r.market_address));
        const savedByAddr = new Map((rows ?? []).map((r) => [r.market_address, r]));
        let scanned: FoundBet[] = [];
        if (fullBackfillWallet.current !== publicKey.toBase58()) {
          fullBackfillWallet.current = publicKey.toBase58();
          for (const def of ALL_SERIES) {
            const found = await scanSeriesBets(conn, publicKey, def, 50);
            scanned.push(...found);
          }
          // Tier series, 8 Dec 2026: all four durations per Top
          // 20 member that is not SOL, ETH or BTC, from the lock
          // lists at run time, never a fixed list. Depth is by
          // duration, not by epoch count alone: 30m and 1h go 2
          // epochs back, 4h goes 1, 1d goes 3, so the scan covers
          // roughly the last day without reading hundreds of
          // dead 30m epochs. The per load diff below covers the
          // selected series on every load after this.
          const tierDefs = [
            ...tierCrypto.map((r, i) => ({ series: tierSeriesForIndex(i, r.symbol), asset: r.symbol })),
            ...tierStocks.map((r, i) => ({ series: tierSeriesForIndex(20 + i, r.symbol), asset: r.symbol })),
          ].filter((d) => d.asset !== 'SOL' && d.asset !== 'ETH' && d.asset !== 'BTC');
          const tierDepth: Record<string, number> = { '30m': 2, '1h': 2, '4h': 1, '1d': 3 };
          for (const { series: defs } of tierDefs) {
            for (const def of defs) {
              const found = await scanSeriesBets(conn, publicKey, def, tierDepth[def.label] ?? 1);
              scanned.push(...found);
            }
          }
        } else {
          scanned = await scanSeriesBets(conn, publicKey, { label: series.label, seconds: series.seconds, baseId: series.baseId }, 10);
        }
        let added = false;
        for (const found of scanned) {
          const addr = found.address.toBase58();
          if (!savedAddrs.has(addr)) {
            const savedRow = await recordBet(auth, betInputFor(found), undefined, found.positionAddress.toBase58());
            if (savedRow) {
              savedAddrs.add(addr);
              savedByAddr.set(addr, savedRow);
              added = true;
              // A bet recorded here is saved as open, even when
              // its market already resolved long ago, and the
              // keeper only refreshes markets it settles itself,
              // so nothing would ever mark it won or claimed and
              // the profile would count the stake but never the
              // win or the payout. Refresh it right away, with
              // this wallet's position as proof, so a claimed win
              // lands as claimed with its payout. The server
              // refresh skips cashed out rows and never moves a
              // claimed bet back, so this is safe to repeat.
              if (found.market.status !== 0) {
                await refreshMarketInSupabase(auth, addr, found.positionAddress.toBase58());
              }
            } else {
              // A failed save is not silent any more. It stays
              // missing, so the diff on the next load retries it.
              console.error('[Agora] backfill record failed', addr);
            }
          }
          // A bet already claimed on an open market was cashed
          // out. The cash out amount is not on chain, only the
          // fact of it, so only the status is recorded here, with
          // no amount. A cash out recorded live keeps its amount.
          const savedRow = savedByAddr.get(addr);
          if (
            found.market.status === 0 &&
            found.position.claimed &&
            savedRow &&
            savedRow.status !== 'cashed_out'
          ) {
            const done = await recordCashOut(auth, betInputFor(found), null, undefined, found.positionAddress.toBase58());
            if (done) {
              savedByAddr.set(addr, done);
              added = true;
            } else {
              console.error('[Agora] backfill cash out record failed', addr);
            }
          }
        }
        if (added) {
          const fresh = await fetchMyBets(auth);
          if (fresh) setMyBets(await enrichRows(fresh));
        }
      }
      if (rows === null) {
        // Supabase is not reachable, or this wallet cannot sign.
        // Fall back to the chain, last 50 markets in this series,
        // both creators, and save what is found, not just display
        // it: before this the fallback never called recordBet, so
        // a bet shown here was never saved, and the next load
        // showed it missing again. A save that fails here is
        // retried by the diff on the next load, once Supabase
        // answers again.
        const scanned = await scanSeriesBets(conn, publicKey, { label: series.label, seconds: series.seconds, baseId: series.baseId }, 50);
        if (auth) {
          for (const item of scanned) {
            const savedRow = await recordBet(auth, betInputFor(item), undefined, item.positionAddress.toBase58());
            if (!savedRow) console.error('[Agora] fallback record failed', item.address.toBase58());
            if (item.market.status === 0 && item.position.claimed) {
              await recordCashOut(auth, betInputFor(item), null, undefined, item.positionAddress.toBase58());
            }
            if (item.market.status !== 0) {
              await refreshMarketInSupabase(auth, item.address.toBase58(), item.positionAddress.toBase58());
            }
          }
        }
        const found: { row: BetRow; market: ReturnType<typeof decodeMarket>; position: ReturnType<typeof decodePosition> }[] = scanned.map((item) => {
          const stake = Number(item.position.amountYes + item.position.amountNo) / 1000000;
          return {
            row: {
              id: `chain-${item.address.toBase58()}`,
              wallet_address: publicKey.toBase58(),
              market_address: item.address.toBase58(),
              market_id: item.marketId,
              series: series.label,
              // Every market scanned now is house odds, mode 1.
              // Parimutuel markets are not scanned any more.
              mode: 1,
              side: item.position.side,
              stake_usdc: stake,
              locked_odds_milli: item.position.lockedOddsMilli > 0 ? item.position.lockedOddsMilli : null,
              threshold_usd: Number(item.market.thresholdMicroUsd) / 1000000,
              close_ts: Number(item.market.closeTs),
              status: item.market.status === 0 && item.position.claimed
                ? 'cashed_out'
                : item.market.status === 1
                  ? (item.market.winningSide === item.position.side ? 'won' : 'lost')
                  : item.market.status === 2 ? 'cancelled' : 'open',
              payout_usdc: null,
              cashout_usdc: null,
              claimed: item.position.claimed,
              created_at: new Date(Number(item.market.closeTs) * 1000).toISOString(),
              updated_at: new Date(Number(item.market.closeTs) * 1000).toISOString(),
            },
            market: item.market,
            position: item.position,
          };
        });
        setMyBets(found);
        return;
      }
    } finally {
      myBetsInFlight.current = false;
      setMyBetsLoading(false);
    }
  }, [getAuth, marketId, publicKey, series.label]);

  useEffect(() => {
    loadMarket();
    const t = pollWhileVisible(loadMarket, 10_000);
    return () => t();
  }, [loadMarket]);

  // Last ten settled markets, fix 4, 5 Dec 2026, server side
  // since 6 Dec 2026: the browser used to read the previous
  // three epochs of the twelve house series itself, 72 market
  // accounts one read each, and the list stayed empty in real
  // browsers. The scan now runs in /api/settled, batched Helius
  // calls for the twelve house series plus the Tier 1d series
  // from the daily Top 20 lock, and the browser makes one fetch. Refreshes
  // every 60 seconds, not every 10 like the live market,
  // because settled results do not move between closes. A
  // failure leaves the previous list on screen instead of
  // hiding it, and the list shows settled markets even when
  // nobody bet on them, with the odds where a bet exists.
  const loadSettledMarkets = useCallback(async (): Promise<boolean> => {
    if (settledInFlight.current) return false;
    settledInFlight.current = true;
    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), 12_000);
    try {
      const r = await fetch(apiUrl('/api/settled'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: ctrl.signal,
      });
      if (!r.ok) {
        setSettledError('Settled results are unavailable right now. Trying again.');
        return false;
      }
      const data = await r.json();
      const list = Array.isArray(data?.markets) ? data.markets : [];
      const markets: SettledMarket[] = [];
      for (const m of list) {
        if (
          typeof m?.marketId !== 'number' ||
          typeof m?.address !== 'string' ||
          typeof m?.asset !== 'string' ||
          typeof m?.label !== 'string' ||
          typeof m?.thresholdUsd !== 'number' ||
          typeof m?.closeTs !== 'number' ||
          typeof m?.resolvedPriceUsd !== 'number' ||
          typeof m?.winningSide !== 'number'
        ) {
          continue;
        }
        // The row must be this market, never an address the
        // API merely claims. Derive the
        // market PDA from the settled market id under the keeper
        // creator and skip any row whose address does not match.
        let derivedAddress: string;
        try {
          derivedAddress = marketPda(KEEPER_CREATOR, BigInt(m.marketId))[0].toBase58();
        } catch {
          continue;
        }
        if (derivedAddress !== m.address) continue;
        markets.push({
          marketId: m.marketId,
          address: m.address,
          asset: m.asset,
          label: m.label,
          thresholdUsd: m.thresholdUsd,
          closeTs: m.closeTs,
          resolvedPriceUsd: m.resolvedPriceUsd,
          winningSide: m.winningSide,
          betCount: typeof m?.betCount === 'number' ? m.betCount : null,
          stakedUsdc: typeof m?.stakedUsdc === 'number' ? m.stakedUsdc : null,
          settlementSignature:
            typeof m?.settlementSignature === 'string' &&
            /^[1-9A-HJ-NP-Za-km-z]{64,96}$/.test(m.settlementSignature)
              ? m.settlementSignature
              : null,
        });
      }
      setSettledMarkets(markets);
      setSettledError('');
      setSettledLoaded(true);
      return true;
    } catch {
      setSettledError('Settled results are unavailable right now. Trying again.');
      return false;
    } finally {
      clearTimeout(timeout);
      settledInFlight.current = false;
    }
  }, []);

  useEffect(() => {
    let stop = false;
    // Quick first-load retries for a cold Supabase Edge
    // Function, so settled results do not wait for a manual
    // reload or the next poll. Normal refresh is 30 seconds
    // now the API is off Vercel Fluid CPU.
    void (async () => {
      for (const delayMs of [0, 2_000, 5_000, 10_000]) {
        if (stop) return;
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (stop || await loadSettledMarkets()) return;
      }
    })();
    const t = pollWhileVisible(() => { void loadSettledMarkets(); }, 30_000);
    return () => {
      stop = true;
      t();
    };
  }, [loadSettledMarkets]);

  useEffect(() => {
    loadMyBets();
    const t = pollWhileVisible(loadMyBets, 30_000);
    return () => t();
  }, [loadMyBets]);

  // Load My multi bets from Supabase, then enrich each leg with
  // its live market from the chain, so the slip shows each leg
  // Won or Lost and Claim only when every leg has won. A slip
  // whose legs are all settled still reads its leg markets, so
  // the per leg result shows even after the slip is claimed.
  const loadMyMultis = useCallback(async () => {
    if (!publicKey) {
      setMyMultis([]);
      return;
    }
    for (let waited = 0; myMultisInFlight.current && waited < 80; waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (myMultisInFlight.current) return;
    myMultisInFlight.current = true;
    setMyMultisLoading(true);
    try {
      const auth = await getAuth();
      let rows = auth ? await fetchMyMultiBets(auth) : null;
      // A multi slip with no picks is a broken save, never show
      // it, no Claim or Share for a 0-pick slip.
      let rowsWithLegs = rows ? rows.filter((r) => r.legs && r.legs.length > 0) : null;
      if (!rowsWithLegs) {
        setMyMultis([]);
        return;
      }
      // Refresh saved slips that are still open. Before this,
      // a multi slip was never refreshed on load at all, so a
      // slip recorded as open stayed open in Supabase forever,
      // even after every leg market resolved. That is part of
      // why the profile showed 1 won on 5 Dec 2026 when the
      // chain truth was 4 won and 2 lost: the user 5 USDC multi
      // slip lost one leg and should have counted as a loss.
      // Only slips with a settled leg are refreshed here, the
      // leg markets are read for the list below anyway, so a
      // slip whose legs are all still running costs no extra
      // call and stays open, as it should.
      // Leg markets in one batched read across every slip,
      // not one sequential read per leg, 12 Dec 2026.
      const enrichMultis = async (
        rowsToEnrich: MultiBetRow[],
      ): Promise<{ row: MultiBetRow; legs: { leg: MultiBetRow['legs'][number]; market: ReturnType<typeof decodeMarket> | null }[] }[]> => {
        const legAddrs = rowsToEnrich.flatMap((row) =>
          row.legs.map((leg) => new PublicKey(leg.market_address)),
        );
        const legInfos = await fetchAccountsChunked(legAddrs);
        let legIndex = 0;
        return rowsToEnrich.map((row) => ({
          row,
          legs: row.legs.map((leg) => {
            const addr = legAddrs[legIndex];
            const info = legInfos[legIndex];
            legIndex += 1;
            let decoded: ReturnType<typeof decodeMarket> | null = null;
            try {
              if (info) decoded = decodeMarket(addr, info.data);
            } catch {
              decoded = null;
            }
            return { leg, market: decoded };
          }),
        }));
      };
      let enriched = await enrichMultis(rowsWithLegs);
      // Slips are readable now, the refresh and sibling reads
      // below are background work.
      setMyMultis(enriched);
      setMyMultisLoading(false);
      if (auth) {
        let refreshedAny = false;
        for (const item of enriched) {
          if (item.row.status !== 'open') continue;
          if (!item.legs.some((l) => l.market && l.market.status !== 0)) continue;
          try {
            await refreshMultiBet(auth, item.row.multi_address);
            refreshedAny = true;
          } catch (e) {
            console.error('[Agora] saved multi refresh failed', item.row.multi_address, e instanceof Error ? e.message : 'unknown error');
          }
        }
        if (refreshedAny) {
          const fresh = await fetchMyMultiBets(auth);
          const freshWithLegs = fresh ? fresh.filter((r) => r.legs && r.legs.length > 0) : null;
          if (freshWithLegs) {
            rowsWithLegs = freshWithLegs;
            enriched = await enrichMultis(rowsWithLegs);
          }
        }
      }
      // Sibling aggregates for open multi legs, fix 3, 5 Dec
      // 2026: per leg asset, the Yes and No liabilities of the
      // sibling markets of the open leg markets, open and
      // before close only. The multi cash out preview adds the
      // slip's own leg markets on top, exactly as the program
      // sums leg markets plus siblings.
      try {
        const sibAgg: Record<string, { yes: number; no: number }> = {};
        // Union of sibling markets across every open leg of
        // the asset, deduped by address, 12 Dec 2026: the
        // program sums leg markets plus the deduped expected
        // siblings of all legs, so reading only the first
        // leg's siblings undercounted the book on a slip
        // with two legs on one asset and skewed the preview.
        const sibByAsset = new Map<string, Map<string, { yesLiabilityUsdc: number; noLiabilityUsdc: number; status: number; closeTs: number }>>();
        // Collect every sibling address first, then one batched
        // read: the old loop read each sibling in turn.
        const sibWanted = new Map<string, { addr: PublicKey; assetKeys: Set<string> }>();
        for (const item of enriched) {
          for (const { leg, market: legMarket } of item.legs) {
            if (!legMarket || legMarket.status !== 0) continue;
            const assetKey = leg.asset ?? 'SOL';
            if (!sibByAsset.has(assetKey)) sibByAsset.set(assetKey, new Map());
            try {
              const sibAddrs = siblingMarketPdas(legMarket.creator, leg.market_id, Math.floor(Date.now() / 1000));
              for (const addr of sibAddrs) {
                const key = addr.toBase58();
                const wanted = sibWanted.get(key) ?? { addr, assetKeys: new Set<string>() };
                wanted.assetKeys.add(assetKey);
                sibWanted.set(key, wanted);
              }
            } catch {
              // Sibling aggregate falls back to zero.
            }
          }
        }
        const sibList = [...sibWanted.values()];
        const sibInfos = await fetchAccountsChunked(sibList.map((w) => w.addr));
        sibList.forEach((wanted, i) => {
          const sibInfo = sibInfos[i];
          if (!sibInfo) return;
          try {
            const sib = decodeMarket(wanted.addr, sibInfo.data);
            for (const assetKey of wanted.assetKeys) {
              sibByAsset.get(assetKey)?.set(wanted.addr.toBase58(), {
                yesLiabilityUsdc: Number(sib.yesLiability) / 1000000,
                noLiabilityUsdc: Number(sib.noLiability) / 1000000,
                status: sib.status,
                closeTs: Number(sib.closeTs),
              });
            }
          } catch {
            // Missing sibling counts as zero.
          }
        });
        for (const [assetKey, entries] of sibByAsset) {
          sibAgg[assetKey] = aggregateLiabilities([...entries.values()], Math.floor(Date.now() / 1000));
        }
        setMultiSibAggByAsset(sibAgg);
      } catch {
        // Multi cash out preview falls back to per market odds.
      }
      setMyMultis(enriched);
    } finally {
      myMultisInFlight.current = false;
      setMyMultisLoading(false);
    }
  }, [getAuth, publicKey]);

  useEffect(() => {
    loadMyMultis();
    const t = pollWhileVisible(loadMyMultis, 30_000);
    return () => t();
  }, [loadMyMultis]);

  // Reload My bets once the sign-in is restored, so a first
  // load that ran before the stored session was ready does
  // not stay empty until the 30 second interval.
  useEffect(() => {
    if (signedIn) {
      loadMyBets();
      loadMyMultis();
    }
  }, [signedIn, loadMyBets, loadMyMultis]);

  // Load a shared bet from the link, /bet/<code>. No sign in is
  // needed to open one. The saved bet is shown even if the
  // market read fails, the live market is added when it loads.
  // Pasting a code into the box below sets the same code, so the
  // same load runs, and an expired code still loads and shows
  // the result, just like opening the link.
  function loadPastedCode(): void {
    const code = extractShareCode(pasteInput);
    if (!code) {
      setPasteError(true);
      return;
    }
    setPasteError(false);
    if (typeof window !== 'undefined') {
      window.history.pushState(null, '', `/bet/${code}`);
    }
    setSharedCode(code);
  }

  useEffect(() => {
    if (!sharedCode) return;
    let stop = false;
    setSharedBet(null);
    setSharedBetMissing(false);
    resolveShare(sharedCode)
      .then(async (shared) => {
        if (stop) return;
        if (!shared) {
          setSharedBetMissing(true);
          return;
        }
        setSharedBet(shared);
      })
      .catch(() => {
        if (!stop) setSharedBetMissing(true);
      });
    return () => {
      stop = true;
    };
  }, [sharedCode]);

  // Live odds for a loaded code, SportyBet style. Each open leg
  // is priced now the same way the slip reprice prices it, posted
  // price plus aggregate book skew, so the live total a friend
  // sees is the total they would place at. A finished leg is
  // marked won, lost or cancelled and left out of the live total.
  useEffect(() => {
    if (!sharedBet?.is_multi || !sharedBet.legs) { setSharedLive({}); return; }
    let stop = false;
    const legs = sharedBet.legs;
    async function loadLive(): Promise<void> {
      const conn = makeConnection();
      const now = Math.floor(Date.now() / 1000);
      const aggByAsset = new Map<string, { yes: number; no: number }>();
      const out: Record<string, { odds: number | null; finished: boolean; result: string; livePriceUsd: number | null }> = {};
      await Promise.all(legs.map(async (l) => {
        const asset = l.asset ?? 'SOL';
        try {
          const [postedPrice, info] = await Promise.all([
            fetchPostedPrice(asset, conn),
            fetchAccountInfoWithRetry(conn, new PublicKey(l.market_address), 1),
          ]);
          if (!info) { out[l.market_address] = { odds: null, finished: l.close_ts <= now, result: l.close_ts <= now ? 'Finished' : '', livePriceUsd: postedPrice?.priceUsd ?? null }; return; }
          const m = decodeMarket(new PublicKey(l.market_address), info.data);
          if (m.status !== 0 || Number(m.closeTs) <= now) {
            const r = legResult(m.status, m.winningSide, l.side);
            out[l.market_address] = { odds: null, finished: true, result: r === 'won' ? 'Finished, won' : r === 'lost' ? 'Finished, lost' : r === 'void' ? 'Finished, cancelled' : 'Finished, waiting for result', livePriceUsd: postedPrice?.priceUsd ?? null };
            return;
          }
          if (!aggByAsset.has(asset)) {
            const entries = [{ yesLiabilityUsdc: Number(m.yesLiability) / 1000000, noLiabilityUsdc: Number(m.noLiability) / 1000000, status: m.status, closeTs: Number(m.closeTs) }];
            try {
              const sibAddrs = siblingMarketPdas(m.creator, l.market_id, now);
              const sibInfos = await Promise.all(sibAddrs.map(async (addr) => { try { return { addr, sibInfo: await fetchAccountInfoWithRetry(conn, addr, 1) }; } catch { return { addr, sibInfo: null }; } }));
              for (const { addr, sibInfo } of sibInfos) if (sibInfo) { const sib = decodeMarket(addr, sibInfo.data); entries.push({ yesLiabilityUsdc: Number(sib.yesLiability) / 1000000, noLiabilityUsdc: Number(sib.noLiability) / 1000000, status: sib.status, closeTs: Number(sib.closeTs) }); }
            } catch { /* leg market alone */ }
            aggByAsset.set(asset, aggregateLiabilities(entries, now));
          }
          const agg = aggByAsset.get(asset) ?? { yes: 0, no: 0 };
          if (!postedPrice) { out[l.market_address] = { odds: null, finished: false, result: '', livePriceUsd: null }; return; }
          const o = houseOdds({ skewMaxBps: configLimits?.skewMaxBps, skewScaleUsdc: configLimits?.skewScaleUsdc, livePriceUsd: postedPrice.priceUsd, thresholdUsd: Number(m.thresholdMicroUsd) / 1000000, timeLeftSecs: Number(m.closeTs) - now, yesLiabilityUsdc: Number(m.yesLiability) / 1000000, noLiabilityUsdc: Number(m.noLiability) / 1000000, aggYesLiabilityUsdc: agg.yes, aggNoLiabilityUsdc: agg.no, sigmaUsd: sigmaUsdForMarket(m.sigmaBps, asset, false, configLimits?.sigmaFloorsBps, m.sourceId) });
          out[l.market_address] = { odds: l.side === SIDE_YES ? o.yesOdds : o.noOdds, finished: false, result: '', livePriceUsd: postedPrice.priceUsd };
        } catch {
          out[l.market_address] = { odds: null, finished: l.close_ts <= now, result: l.close_ts <= now ? 'Finished' : '', livePriceUsd: null };
        }
      }));
      if (!stop) setSharedLive(out);
    }
    void loadLive();
    const t = pollWhileVisible(() => { void loadLive(); }, 30000);
    return () => { stop = true; t(); };
  }, [sharedBet]);

  // Live slip odds updater: price every open slip leg the
  // same way the confirm reprice prices it, posted price plus
  // aggregate book, calmer sigma floors from config.
  const slipLegsKey = slipLegs.map((l) => `${l.marketAddress}:${l.side}`).join(',');
  useEffect(() => {
    if (slipLegs.length === 0) { setSlipLiveOdds({}); return; }
    let stop = false;
    const legs = slipLegs;
    async function loadSlipLive(): Promise<void> {
      const conn = makeConnection();
      const now = Math.floor(Date.now() / 1000);
      const aggByAsset = new Map<string, { yes: number; no: number }>();
      const out: Record<string, number> = {};
      await Promise.all(legs.map(async (l) => {
        if (l.closeTs <= now) return;
        const asset = l.asset ?? 'SOL';
        try {
          const [postedPrice, info] = await Promise.all([
            fetchPostedPrice(asset, conn),
            fetchAccountInfoWithRetry(conn, new PublicKey(l.marketAddress), 1),
          ]);
          if (!postedPrice || !info) return;
          const m = decodeMarket(new PublicKey(l.marketAddress), info.data);
          if (m.status !== 0 || Number(m.closeTs) <= now) return;
          if (!aggByAsset.has(asset)) {
            const entries = [{ yesLiabilityUsdc: Number(m.yesLiability) / 1000000, noLiabilityUsdc: Number(m.noLiability) / 1000000, status: m.status, closeTs: Number(m.closeTs) }];
            try {
              const sibAddrs = siblingMarketPdas(m.creator, l.marketId, now);
              const sibInfos = await Promise.all(sibAddrs.map(async (addr) => { try { return { addr, sibInfo: await fetchAccountInfoWithRetry(conn, addr, 1) }; } catch { return { addr, sibInfo: null }; } }));
              for (const { addr, sibInfo } of sibInfos) if (sibInfo) { const sib = decodeMarket(addr, sibInfo.data); entries.push({ yesLiabilityUsdc: Number(sib.yesLiability) / 1000000, noLiabilityUsdc: Number(sib.noLiability) / 1000000, status: sib.status, closeTs: Number(sib.closeTs) }); }
            } catch { /* leg market alone */ }
            aggByAsset.set(asset, aggregateLiabilities(entries, now));
          }
          const agg = aggByAsset.get(asset) ?? { yes: 0, no: 0 };
          const o = houseOdds({ skewMaxBps: configLimits?.skewMaxBps, skewScaleUsdc: configLimits?.skewScaleUsdc, livePriceUsd: postedPrice.priceUsd, thresholdUsd: Number(m.thresholdMicroUsd) / 1000000, timeLeftSecs: Number(m.closeTs) - now, yesLiabilityUsdc: Number(m.yesLiability) / 1000000, noLiabilityUsdc: Number(m.noLiability) / 1000000, aggYesLiabilityUsdc: agg.yes, aggNoLiabilityUsdc: agg.no, sigmaUsd: sigmaUsdForMarket(m.sigmaBps, asset, false, configLimits?.sigmaFloorsBps, m.sourceId) });
          out[`${l.marketAddress}:${l.side}`] = l.side === SIDE_YES ? o.yesOdds : o.noOdds;
        } catch { /* keep last shown odds */ }
      }));
      if (!stop && Object.keys(out).length > 0) setSlipLiveOdds((prev) => ({ ...prev, ...out }));
    }
    void loadSlipLive();
    const t = pollWhileVisible(() => { void loadSlipLive(); }, 15000);
    return () => { stop = true; t(); };
    // slipLegsKey stands in for slipLegs identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slipLegsKey, configLimits]);

  // A shared multi slip is done once its own slip is claimed,
  // cashed out, refunded or lost. The shared card then only shows
  // an old slip, so clear it. My bets keep the slip, only the
  // shared view goes. A slip that is not yours never matches a
  // row here, so it is never cleared this way.
  useEffect(() => {
    if (!sharedBet?.is_multi || !sharedBet.multi_address) return;
    const mine = myMultis.find((m) => m.row.multi_address === sharedBet.multi_address);
    if (mine && ['claimed', 'cashed_out', 'refunded', 'lost'].includes(mine.row.status)) {
      clearSharedBet();
    }
    // clearSharedBet is left out of the deps on purpose: it is
    // rebuilt every render, and this only needs to run when the
    // shared bet or My multi bets change.
  }, [myMultis, sharedBet]);

  // Save a single bet that just landed from the slip, so My bets
  // can show it from Supabase next time, with no chain scan. The
  // pick is the slip leg, not the market shown now, which can be
  // a different market. The odds are read back from the position
  // the program wrote, not from the preview, so the saved odds
  // are the locked odds.
  async function recordJustPlacedBet(sig: string): Promise<void> {
    if (!publicKey) return;
    const placed = placedSingle.current;
    placedSingle.current = null;
    if (!placed) return;
    const auth = await getAuth();
    if (!auth) return;
    try {
      const conn = makeConnection();
      const marketAddr = new PublicKey(placed.leg.marketAddress);
      const [posAddr] = positionPda(marketAddr, publicKey);
      const posInfo = await fetchAccountInfoWithRetry(conn, posAddr, 1);
      const pos = posInfo ? decodePosition(posInfo.data) : null;
      const bet: BetInput = {
        market_address: placed.leg.marketAddress,
        market_id: placed.leg.marketId,
        asset: placed.leg.asset ?? 'SOL',
        series: placed.leg.series,
        side: placed.leg.side,
        stake_usdc: placed.stake,
        locked_odds_milli: pos && pos.lockedOddsMilli > 0 ? pos.lockedOddsMilli : null,
        threshold_usd: placed.leg.thresholdUsd,
        close_ts: placed.leg.closeTs,
      };
      await recordBet(auth, bet, sig, posAddr.toBase58());
    } catch (e) {
      // Saving the bet is best effort here, but it is not silent
      // any more. The bet is on chain, and the backfill diff in
      // loadMyBets runs on every load and records any bet it
      // finds missing, so this save is retried on the next load.
      console.error('[Agora] record just placed bet failed', e instanceof Error ? e.message : 'unknown error');
    }
  }

  // Copy a shared slip into the slip: every leg whose
  // market is still open, at the odds the slip was shared at.
  // The odds lock again when the slip is placed, at the current
  // odds, and the slip says so. Legs whose markets already
  // closed are skipped, with a plain note. The copy is counted
  // on the server.
  async function copySharedMulti(): Promise<void> {
    if (!sharedBet || !sharedBet.is_multi || !sharedBet.legs) return;
    await copyShare(sharedBet.code);
    setCopiedShared(true);
    const openLegs = sharedBet.legs.filter((l) => l.close_ts > nowSecs && !sharedLive[l.market_address]?.finished);
    const legs: SlipLeg[] = openLegs.map((l) => ({
      marketAddress: l.market_address,
      marketId: l.market_id,
      series: l.series,
      side: l.side,
      asset: l.asset ?? 'SOL',
      odds: sharedLive[l.market_address]?.odds ?? (l.locked_odds_milli !== null && l.locked_odds_milli !== undefined
        ? l.locked_odds_milli / 1000
        : 1.9),
      thresholdUsd: l.threshold_usd,
      closeTs: l.close_ts,
      question: `Will ${l.asset ?? 'SOL'} close above ${formatThresholdUsd(l.asset ?? 'SOL', l.threshold_usd)} in ${l.series}?`,
    }));
    setSlipLegs(legs);
    setSlipFull(false);
    setBookedShare(null);
    setMultiStake(String(sharedBet.stake_usdc));
    setStakeAdjustedNote(null);
    setMultiConfirm(false);
    if (openLegs.length < sharedBet.legs.length) {
      setNotice('Some picks in this slip had already closed, so only the open ones were copied.');
    }
    document.getElementById('slip')?.scrollIntoView({ behavior: scrollBehavior() });
  }

  // Clear the shared bet view: the shared card goes away, the
  // paste box is emptied, and the address goes back to / (or
  // /profile on the profile page), with no reload. My bets are
  // never touched, only the shared / pasted code view. This is
  // also what clears the view once a shared slip is done: placed,
  // claimed, cashed out or finished.
  function clearSharedBet(): void {
    setSharedBet(null);
    setSharedBetMissing(false);
    setSharedCode(null);
    setCopiedShared(false);
    setPasteInput('');
    setPasteError(false);
    if (typeof window !== 'undefined') {
      window.history.pushState(null, '', isProfilePage ? '/profile' : '/');
    }
  }

  // Put a leg on the slip, or take it off, or swap its side.
  // A tap on a pick already in the slip removes it, a tap on
  // the opposite side swaps it, so neither counts as a new pick
  // and neither hits the limit. A tap on a new pick when the
  // slip already holds 7 picks shows the warning and adds nothing.
  function toggleSlipLeg(leg: SlipLeg): void {
    setConfirmedMulti(null);
    setConfirmedSingle(null);
    setBookedShare(null);
    const existingLeg = slipLegs.find((l) => l.marketAddress === leg.marketAddress);
    if (!existingLeg && slipLegs.length >= MULTI_MAX_LEGS) {
      setSlipFull(true);
      setMultiConfirm(false);
      setSlipReprice(null);
      return;
    }
    setSlipFull(false);
    setSlipLegs((prev) => {
      const existing = prev.find((l) => l.marketAddress === leg.marketAddress);
      if (existing && existing.side === leg.side) {
        return prev.filter((l) => l.marketAddress !== leg.marketAddress);
      }
      if (existing) {
        return prev.map((l) => (l.marketAddress === leg.marketAddress ? leg : l));
      }
      if (prev.length >= MULTI_MAX_LEGS) return prev;
      return [...prev, leg];
    });
    setMultiConfirm(false);
    setSlipReprice(null);
    setStakeAdjustedNote(null);
  }

  // The market for a list row: the series for that asset at the
  // duration selected at the top, the market id for the current
  // epoch, and the market address, derived the same way as the
  // keeper derives it, so the leg lands on the exact market for
  // that asset and duration. Null when the asset has no series yet.
  function rowMarket(symbol: string): { marketId: number; marketAddress: string; series: Series; closeTs: number } | null {
    const ci = tierCrypto.findIndex((r) => r.symbol === symbol);
    const si = tierStocks.findIndex((r) => r.symbol === symbol);
    const idx = ci >= 0 ? ci : si >= 0 ? 20 + si : undefined;
    const list = seriesForAsset(symbol, idx);
    const s = list[duration] ?? list[0];
    if (!s) return null;
    const id = marketIdFor(s, nowSecs);
    let addr: PublicKey;
    try {
      addr = marketPda(KEEPER_CREATOR, id)[0];
    } catch {
      return null;
    }
    return { marketId: Number(id), marketAddress: addr.toBase58(), series: s, closeTs: closeTsFor(s, nowSecs) };
  }

  // Add a pick for a market row straight to the slip. The market
  // address comes from the row itself, so the pick is for the row
  // tapped, the right asset, the right duration, and the right
  // side. The odds and threshold are real now, 10 Dec 2026, from
  // that row's market on chain; the reprice before placement
  // still reads the real market from chain, so the pick is priced
  // right when it is placed. Nothing is selected by the tap, the
  // row is not tappable, only its Yes and No buttons do anything.
  function addRowToSlip(symbol: string, side: number): void {
    const odds = rowOdds(symbol);
    const lp = liveByAsset[symbol];
    const rm = rowMarket(symbol);
    if (!odds || !lp || lp.priceUsd === null || !rm) return;
    // Real threshold, 10 Dec 2026: from this row's market on
    // chain, looked up by its own market address, so a tap after
    // a tab switch can never record another duration's threshold.
    // No cached market for this exact address means the markets
    // have not loaded yet, so the tap adds nothing instead of
    // recording a wrong threshold. The featured market is used
    // only when it is the same market address as this row.
    const rowM = rowMarkets[rm.marketAddress] ?? (symbol === asset && market && marketAddress && marketAddress.toBase58() === rm.marketAddress ? market : null);
    if (!rowM) return;
    // Slot identity guard, 12 Dec 2026: never put a slot
    // market stored for another asset on the slip under
    // this symbol after a lock reorder.
    if (!slotMarketMatchesAsset(rowM.sourceId, symbol)) return;
    const thresholdUsd = Number(rowM.thresholdMicroUsd) / 1000000;
    const leg: SlipLeg = {
      marketAddress: rm.marketAddress,
      marketId: rm.marketId,
      series: rm.series.label,
      side,
      asset: symbol,
      odds: side === SIDE_YES ? odds.yes : odds.no,
      thresholdUsd,
      closeTs: rm.closeTs,
      question: questionFor(rm.series, thresholdUsd),
    };
    toggleSlipLeg(leg);
  }

  function removeSlipLeg(marketAddress: string): void {
    setConfirmedMulti(null);
    setConfirmedSingle(null);
    setBookedShare(null);
    setSlipLegs((prev) => prev.filter((l) => l.marketAddress !== marketAddress));
    setSlipFull(false);
    setMultiConfirm(false);
    setSlipReprice(null);
    setStakeAdjustedNote(null);
  }

  // Cash out v3, 5 Dec 2026: re-price the whole slip at confirm
  // time with fresh CoinGecko prices, one per leg, read from the
  // chain, and the live market totals for each leg. The preview
  // odds from when legs were added go stale, and the program
  // locks live odds at placement from the keeper posted price,
  // so the two can diverge, a 2961x slip placed on 5 Dec 2026
  // after the cap fix was live. If any leg price is older than
  // 300 seconds or cannot be read, the slip is stale and does
  // not confirm. If the re-priced combined is over 1000x, the
  // useful max stake falls below the 1 USDC minimum, the slip
  // is too big and does not confirm. Otherwise the confirm panel
  // opens on the re-priced odds, and the program re-checks the
  // same 1000x limit on the locked odds as a backstop.
  // Price slip legs live right now, same pricing as confirm
  // reprice. Null when any leg cannot be priced fresh.
  async function priceLegsLive(legs: SlipLeg[]): Promise<number[] | null> {
    const conn = makeConnection();
    const now = Math.floor(Date.now() / 1000);
    const aggByAsset = new Map<string, { yes: number; no: number }>();
    const odds: number[] = [];
    for (const leg of legs) {
      const legAsset = leg.asset ?? 'SOL';
      const [postedPrice, info] = await Promise.all([
        fetchPostedPrice(legAsset, conn),
        fetchAccountInfoWithRetry(conn, new PublicKey(leg.marketAddress), 1).catch(() => null),
      ]);
      if (!postedPrice || postedPrice.ageSeconds > MULTI_REPRICE_MAX_PRICE_AGE_SECS || !info) return null;
      const legMarket = decodeMarket(new PublicKey(leg.marketAddress), info.data);
      const timeLeftLeg = Number(legMarket.closeTs) - now;
      if (timeLeftLeg <= 0 || legMarket.status !== 0) return null;
      if (!aggByAsset.has(legAsset)) {
        const entries = [{ yesLiabilityUsdc: Number(legMarket.yesLiability) / 1000000, noLiabilityUsdc: Number(legMarket.noLiability) / 1000000, status: legMarket.status, closeTs: Number(legMarket.closeTs) }];
        try {
          const sibAddrs = siblingMarketPdas(legMarket.creator, leg.marketId, now);
          const sibInfos = await Promise.all(sibAddrs.map(async (addr) => { try { return { addr, sibInfo: await fetchAccountInfoWithRetry(conn, addr, 1) }; } catch { return { addr, sibInfo: null }; } }));
          for (const { addr, sibInfo } of sibInfos) if (sibInfo) { const sib = decodeMarket(addr, sibInfo.data); entries.push({ yesLiabilityUsdc: Number(sib.yesLiability) / 1000000, noLiabilityUsdc: Number(sib.noLiability) / 1000000, status: sib.status, closeTs: Number(sib.closeTs) }); }
        } catch { /* leg market alone */ }
        aggByAsset.set(legAsset, aggregateLiabilities(entries, now));
      }
      const agg = aggByAsset.get(legAsset) ?? { yes: 0, no: 0 };
      const o = houseOdds({ skewMaxBps: configLimits?.skewMaxBps, skewScaleUsdc: configLimits?.skewScaleUsdc, livePriceUsd: postedPrice.priceUsd, thresholdUsd: Number(legMarket.thresholdMicroUsd) / 1000000, timeLeftSecs: timeLeftLeg, yesLiabilityUsdc: Number(legMarket.yesLiability) / 1000000, noLiabilityUsdc: Number(legMarket.noLiability) / 1000000, aggYesLiabilityUsdc: agg.yes, aggNoLiabilityUsdc: agg.no, sigmaUsd: sigmaUsdForMarket(legMarket.sigmaBps, legAsset, false, configLimits?.sigmaFloorsBps, legMarket.sourceId) });
      odds.push(leg.side === SIDE_YES ? o.yesOdds : o.noOdds);
    }
    return odds;
  }

  async function repriceSlipAndConfirm(): Promise<void> {
    // No wallet check here: the reprice only reads prices and
    // market accounts from the chain, so it works without one.
    // The signed placement at the confirm step is what needs a
    // wallet, and it asks for one there.
    if (liveSlipLegs.length < MULTI_MIN_LEGS || slipRepriceBusy) return;
    setSlipRepriceBusy(true);
    setSlipReprice(null);
    try {
      const conn = makeConnection();
      const now = Math.floor(Date.now() / 1000);
      const odds: number[] = [];
      let stale = false;
      // Aggregate books per leg asset, fix 3, 5 Dec 2026, read
      // once per asset and shared by its legs. Each leg is
      // priced from the aggregate book of its asset, and the
      // slip is checked against the aggregate cap in the config account
      // before it confirms, same as the program.
      const aggByAsset = new Map<string, { yes: number; no: number }>();
      const legMarketsForAgg: { marketId: number; creator: import('@solana/web3.js').PublicKey; side: number; asset: string }[] = [];
      // Fetch every leg's price and market account at the same
      // time, 7 Dec 2026. A 6-leg slip used to make 12 or more
      // network calls one after another, and one slow or failed
      // call marked the whole slip stale. Parallel fetches cut
      // the reprice to the slowest single call.
      // Read every leg, and if any price is missing or older
      // than the reprice limit, refresh those prices on chain
      // and read once more before calling the slip stale,
      // 12 Dec 2026. The place step already refreshed prices
      // this way, the reprice did not, so a slip selected
      // seconds earlier could block on one failed or lagging
      // read with a plain price updating message and no way
      // forward but tapping again. A failed market read is
      // caught per leg too, it used to throw out of the whole
      // reprice with no message at all.
      const readLegs = () => Promise.all(
        liveSlipLegs.map(async (leg) => {
          const legAsset = leg.asset ?? 'SOL';
          const [postedPrice, info] = await Promise.all([
            fetchPostedPrice(legAsset, conn),
            fetchAccountInfoWithRetry(conn, new PublicKey(leg.marketAddress), 1).catch(() => null),
          ]);
          return { leg, legAsset, postedPrice, info };
        }),
      );
      let legResults = await readLegs();
      const needsRefresh = [...new Set(legResults
        .filter((r) => !r.postedPrice || r.postedPrice.ageSeconds > MULTI_REPRICE_MAX_PRICE_AGE_SECS)
        .map((r) => r.legAsset))];
      if (needsRefresh.length > 0) {
        await Promise.all(needsRefresh.map((a) => refreshLivePrice(a).catch(() => undefined)));
        legResults = await readLegs();
      }
      let staleText = '';
      for (const { leg, legAsset, postedPrice, info } of legResults) {
        if (!info) {
          stale = true;
          staleText = `The ${legAsset} market could not be read just now. Tap Place bet again.`;
          break;
        }
        if (!postedPrice || postedPrice.ageSeconds > MULTI_REPRICE_MAX_PRICE_AGE_SECS) {
          stale = true;
          staleText = postedPrice
            ? `The ${legAsset} price is ${formatPriceAge(postedPrice.ageSeconds)} old, too old to price this slip. Tap Place bet again in a moment.`
            : `The ${legAsset} price could not be read just now. Tap Place bet again.`;
          break;
        }
        const legMarket = decodeMarket(new PublicKey(leg.marketAddress), info.data);
        const timeLeftLeg = Number(legMarket.closeTs) - now;
        if (timeLeftLeg <= 0 || legMarket.status !== 0) {
          stale = true;
          staleText = `The ${legAsset} pick has closed. Remove it and place the rest.`;
          break;
        }
        if (!aggByAsset.has(legAsset)) {
          const entries = [
            {
              yesLiabilityUsdc: Number(legMarket.yesLiability) / 1000000,
              noLiabilityUsdc: Number(legMarket.noLiability) / 1000000,
              status: legMarket.status,
              closeTs: Number(legMarket.closeTs),
            },
          ];
          try {
            const sibAddrs = siblingMarketPdas(legMarket.creator, leg.marketId, now);
            const sibInfos = await Promise.all(
              sibAddrs.map(async (addr) => {
                try {
                  return { addr, sibInfo: await fetchAccountInfoWithRetry(conn, addr, 1) };
                } catch {
                  // Missing sibling counts as zero.
                  return { addr, sibInfo: null };
                }
              }),
            );
            for (const { addr, sibInfo } of sibInfos) {
              if (sibInfo) {
                const sib = decodeMarket(addr, sibInfo.data);
                entries.push({
                  yesLiabilityUsdc: Number(sib.yesLiability) / 1000000,
                  noLiabilityUsdc: Number(sib.noLiability) / 1000000,
                  status: sib.status,
                  closeTs: Number(sib.closeTs),
                });
              }
            }
          } catch {
            // Aggregate falls back to this leg market alone.
          }
          aggByAsset.set(legAsset, aggregateLiabilities(entries, now));
        }
        const agg = aggByAsset.get(legAsset) ?? { yes: 0, no: 0 };
        legMarketsForAgg.push({ marketId: leg.marketId, creator: legMarket.creator, side: leg.side, asset: legAsset });
        const o = houseOdds({ skewMaxBps: configLimits?.skewMaxBps, skewScaleUsdc: configLimits?.skewScaleUsdc,
          livePriceUsd: postedPrice.priceUsd,
          thresholdUsd: Number(legMarket.thresholdMicroUsd) / 1000000,
          timeLeftSecs: timeLeftLeg,
          yesLiabilityUsdc: Number(legMarket.yesLiability) / 1000000,
          noLiabilityUsdc: Number(legMarket.noLiability) / 1000000,
          aggYesLiabilityUsdc: agg.yes,
          aggNoLiabilityUsdc: agg.no,
          sigmaUsd: sigmaUsdForMarket(legMarket.sigmaBps, legAsset, false, configLimits?.sigmaFloorsBps, legMarket.sourceId),
        });
        odds.push(leg.side === SIDE_YES ? o.yesOdds : o.noOdds);
      }
      if (stale) {
        setSlipReprice({ combined: 0, maxStake: 0, tooBig: false, stale: true, aggBlocked: false, aggBlockedText: '', staleText, siblings: [] });
        return;
      }
      const combined = combinedOdds(odds);
      const maxStake = maxStakeForCap(odds);
      // Max stake auto-adjust, 7 Dec 2026: the stake filled from
      // the preview odds can go stale when the live odds move,
      // the max for the 1000 USDC cap drops and the filled stake
      // no longer fits, which greys out the confirm button.
      // Bring the stake down to the new max here so the slip
      // stays placeable, and say so. Only down, never up, and
      // never below the 1 USDC minimum, a slip that small is
      // too big and keeps its own message.
      let placedStakeNum = multiStakeNum;
      if (multiStakeNum > maxStake && maxStake >= MULTI_MIN_STAKE_USDC) {
        placedStakeNum = maxStake;
        setMultiStake(maxStake.toFixed(2));
        setStakeAdjustedNote(`Stake adjusted to ${maxStake.toFixed(2)} USDC because the odds moved.`);
      }
      // Aggregate cap gate, fix 3: the slip adds its capped
      // payout to every leg market it touches, so the aggregate
      // for an asset grows by the capped payout times the
      // number of legs on that asset and side. If that goes
      // past the cap in the config account on any leg, the slip
      // does not confirm. The cap is the live config value
      // when it has been read, otherwise the 1500 USDC default.
      const slipCapped = cappedPayoutUsdc(placedStakeNum, odds);
      const repriceAggCapUsdc = configLimits
        ? Number(configLimits.aggregateMaxLiabilityBase) / 1000000
        : AGGREGATE_MAX_LIABILITY_USDC;
      let aggBlockedText = '';
      for (const [assetKey, agg] of aggByAsset) {
        for (const side of [SIDE_YES, SIDE_NO]) {
          const count = legMarketsForAgg.filter((l) => l.asset === assetKey && l.side === side).length;
          if (count === 0) continue;
          const aggSide = side === SIDE_YES ? agg.yes : agg.no;
          if (aggregateCapBlocks(aggSide, slipCapped * count, repriceAggCapUsdc)) {
            aggBlockedText = `Too many bets already on ${side === SIDE_YES ? 'Yes' : 'No'} for ${assetKey}. Remove a ${assetKey} pick on that side, or lower the stake.`;
            break;
          }
        }
        if (aggBlockedText) break;
      }
      const siblings = siblingMarketPdasForLegs(legMarketsForAgg, now).map((p) => p.toBase58());
      setSlipReprice({ combined, maxStake, tooBig: maxStake < MULTI_MIN_STAKE_USDC, stale: false, aggBlocked: aggBlockedText !== '', aggBlockedText, staleText: '', siblings });
      if (maxStake >= MULTI_MIN_STAKE_USDC && aggBlockedText === '') setMultiConfirm(true);
    } catch {
      setSlipReprice({ combined: 0, maxStake: 0, tooBig: false, stale: true, aggBlocked: false, aggBlockedText: '', staleText: 'The odds check could not finish just now. Tap Place bet again.', siblings: [] });
    } finally {
      setSlipRepriceBusy(false);
    }
  }

  // Trust UI, 11 Dec 2026: age in seconds of the keeper posted
  // price for one asset, from the last poll, counted up against
  // the ticking clock so the row age moves every second. Null
  // means unknown, treated as stale everywhere it is shown.
  function postedAgeSecs(symbol: string): number | null {
    const posted = postedPrices[symbol];
    if (!posted) return null;
    return Math.max(0, nowSecs - posted.postedAt);
  }

  // Trust UI, 11 Dec 2026: before a bet is placed, say plainly
  // when a leg price is stale while the fresh price is fetched,
  // then read the price back and refuse to place on anything
  // older than the program limit. The bettor sees a plain
  // message, never an on-chain stale price failure. Returns the
  // price each leg locked at, for the confirmation panel, so
  // the bettor can see the exact price their odds came from.
  async function refreshLegPricesOrBlock(
    legAssets: string[],
  ): Promise<Array<{ asset: string; priceUsd: number; ageSeconds: number }>> {
    const unique = [...new Set(legAssets)];
    const stale = unique
      .map((a) => ({ asset: a, age: postedAgeSecs(a) }))
      .filter((x) => x.age === null || x.age > FRESH_PRICE_MAX_AGE_SECS);
    if (stale.length > 0) {
      const first = stale[0];
      setNotice(first.age === null
        ? `Fetching a fresh ${first.asset} price, one moment.`
        : `Fetching a fresh ${first.asset} price, one moment.`);
    }
    for (const a of unique) {
      await refreshLivePrice(a);
    }
    const locked: Array<{ asset: string; priceUsd: number; ageSeconds: number }> = [];
    for (const a of unique) {
      const posted = await fetchPostedPrice(a, connection);
      if (!posted || posted.ageSeconds > BET_MAX_PRICE_AGE_SECS) {
        throw new Error(posted
          ? `The ${a} price is not fresh yet, so this bet was not placed. Try again in a moment.`
          : `The ${a} price could not be read, so this bet was not placed. Try again in a moment.`);
      }
      locked.push({ asset: a, priceUsd: posted.priceUsd, ageSeconds: posted.ageSeconds });
    }
    return locked;
  }

  // Place the one pick on the slip as a single bet, 10 Dec 2026.
  // The slip is one place to place a bet now: one pick places as
  // a single, two or more place as one slip. The single bet reads
  // the leg, not the market shown now, which can be a different
  // market. The price is refreshed right before the bet, same as
  // the old single bet flow, and the program locks the odds at
  // placement. The slip clears once the bet lands, same as a
  // multi slip, and the save records the slip pick.
  async function placeSingleFromSlip(): Promise<void> {
    if (liveSlipLegs.length !== 1) return;
    // The wallet gate sits here, at the place step. No wallet,
    // no placement: open the connect modal and say so plainly.
    if (!askForWalletToPlace()) return;
    const leg = displaySlipLegs[0];
    if (!leg) return;
    const stake = multiStakeNum;
    if (stake < MULTI_MIN_STAKE_USDC || Math.round(stake * 100) > Math.round(slipSingleMaxStake * 100)) return;
    placedSingle.current = { leg, stake };
    const payout = cappedPayoutFor(stake, leg.odds);
    let lockedPrice: { asset: string; priceUsd: number; ageSeconds: number } | null = null;
    run('Place bet', async () => {
      // Bet path fix, settlement item 2: refresh the keeper
      // posted price in the transaction right before this bet,
      // or the bet fails with PostedPriceTooOld when the account
      // still holds a close price. Trust UI, 11 Dec 2026: the
      // refresh says plainly when the price was stale, blocks
      // the bet if the price is still too old, and hands back
      // the exact price the odds locked at. Throws on failure,
      // so run() shows the plain error and no bet is placed.
      const guardOdds = await priceLegsLive([leg]);
      if (guardOdds && massiveOddsShift(leg.odds, guardOdds[0], configLimits?.massiveShiftBps)) {
        setSlipLiveOdds((prev) => ({ ...prev, [`${leg.marketAddress}:${leg.side}`]: guardOdds[0] }));
        throw new Error(`Odds moved a lot. New odds ${formatOdds(guardOdds[0])}. This bet was not placed, check the slip and place again if you still want it.`);
      }
      const locked = await refreshLegPricesOrBlock([leg.asset ?? 'SOL']);
      lockedPrice = locked[0] ?? null;
      const tx = new Transaction().add(
        await placeBetIx(
          publicKey!,
          new PublicKey(leg.marketAddress),
          leg.side,
          usdcToBaseUnits(multiStake),
          leg.asset ?? 'SOL',
          siblingMarketPdas(KEEPER_CREATOR, leg.marketId, nowSecs),
        ),
      );
      return tx;
    }, undefined, undefined, undefined, (sig) => {
      setConfirmedSingle({
        sig,
        side: leg.side,
        amount: stake,
        odds: leg.odds,
        payout,
        question: leg.question,
        lockedPrice,
      });
      setConfirmedMulti(null);
    });
  }

  // Book Bet, 10 Dec 2026: make a code for the current slip, so
  // a friend can load the same picks onto their slip and place
  // it themselves. The code is saved server side, the picks and
  // the stake travel with it, nothing is placed here. The shown
  // code is cleared the moment the slip changes. No wallet
  // needed: a booking is only a saved slip, so without one it
  // is saved under the anonymous user row on the server.
  async function bookSlip(): Promise<void> {
    if (displaySlipLegs.length === 0) return;
    if (multiStakeNum <= 0) {
      setNotice('Enter a stake first, then book this slip.');
      return;
    }
    const auth = publicKey ? await getAuth() : null;
    if (publicKey && !auth) return;
    setBookBusy(true);
    try {
      const bet: BookingBetInput = {
        stake_usdc: multiStakeNum,
        combined_odds_milli: Math.round(slipCombined * 1000),
        legs: displaySlipLegs.map((l) => ({
          market_address: l.marketAddress,
          market_id: l.marketId,
          asset: l.asset ?? 'SOL',
          series: l.series,
          side: l.side,
          locked_odds_milli: Math.round(l.odds * 1000),
          threshold_usd: l.thresholdUsd,
          close_ts: l.closeTs,
        })),
      };
      const { share: shared, error } = auth
        ? await createBookingShareDetailed(auth, bet)
        : await createBookingShareAnonymous(bet);
      if (shared) {
        setBookedShare({ code: shared.code, link: shared.link });
        setNotice(`Booked. Share this code: ${shared.code}`);
      } else {
        setNotice(`Could not book this slip: ${error ?? 'try again.'}`);
      }
    } finally {
      setBookBusy(false);
    }
  }

  async function copyLink(link: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(link);
      setNotice('Link copied.');
    } catch {
      setNotice(`Copy this link: ${link}`);
    }
  }

  async function copyCode(code: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(code);
      setNotice('Code copied.');
    } catch {
      setNotice(`Copy this code: ${code}`);
    }
  }

  // The name a shared slip image shows, or null for no name.
  // A username set in the profile shows when the toggle is on.
  // Otherwise the shortened wallet address shows, so the image
  // still has a name on it, but never the full address. When
  // the toggle is off, no name shows at all.
  function slipDisplayName(): string | null {
    if (!showUsernameOnSlip) return null;
    const name = usernameInput.trim();
    if (name) return `@${name}`;
    if (!publicKey) return null;
    const addr = publicKey.toBase58();
    return `${addr.slice(0, 4)}...${addr.slice(-4)}`;
  }

  // Save the username: on this device right away, and on the
  // server in the profiles table when it answers. The server
  // cannot answer yet, before the profiles migration is applied,
  // so a failed server save keeps the local copy and says so
  // plainly, instead of losing the name.
  async function saveUsername(): Promise<void> {
    const name = usernameInput.trim();
    if (name && (name.length < 3 || name.length > 30 || !/^[A-Za-z0-9_]+$/.test(name))) {
      setNotice('Pick a name, 3 to 30 letters, numbers or underscores.');
      return;
    }
    setUsernameBusy(true);
    try {
      saveLocalUsername(name, showUsernameOnSlip);
      const session = sessionRef.current;
      if (session && publicKey && session.wallet === publicKey.toBase58()) {
        const saved = await updateUsername(session, name, showUsernameOnSlip);
        if (saved) {
          setNotice('Username saved.');
          setEditingUsername(false);
          return;
        }
      }
      setNotice(name ? 'Username saved.' : 'Username cleared.');
      setEditingUsername(false);
    } finally {
      setUsernameBusy(false);
    }
  }

  // Draw a slip image in the browser and share or download it.
  // The image never goes to Supabase or anywhere else except
  // the place the user shares it to.
  async function shareSlipImageNow(data: SlipImageData, key: string): Promise<void> {
    if (slipImageBusy) return;
    setSlipImageBusy(key);
    try {
      const blob = await drawSlipImage(data);
      const result = await shareSlipImage(blob, slipImageFilename(data.code ?? null));
      if (result === 'shared') setNotice('Slip image shared.');
      else if (result === 'downloaded') setNotice('Slip image downloaded.');
    } catch {
      setNotice('Could not make the slip image, try again.');
    } finally {
      setSlipImageBusy(null);
    }
  }

  // The live slip in the Bet Slip tab, as an image: the placed
  // picks, their odds, stake and potential payout. It has no
  // share code yet, because it has not been placed or shared.
  function liveSlipImageData(): SlipImageData | null {
    if (displaySlipLegs.length === 0) return null;
    return {
      legs: displaySlipLegs.map((l): SlipImageLeg => ({
        question: l.question,
        side: l.side === SIDE_YES ? 'Yes' : 'No',
        odds: l.odds,
      })),
      stakeUsdc: multiStakeNum,
      combinedOdds: slipCombined,
      payoutUsdc: slipPayout,
      displayName: slipDisplayName(),
    };
  }

  // A settled multi slip from My bets, as an image: every leg
  // with its result, and the outcome of the whole slip.
  function multiSlipImageData(
    row: MultiBetRow,
    legs: { leg: MultiBetRow['legs'][number]; market: ReturnType<typeof decodeMarket> | null }[],
    results: ('pending' | 'won' | 'lost' | 'void')[],
  ): SlipImageData {
    const progress = multiProgress(results);
    const outcome: SlipImageOutcome =
      row.status === 'claimed' ? 'won'
      : row.status === 'cashed_out' ? 'cashed_out'
      : row.status === 'refunded' ? 'refunded'
      : row.status === 'lost' || progress.anyLost ? 'lost'
      : progress.allWon ? 'won'
      : 'open';
    return {
      legs: legs.map(({ leg }, i): SlipImageLeg => ({
        question: `Will ${leg.asset ?? 'SOL'} close above ${formatThresholdUsd(leg.asset ?? 'SOL', leg.threshold_usd)} in ${leg.series}?`,
        side: leg.side === SIDE_YES ? 'Yes' : 'No',
        odds: leg.locked_odds_milli !== null && leg.locked_odds_milli !== undefined ? leg.locked_odds_milli / 1000 : null,
        result: results[i],
      })),
      stakeUsdc: row.stake_usdc,
      combinedOdds: row.combined_odds_milli !== null && row.combined_odds_milli !== undefined ? row.combined_odds_milli / 1000 : null,
      payoutUsdc: row.payout_usdc ?? row.capped_payout_usdc ?? null,
      code: multiShareByAddress[row.multi_address]?.code ?? null,
      outcome,
      displayName: slipDisplayName(),
    };
  }

  // A single bet from My bets, as an image: the one pick, its
  // result, and the outcome of the bet.
  function singleBetImageData(
    row: BetRow,
    market: ReturnType<typeof decodeMarket>,
    position: ReturnType<typeof decodePosition>,
  ): SlipImageData {
    const won = market.status === 1 && market.winningSide === position.side;
    const outcome: SlipImageOutcome =
      row.status === 'cashed_out' ? 'cashed_out'
      : row.status === 'refunded' || row.status === 'cancelled' ? 'refunded'
      : market.status === 1 ? (won ? 'won' : 'lost')
      : 'open';
    return {
      legs: [{
        question: market.question,
        side: position.side === SIDE_YES ? 'Yes' : 'No',
        odds: position.lockedOddsMilli > 0 ? position.lockedOddsMilli / 1000 : null,
        result: row.status === 'cashed_out' ? 'pending' : market.status === 1 ? (won ? 'won' : 'lost') : 'pending',
      }],
      stakeUsdc: row.stake_usdc,
      combinedOdds: position.lockedOddsMilli > 0 ? position.lockedOddsMilli / 1000 : null,
      payoutUsdc: row.payout_usdc ?? (won && position.lockedOddsMilli > 0 ? cappedPayoutFor(row.stake_usdc, position.lockedOddsMilli / 1000) : null),
      outcome,
      displayName: slipDisplayName(),
    };
  }

  // After a claim lands, tell the server to read the market and
  // the position from the chain and update the saved bet.
  async function refreshSavedBet(targetMarket: ReturnType<typeof decodeMarket>): Promise<void> {
    if (!publicKey) return;
    const auth = await getAuth();
    if (!auth) return;
    try {
      const [posAddr] = positionPda(targetMarket.address, publicKey);
      await refreshMarketInSupabase(auth, targetMarket.address.toBase58(), posAddr.toBase58());
    } catch {
      // Best effort, the next load will refresh it anyway.
    }
  }

  // After a cash out lands, tell the server to record it, with
  // the amount the page showed when the cash out was confirmed.
  // Without this the saved bet stays open, and when the market
  // later resolves the refresh writes it as a full win or a loss.
  async function recordCashOutNow(amountUsdc: number | null): Promise<void> {
    if (!publicKey || !market || !position) return;
    const auth = await getAuth();
    if (!auth) return;
    try {
      const [posAddr] = positionPda(market.address, publicKey);
      const bet: BetInput = {
        market_address: market.address.toBase58(),
        market_id: Number(marketId),
        asset: assetForSourceId(market.sourceId),
        series: series.label,
        side: position.side,
        stake_usdc: positionStakeUsdc,
        locked_odds_milli: position.lockedOddsMilli > 0 ? position.lockedOddsMilli : null,
        threshold_usd: Number(market.thresholdMicroUsd) / 1000000,
        close_ts: Number(market.closeTs),
      };
      const saved = await recordCashOut(auth, bet, amountUsdc, undefined, posAddr.toBase58());
      if (!saved) console.error('[Agora] record cash out failed', market.address.toBase58());
    } catch (e) {
      console.error('[Agora] record cash out failed', e instanceof Error ? e.message : 'unknown error');
    }
  }

  // After a single cash out from My Bets lands, tell the
  // server to record it for that bet, with the amount the
  // page showed when the cash out was confirmed. Same reason
  // as recordCashOutNow above: without this the saved bet
  // stays open, and when the market later resolves the
  // refresh writes it as a full win or a loss. This one takes
  // the bet itself, not the featured market, because the bet
  // can be on any asset, not only the featured one.
  async function recordSingleCashOutNow(
    bet: { row: BetRow; market: ReturnType<typeof decodeMarket>; position: ReturnType<typeof decodePosition> },
    amountUsdc: number | null,
  ): Promise<void> {
    if (!publicKey) return;
    const auth = await getAuth();
    if (!auth) return;
    try {
      const [posAddr] = positionPda(bet.market.address, publicKey);
      const input: BetInput = {
        market_address: bet.market.address.toBase58(),
        market_id: bet.row.market_id,
        asset: bet.row.asset ?? assetForSourceId(bet.market.sourceId),
        series: bet.row.series,
        side: bet.position.side,
        stake_usdc: Number(bet.position.amountYes + bet.position.amountNo) / 1000000,
        locked_odds_milli: bet.position.lockedOddsMilli > 0 ? bet.position.lockedOddsMilli : null,
        threshold_usd: Number(bet.market.thresholdMicroUsd) / 1000000,
        close_ts: Number(bet.market.closeTs),
      };
      const saved = await recordCashOut(auth, input, amountUsdc, undefined, posAddr.toBase58());
      if (!saved) console.error('[Agora] record single cash out failed', bet.market.address.toBase58());
    } catch (e) {
      console.error('[Agora] record single cash out failed', e instanceof Error ? e.message : 'unknown error');
    }
  }

  // Save a multi bet slip that just landed, so My bets can show
  // it from Supabase next time. The legs and the odds are read
  // back from the multi account the program wrote, not from the
  // slip preview, so the saved odds are the locked odds.
  async function recordJustPlacedMulti(sig: string): Promise<void> {
    if (!publicKey || placedMultiId.current === null) return;
    const auth = await getAuth();
    if (!auth) return;
    try {
      const conn = makeConnection();
      const [multiAddr] = multiPda(publicKey, placedMultiId.current);
      const info = await fetchAccountInfoWithRetry(conn, multiAddr, 1);
      if (!info) {
        console.error('[Agora] record just placed multi failed, no multi account', multiAddr.toBase58());
        return;
      }
      const multi = decodeMultiBet(multiAddr, info.data);
      const bet: MultiBetInput = {
        multi_address: multiAddr.toBase58(),
        multi_id: Number(placedMultiId.current),
        stake_usdc: Number(multi.stake) / 1000000,
        combined_odds_milli: multi.combinedOddsMilli > 0 ? multi.combinedOddsMilli : null,
        capped_payout_usdc: Number(multi.cappedPayout) / 1000000,
        legs: multi.legs.map((l) => {
          const slip = slipLegs.find((s) => s.marketAddress === l.market.toBase58());
          return {
            market_address: l.market.toBase58(),
            market_id: slip ? slip.marketId : 0,
            asset: slip ? (slip.asset ?? 'SOL') : 'SOL',
            series: slip ? slip.series : '',
            side: l.side,
            locked_odds_milli: l.lockedOddsMilli > 0 ? l.lockedOddsMilli : null,
            threshold_usd: slip ? slip.thresholdUsd : 0,
            close_ts: slip ? slip.closeTs : 0,
          };
        }),
      };
      const saved = await recordMultiBet(auth, bet, sig);
      if (!saved) console.error('[Agora] record just placed multi failed', multiAddr.toBase58());
    } catch (e) {
      // Saving the slip is best effort here. The slip is on
      // chain, and the next load reads it from Supabase only
      // when it was saved, so a failed save here stays missing
      // until the slip is placed again. It is logged, not silent.
      console.error('[Agora] record just placed multi failed', e instanceof Error ? e.message : 'unknown error');
    }
  }

  // After a multi cash out lands, tell the server to record it,
  // with the amount the page showed when the cash out was
  // confirmed. Without this the saved slip stays open, and when
  // the legs later resolve the refresh writes it as a full win
  // or a loss.
  async function recordMultiCashOutNow(
    row: MultiBetRow,
    amountUsdc: number | null,
  ): Promise<void> {
    if (!publicKey) return;
    const auth = await getAuth();
    if (!auth) return;
    try {
      const bet: MultiBetInput = {
        multi_address: row.multi_address,
        multi_id: row.multi_id,
        stake_usdc: row.stake_usdc,
        combined_odds_milli: row.combined_odds_milli,
        capped_payout_usdc: row.capped_payout_usdc,
        legs: row.legs.map((l) => ({
          market_address: l.market_address,
          market_id: l.market_id,
          asset: l.asset ?? 'SOL',
          series: l.series,
          side: l.side,
          locked_odds_milli: l.locked_odds_milli,
          threshold_usd: l.threshold_usd,
          close_ts: l.close_ts,
        })),
      };
      const saved = await recordMultiCashOut(auth, bet, amountUsdc, undefined);
      if (!saved) console.error('[Agora] record multi cash out failed', row.multi_address);
    } catch (e) {
      console.error('[Agora] record multi cash out failed', e instanceof Error ? e.message : 'unknown error');
    }
  }

  // Make a share code for one of My multi bets. An existing code
  // for that slip is reused, so the same slip never gets two codes.
  // When the saved slip has no picks, refresh it first: the
  // server backfills missing legs from the chain, so a slip
  // saved before the legs fix can still be shared. When sharing
  // still fails, say why in plain words instead of only
  // "Could not make a share link, try again."
  async function shareMyMulti(row: MultiBetRow): Promise<void> {
    if (!publicKey) return;
    const auth = await getAuth();
    if (!auth) return;
    setShareBusy(true);
    try {
      let slip = row;
      if (slip.legs.length < 2) {
        try {
          await refreshMultiBet(auth, slip.multi_address);
          const rows = await fetchMyMultiBets(auth);
          const fresh = rows?.find((r) => r.multi_address === slip.multi_address);
          if (fresh) slip = fresh;
        } catch {
          // Refresh is best effort, the share call below
          // will say plainly if the slip still has no picks.
        }
      }
      if (slip.legs.length < 2) {
        setNotice('This slip has no picks saved yet. Refresh My bets and try again.');
        return;
      }
      const bet: MultiBetInput = {
        multi_address: slip.multi_address,
        multi_id: slip.multi_id,
        stake_usdc: slip.stake_usdc,
        combined_odds_milli: slip.combined_odds_milli,
        capped_payout_usdc: slip.capped_payout_usdc,
        legs: slip.legs.map((l) => ({
          market_address: l.market_address,
          market_id: l.market_id,
          series: l.series,
          side: l.side,
          locked_odds_milli: l.locked_odds_milli,
          threshold_usd: l.threshold_usd,
          close_ts: l.close_ts,
        })),
      };
      const { share: shared, error } = await createMultiShareDetailed(auth, bet, undefined);
      if (shared) setMultiShareByAddress((prev) => ({ ...prev, [slip.multi_address]: shared }));
      else if (error === 'Bad bet') setNotice('This slip has no picks saved yet. Refresh My bets and try again.');
      else setNotice(`Could not make a share link: ${error ?? 'try again.'}`);
    } finally {
      setShareBusy(false);
    }
  }

  // Plain language for a failed transaction, instead of the wallet's
  // generic "simulation failed". Program error codes, program/src/errors.rs:
  // 21 was the old 20 USDC liability cap, removed 4 Dec 2026, kept here
  // so an old cached build still gets a plain message. 22 is the pool
  // not covering the capped payout, 24 is over the max bet.
  function plainTxError(err: unknown): string {
    const text = err instanceof Error ? `${err.message} ${err.name}` : String(err);
    // Trust UI, 11 Dec 2026: our own plain stale price messages
    // pass through as written, they already say what happened
    // and what to do next.
    if (err instanceof Error && /was not placed|could not be refreshed|Odds moved a lot/.test(err.message)) {
      return err.message;
    }
    const walletPlain = plainWalletError(err);
    if (walletPlain) return walletPlain;
    if (/0x15|Custom: 21|HouseLiabilityExceeded/i.test(text)) {
      return 'That win is too large for this market. Try a smaller stake, a different pick, or a longer market.';
    }
    if (/0x16|Custom: 22|PoolInsufficient/i.test(text)) {
      return 'Agora cannot pay that win right now. Try a smaller stake.';
    }
    if (/0x2e|Custom: 46|BookCapExceeded/i.test(text)) {
      return 'Agora cannot take that bet right now. Try again later.';
    }
    if (/0x18|Custom: 24|MaxBetExceeded/i.test(text)) {
      return 'That stake is too large right now. Lower the amount and try again.';
    }
    if (/0x02|Custom: 2|MarketNotOpen/i.test(text)) {
      return 'That market is closed now. Pick another time.';
    }
    if (/0x05|Custom: 5|AlreadyClaimed/i.test(text)) {
      return 'That bet was already claimed.';
    }
    if (/insufficient funds|insufficient lamports/i.test(text)) {
      return 'Not enough USDC in your wallet for that stake. Lower the amount and try again.';
    }
    if (/simulation failed/i.test(text)) {
      return 'That bet could not be placed. Try a smaller stake or a different pick.';
    }
    return '';
  }

  async function run(
    label: string,
    build: () => Promise<Transaction>,
    targetMarket?: ReturnType<typeof decodeMarket>,
    targetMultiAddress?: string,
    cashOutAmountUsdc?: number | null,
    onConfirmed?: (sig: string) => void,
  ) {
    if (!publicKey) {
      setNotice('Connect a wallet first.');
      return;
    }
    setBusy(label);
    setNotice('');
    let sig = '';
    try {
      const tx = await build();
      sig = await sendWalletTransaction(tx, connection, publicKey, sendTransaction, () =>
        setNotice('Waiting for your wallet approval. Approve in your wallet to continue.'),
      );
      await confirmTransactionHttps(connection, sig);
    } catch (err) {
      const plain = plainTxError(err);
      setNotice(plain ? `${label} failed. ${plain}` : `${label} failed, try again.`);
      setBusy('');
      return;
    }
    // The transaction landed. Show the confirmation and free the
    // button now, before the reloads. The bet already landed in
    // about a second, but the button used to stay on "Working"
    // through the confirmation poll plus five reloads after it.
    // The reloads refresh the data in the background and must
    // not hold "Working" up. A reload failing must not
    // un-confirm a landed bet.
    setNotice(`${label} confirmed.`);
    setBusy('');
    if (onConfirmed) onConfirmed(sig);
    try {
      if (label === 'Place bet') {
        await recordJustPlacedBet(sig);
        // A single bet placed from the slip clears the slip,
        // same as a multi slip, so the same pick cannot be
        // placed twice by tapping Place bet again.
        setSlipLegs([]);
        setSlipFull(false);
        setBookedShare(null);
        setMultiConfirm(false);
        setStakeAdjustedNote(null);
        if (copiedShared) clearSharedBet();
      }
      if (label === 'Place slip') {
        await recordJustPlacedMulti(sig);
        setSlipLegs([]);
        setSlipFull(false);
        setBookedShare(null);
        setMultiConfirm(false);
        setStakeAdjustedNote(null);
        // The slip came from a shared code, so the shared card
        // is done now that the bet is placed.
        if (copiedShared) clearSharedBet();
      }
      if (label === 'Cash out' && market) await recordCashOutNow(cashOutValue);
      if (label === 'Cash out slip' && targetMultiAddress) {
        const row = myMultis.find((m) => m.row.multi_address === targetMultiAddress)?.row;
        if (row) await recordMultiCashOutNow(row, cashOutAmountUsdc ?? null);
        setMultiCashOutConfirm(null);
        if (sharedBet?.multi_address === targetMultiAddress) clearSharedBet();
      }
      if (label === 'Cash out bet' && targetMarket) {
        const found = myBets.find((b) => b.market.address.toBase58() === targetMarket.address.toBase58());
        if (found) await recordSingleCashOutNow(found, cashOutAmountUsdc ?? null);
        setSingleCashOutConfirm(null);
      }
      if (label === 'Claim' && targetMarket) await refreshSavedBet(targetMarket);
      if (label === 'Claim' && !targetMarket && market) await refreshSavedBet(market);
      if (label === 'Claim winnings' && targetMultiAddress) {
        const auth = await getAuth();
        if (auth) await refreshMultiBet(auth, targetMultiAddress);
        if (sharedBet?.multi_address === targetMultiAddress) clearSharedBet();
      }
      await loadMarket();
      await loadMyBets();
      await loadMyMultis();
      await refreshProfile();
    } catch {
      // Reloads are best effort after a landed transaction.
    }
  }

  // Manual settling is gone, 6 Dec 2026. Settlement uses the
  // keeper posted price now: the keeper fetches the CoinGecko
  // price at close and posts it on chain, and the program only
  // accepts a price whose price_ts is at close. A browser cannot
  // post a price, only the keeper signs PostPrice, so the Settle
  // buttons are gone. The keeper settles every market within
  // about a minute of close, and this page only claims winnings
  // after that.

  // The loaded market only counts when it is the market for
  // the asset and close now selected, 8 Dec 2026. A market
  // from another asset, or another duration, is ignored here
  // even if it is still in state: the preview covers the gap
  // until the right market loads. Before this, the threshold
  // of a stale NVDA market was compared with the BTC live
  // price and the LIVE line showed +35879%.
  const marketAsset = market ? assetForSourceId(market.sourceId) : asset;
  const marketMatchesSelection =
    market !== null && marketAsset === asset && Number(market.closeTs) === seriesClose;
  const liveMarket = marketMatchesSelection ? market : null;
  const threshold = liveMarket ? Number(liveMarket.thresholdMicroUsd) / 1000000 : previewThreshold;
  // LIVE % is the selected asset's own 24h change from its
  // Top 20 row, never a price versus a threshold, and never a
  // threshold from another asset. The row is the same number
  // the market list shows, so the two can never disagree. No
  // row yet, or no 24h change on it, means no % at all, not a
  // guessed one.
  const liveChange24h = tierRowForAsset?.change24h ?? null;
  const pctText = liveChange24h === null
    ? null
    : `${liveChange24h >= 0 ? '+' : '-'}${Math.abs(liveChange24h).toFixed(2)}%`;
  const pctClass = liveChange24h === null ? '' : liveChange24h >= 0 ? 'pct-up' : 'pct-down';
  const timeLeft = liveMarket ? Number(liveMarket.closeTs) - nowSecs : seriesClose - nowSecs;
  // Odds, v2, live. Winners are paid their stake times the
  // locked odds from the payout pool. The odds for a new bet move
  // with the live price, with time left, and with the inventory
  // skew from the payouts owed on each side, see houseOdds.ts.
  // Sentiment is shown on the page but no longer moves the preview
  // odds: the program takes no sentiment input, so a preview that
  // shifted with it showed odds the program would never lock.
  // The odds on a bet already placed are locked and do not move.
  const marketIsStock = tierStocks.some((r) => r.symbol === marketAsset);
  // Aggregate book for this asset, fix 3, 5 Dec 2026: the
  // capped payouts owed on each side, summed across this
  // market and its three sibling durations. Only open markets
  // before close count. The odds skew and the cap check below
  // both read this book, same as the program.
  const aggBook = liveMarket
    ? aggregateLiabilities(
        [
          {
            yesLiabilityUsdc: Number(liveMarket.yesLiability) / 1000000,
            noLiabilityUsdc: Number(liveMarket.noLiability) / 1000000,
            status: liveMarket.status,
            closeTs: Number(liveMarket.closeTs),
          },
          ...siblingMarkets.map((s) => ({
            yesLiabilityUsdc: Number(s.yesLiability) / 1000000,
            noLiabilityUsdc: Number(s.noLiability) / 1000000,
            status: s.status,
            closeTs: Number(s.closeTs),
          })),
        ],
        nowSecs,
      )
    : { yes: 0, no: 0 };
  const house = livePrice && threshold !== null && timeLeft > 0
    ? houseOdds({ skewMaxBps: configLimits?.skewMaxBps, skewScaleUsdc: configLimits?.skewScaleUsdc,
        livePriceUsd: livePrice.priceUsd,
        thresholdUsd: threshold,
        timeLeftSecs: timeLeft,
        yesLiabilityUsdc: liveMarket ? Number(liveMarket.yesLiability) / 1000000 : 0,
        noLiabilityUsdc: liveMarket ? Number(liveMarket.noLiability) / 1000000 : 0,
        aggYesLiabilityUsdc: aggBook.yes,
        aggNoLiabilityUsdc: aggBook.no,
        sigmaUsd: sigmaUsdForMarket(liveMarket?.sigmaBps, marketAsset, marketIsStock, configLimits?.sigmaFloorsBps, liveMarket?.sourceId ?? ''),
      })
    : null;
  // Odds on the ticket, from the position the program wrote
  // at bet time. Null on old positions with no locked odds.
  const lockedOdds =
    position !== null && position.lockedOddsMilli > 0
      ? position.lockedOddsMilli / 1000
      : null;
  const positionStakeUsdc = position
    ? Number(position.amountYes + position.amountNo) / 1000000
    : 0;
  // Cash out v2, 5 Dec 2026: current odds for cash out exclude
  // the bettor's own capped payout from its side liability, and take
  // no sentiment shift, so the preview matches what the program
  // pays. The `house` odds above also take no sentiment shift.
  // With the own liability excluded, locked equals current when
  // nothing moved, so immediate cash out is 0.95 x stake, never
  // more than the stake.
  const ownLiabilityUsdc =
    lockedOdds !== null
      ? cappedPayoutFor(positionStakeUsdc, lockedOdds)
      : 0;
  // Exact preview, 12 Dec 2026: price from the keeper posted
  // on-chain price, the account the program reads, never the
  // live display price. Float live pricing previewed about
  // 14.40 USDC on a slip the program simulated at 10.67.
  const postedCashOutPrice = postedPrices[marketAsset]?.priceUsd ?? null;
  const houseCashOut =
    postedCashOutPrice !== null && threshold !== null && timeLeft > 0 && liveMarket !== null && position !== null
      ? houseOdds({ skewMaxBps: configLimits?.skewMaxBps, skewScaleUsdc: configLimits?.skewScaleUsdc,
          livePriceUsd: postedCashOutPrice,
          thresholdUsd: threshold,
          timeLeftSecs: timeLeft,
          yesLiabilityUsdc: Math.max(0, Number(liveMarket.yesLiability) / 1000000 - (position.side === SIDE_YES ? ownLiabilityUsdc : 0)),
          noLiabilityUsdc: Math.max(0, Number(liveMarket.noLiability) / 1000000 - (position.side === SIDE_NO ? ownLiabilityUsdc : 0)),
          aggYesLiabilityUsdc: Math.max(0, aggBook.yes - (position.side === SIDE_YES ? ownLiabilityUsdc : 0)),
          aggNoLiabilityUsdc: Math.max(0, aggBook.no - (position.side === SIDE_NO ? ownLiabilityUsdc : 0)),
          sigmaUsd: sigmaUsdForMarket(liveMarket.sigmaBps, marketAsset, marketIsStock, configLimits?.sigmaFloorsBps, liveMarket.sourceId),
        })
      : null;
  const positionCurrentOdds =
    houseCashOut !== null && position !== null
      ? position.side === SIDE_YES
        ? houseCashOut.yesOdds
        : houseCashOut.noOdds
      : null;
  // Cash out v3, 5 Dec 2026: the keeper posted CoinGecko price
  // for this market's asset must be at most 300 seconds old. A
  // fallback display price has age 0 always, so only the chain
  // read in priceAge can drive this gate. Unknown age is stale,
  // cash out pauses and shows no figure at all.
  const cashOutPriceStale =
    liveMarket === null ||
    priceAge[marketAsset] === undefined ||
    priceAge[marketAsset] === null ||
    (priceAge[marketAsset] as number) > CASHOUT_MAX_PRICE_AGE_SECS;
  const cashOutValue =
    !cashOutPriceStale &&
    position !== null && position.lockedOddsMilli > 0 && positionCurrentOdds !== null
      ? Number(singleCashOutPayoutBase(
          position.amountYes + position.amountNo,
          position.lockedOddsMilli,
          oddsMilli(positionCurrentOdds),
          configLimits?.maxPayoutBase ?? BigInt(HOUSE_MAX_PAYOUT_USDC) * 1000000n,
        )) / 1000000
      : null;
  const canCashOut =
    liveMarket !== null &&
    liveMarket.status === 0 &&
    timeLeft > 0 &&
    position !== null &&
    !position.claimed &&
    cashOutValue !== null &&
    cashOutValue > 0;
  // Cash out is paused, not priced, when the posted price is stale.
  // The figure is hidden on purpose, a stale figure is worse
  // than no figure: on 5 Dec 2026 a stale ETH price made a
  // multi preview wrong by 68 percent.
  const cashOutPaused =
    liveMarket !== null &&
    liveMarket.status === 0 &&
    timeLeft > 0 &&
    position !== null &&
    !position.claimed &&
    lockedOdds !== null &&
    cashOutPriceStale;
  // Aggregate exposure cap, fix 3, 5 Dec 2026, raised to
  // 1500 USDC on 8 Dec 2026: the cap here is the live config
  // value when it has been read, otherwise the 1500 USDC
  // default, never a hardcoded number in this file. The program
  // enforces it on chain for every bet, this only feeds the
  // stale side check below and the multi reprice gate.
  const aggCapUsdc = configLimits
    ? Number(configLimits.aggregateMaxLiabilityBase) / 1000000
    : AGGREGATE_MAX_LIABILITY_USDC;
  // Stale sides, 8 Dec 2026: a side is 95 percent full or more
  // of the aggregate cap, so its Yes or No button goes grey
  // and unpickable, with the plain text above. The program hard
  // cap is still 100 percent, this is UI only. No markets loaded
  // yet means no aggregate is known, so nothing is disabled.
  // No owed or left USDC numbers are shown, only the plain text.
  const sideStale = liveMarket
    ? {
        yes: aggregateSideStale(aggBook.yes, aggCapUsdc),
        no: aggregateSideStale(aggBook.no, aggCapUsdc),
      }
    : { yes: false, no: false };
  // Claim only pays a winner, or a refund when no one bet on the
  // winning side. A lost bet claims nothing, so its Claim button
  // stays disabled and never sends a claim transaction.
  const wonCurrent =
    liveMarket !== null && liveMarket.status === 1 && position !== null &&
    position.side === liveMarket.winningSide;
  const canClaim =
    liveMarket !== null && liveMarket.status === 1 && position !== null &&
    !position.claimed && wonCurrent;
  // Bet slip. Picks whose markets closed while the
  // slip was being built are dropped, with a plain note. A leg on
  // the market shown now uses the live house odds, other legs
  // keep the odds they were added at, and all odds lock again
  // on chain when the slip is placed.
  const prunedSlipCount = slipLegs.filter((l) => l.closeTs <= nowSecs).length;
  const liveSlipLegs = slipLegs.filter((l) => l.closeTs > nowSecs);
  const displaySlipLegs = liveSlipLegs.map((l) => {
    const live = slipLiveOdds[`${l.marketAddress}:${l.side}`];
    if (live && live > 0) return { ...l, odds: live };
    if (liveMarket && l.marketAddress === liveMarket.address.toBase58() && house) {
      return { ...l, odds: l.side === SIDE_YES ? house.yesOdds : house.noOdds };
    }
    return l;
  });
  const slipOdds = displaySlipLegs.map((l) => l.odds);
  const slipCombined = combinedOdds(slipOdds);
  const multiStakeNum = Number.parseFloat(multiStake) || 0;
  const slipPayout = cappedPayoutUsdc(multiStakeNum, slipOdds);
  const slipMaxStake = maxStakeForCap(slipOdds);
  // The max stake follows the pick count, 10 Dec 2026. One pick
  // places as a single bet: the max stake is the house max bet
  // of 20 USDC, 1 USDC in the last minute before that pick
  // closes, capped by the 1000 USDC payout cap at the pick odds.
  // Two or more picks place as one slip, max 50 USDC, capped the
  // same way by the combined odds. The program already caps the
  // payout on chain, this only stops the app offering a stake
  // whose extra USDC can never pay.
  const slipIsSingle = displaySlipLegs.length === 1;
  const slipSingleLeg = slipIsSingle ? displaySlipLegs[0] : null;
  const slipSingleHouseMax = slipSingleLeg
    ? (slipSingleLeg.closeTs - nowSecs < HOUSE_LAST_MIN_SECS ? HOUSE_MAX_BET_LAST_MIN_USDC : HOUSE_MAX_BET_USDC)
    : HOUSE_MAX_BET_USDC;
  const slipSingleMaxStake = slipSingleLeg
    ? Math.min(slipSingleHouseMax, maxStakeForCap([slipSingleLeg.odds]))
    : HOUSE_MAX_BET_USDC;
  const slipMaxStakeForCount = slipIsSingle ? slipSingleMaxStake : slipMaxStake;
  // When the combined odds are over 1000x, the useful max stake
  // falls below the 1 USDC minimum stake, so no legal stake
  // exists. The program would take 1 USDC and pay 1000, but the
  // app must not offer a slip that can never be placed. Cash
  // out v3, 5 Dec 2026: this preview gate is not the binding
  // one any more. At confirm time the slip is re-priced with
  // fresh CoinGecko prices, and the program rejects a slip whose
  // locked combined is over 1000x, because the preview odds
  // from when legs were added go stale and a 2961x slip placed
  // after the cap fix was live.
  const slipTooBig = slipMaxStakeForCount < MULTI_MIN_STAKE_USDC;
  // Cap the stake in the app at the useful max: 1000 divided by
  // the combined odds, never above the slip limit for the pick
  // count. Above this stake a win still only pays 1000 USDC, so
  // the extra stake is wasted. No program change, app only.
  // The Max button sets the max rounded to 2 decimals, for
  // example 3.90 when the true max is 3.8986, so the gate
  // compares in whole cents, otherwise 3.90 would fail it.
  const slipStakeOk =
    multiStakeNum >= MULTI_MIN_STAKE_USDC &&
    Math.round(multiStakeNum * 100) <= Math.round(slipMaxStakeForCount * 100);
  // Wallet gate, 10 Dec 2026: the place buttons stay enabled
  // without a wallet, so anyone can build a slip and see the
  // odds. The signed placement is what needs a wallet, and the
  // place functions ask for one instead of placing.
  const canPlaceMulti =
    liveSlipLegs.length >= MULTI_MIN_LEGS &&
    liveSlipLegs.length <= MULTI_MAX_LEGS &&
    slipStakeOk &&
    !busy;
  // One pick places as a single bet, so the place gate starts
  // at 1 pick, not 2. The reprice and confirm step still only
  // runs for two or more picks, a single bet places straight.
  const canPlaceSlip =
    liveSlipLegs.length >= 1 &&
    liveSlipLegs.length <= MULTI_MAX_LEGS &&
    slipStakeOk &&
    !busy;
  // Ask for a wallet at the place step. Opens the connect modal
  // and says plainly that a wallet is needed to place the bet.
  // Returns true when a wallet is connected and the caller can
  // carry on placing, false when there is none.
  const askForWalletToPlace = (): boolean => {
    if (publicKey) return true;
    setWalletModalVisible(true);
    setNotice('Connect a wallet to place this bet.');
    return false;
  };
  // A multi slip with no picks is a broken save, never show
  // it in My bets, no Claim or Share for a 0-pick slip.
  const visibleMultis = myMultis.filter((m) => m.row.legs.length > 0);
  // Every open bet, single or multi, for the Cash Out tab. The
  // featured market card only covers one single market, so a
  // just-placed multi used to read as no open bets there even
  // with the slip recorded open in Supabase.
  const openBetCount =
    myBets.filter((b) => b.row.status === 'open').length +
    visibleMultis.filter((m) => m.row.status === 'open').length;

  // Status filter for My bets. Active is a saved row still
  // open, Won is won or claimed, Lost is lost, Cashed out is
  // cashed out. Refunded and cancelled rows fit none of those,
  // so they only show under All, never hidden there.
  const matchesStatusFilter = (status: string) =>
    statusFilter === 'all' ? true
    : statusFilter === 'active' ? status === 'open'
    : statusFilter === 'won' ? status === 'won' || status === 'claimed'
    : statusFilter === 'lost' ? status === 'lost'
    : status === 'cashed_out';
  const filteredBets = myBets.filter(({ row }) => matchesStatusFilter(row.status));
  const filteredMultis = visibleMultis.filter((m) => matchesStatusFilter(m.row.status));
  // Empty state text for a filtered section, so a filter with
  // no matches says what was filtered, not that no bets exist.
  const emptyBetsText = (kind: 'single' | 'multi') =>
    statusFilter === 'all'
      ? kind === 'single' ? 'No single bets yet.' : 'No multi bets yet.'
      : `No ${statusFilter === 'cashed_out' ? 'cashed out' : statusFilter} ${kind} bets yet.`;

  // Your profile and My bets, split apart. The profile lives only
  // on /profile, a whole different page. My bets lives on /profile
  // and in the My Bets tab on the home page.
  const profileSection = (
    <>
      {(isProfilePage || publicKey) && (
      <section className="card" id="profile">
        <h2>Your profile</h2>
        {!publicKey && (
          <div>
            <p>Connect your wallet to see your profile.</p>
          </div>
        )}
        {publicKey && !signedIn && (
          <div>
            <label>Referral code (optional)</label>
            <input
              value={referralInput}
              onChange={(e) => setReferralInput(e.target.value.toUpperCase())}
              placeholder="Code from a friend, if you have one"
            />
            <button className="btn green" disabled={!!accountBusy} onClick={signInNow}>
              {accountBusy ? 'Working' : 'Sign in to Agora'}
            </button>
          </div>
        )}
        {publicKey && signedIn && (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
              <div className="logo" style={{ flexShrink: 0 }}>AGORA</div>
              <div style={{ minWidth: 0 }}>
                <p className="mono" style={{ margin: 0 }}>Wallet</p>
                <p className="mono" style={{ margin: 0, overflowWrap: 'anywhere', color: '#000', fontWeight: 700 }}>
                  {signedIn.profile.wallet_address}
                </p>
              </div>
            </div>
            {profileLoading && (
              <p>Updating your profile...</p>
            )}
            <div className="counters">
              <div className="counter">
                <div className="big">{signedIn.profile.total_bets}</div>
                <div className="lbl">Bets</div>
              </div>
              <div className="counter">
                <div className="big">{signedIn.profile.total_wins}</div>
                <div className="lbl">Won</div>
              </div>
              <div className="counter">
                <div className="big">{signedIn.profile.total_losses}</div>
                <div className="lbl">Lost</div>
              </div>
              <div className="counter">
                <div className="big">{signedIn.profile.total_cashed_out}</div>
                <div className="lbl">Cashed out</div>
              </div>
              <div className="counter">
                <div className="big">{signedIn.profile.total_volume_usdc.toFixed(2)}</div>
                <div className="lbl">USDC staked</div>
              </div>
              <div className="counter">
                <div className="big">{signedIn.profile.total_won_usdc.toFixed(2)}</div>
                <div className="lbl">USDC won</div>
              </div>
              <div className="counter">
                <div className="big">{walletUsdcKnown ? (walletUsdc !== null ? walletUsdc.toFixed(2) : '-') : 'Loading'}</div>
                <div className="lbl">Wallet balance (USDC)</div>
              </div>
              <div className="counter">
                <div className="big">
                  {signedIn.profile.total_wins + signedIn.profile.total_losses > 0
                    ? `${Math.round((signedIn.profile.total_wins / (signedIn.profile.total_wins + signedIn.profile.total_losses)) * 100)}%`
                    : '0%'}
                </div>
                <div className="lbl">Win rate</div>
              </div>
            </div>
            <p>Your referral code: {signedIn.profile.referral_code ?? 'Not set yet'}{' '}
              {signedIn.profile.referral_code && (
                <button className="btn" type="button" onClick={() => copyCode(signedIn.profile.referral_code as string)}>Copy code</button>
              )}
            </p>
            {signedIn.profile.referred_by && (
              <p>Signed up with a referral code.</p>
            )}
            {editingUsername ? (
              <>
                <label>Your username</label>
                <input
                  value={usernameInput}
                  onChange={(e) => setUsernameInput(e.target.value)}
                  placeholder="Pick a username"
                />
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, textTransform: 'none', letterSpacing: 0 }}>
                  <input
                    type="checkbox"
                    checked={showUsernameOnSlip}
                    onChange={(e) => setShowUsernameOnSlip(e.target.checked)}
                    style={{ width: 'auto' }}
                  />
                  Show my username on shared slips
                </label>
                <button className="btn" type="button" disabled={usernameBusy} onClick={() => void saveUsername()}>
                  {usernameBusy ? 'Saving...' : 'Save username'}
                </button>{' '}
                <button className="btn" type="button" disabled={usernameBusy} onClick={() => {
                  const saved = loadLocalUsername();
                  setUsernameInput(saved.username);
                  setShowUsernameOnSlip(saved.showUsername);
                  setEditingUsername(false);
                }}>
                  Cancel
                </button>
              </>
            ) : (
              <p>
                {usernameInput.trim() !== '' && <>Username: {usernameInput.trim()}{' '}</>}
                <button className="btn" type="button" onClick={() => setEditingUsername(true)}>
                  {usernameInput.trim() ? 'Edit' : 'Set username'}
                </button>
              </p>
            )}
            <button className="btn" type="button" onClick={refreshProfile}>Refresh</button>{' '}
            <button className="btn" type="button" onClick={signOutNow}>Sign out</button>
          </div>
        )}
      </section>
      )}
    </>
  );

  const myBetsSection = (
    <>
      {publicKey && (
        <section className="card" id="mybets">
          <h2>My bets</h2>
          {(myBetsLoading || myMultisLoading) && myBets.length === 0 && visibleMultis.length === 0 && (
            <p>Loading your bets...</p>
          )}
          <div className="bets-filters">
          <div className="bets-filter">
            <button type="button" className="bets-filter-btn" aria-haspopup="listbox" aria-expanded={betsFilterOpen} onClick={() => { setStatusFilterOpen(false); setBetsFilterOpen((o) => !o); }}>
              Show: {betsFilter === 'all' ? 'All bets' : betsFilter === 'single' ? 'Single bets' : 'Multi bets'} <span aria-hidden="true">▾</span>
            </button>
            {betsFilterOpen && (
              <>
                <button type="button" className="bets-filter-backdrop" aria-label="Close filter menu" onClick={() => setBetsFilterOpen(false)} />
                <div className="bets-filter-menu" role="listbox" aria-label="Show bets">
                  {(['all', 'single', 'multi'] as const).map((f) => (
                    <button key={f} type="button" role="option" aria-selected={betsFilter === f} className={`bets-filter-option${betsFilter === f ? ' selected' : ''}`} onClick={() => { setBetsFilter(f); setBetsFilterOpen(false); }}>
                      {f === 'all' ? 'All bets' : f === 'single' ? 'Single bets' : 'Multi bets'}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
          <div className="bets-filter">
            <button type="button" className="bets-filter-btn" aria-haspopup="listbox" aria-expanded={statusFilterOpen} onClick={() => { setBetsFilterOpen(false); setStatusFilterOpen((o) => !o); }}>
              Status: {statusFilter === 'all' ? 'All' : statusFilter === 'active' ? 'Active' : statusFilter === 'won' ? 'Won' : statusFilter === 'lost' ? 'Lost' : 'Cashed out'} <span aria-hidden="true">▾</span>
            </button>
            {statusFilterOpen && (
              <>
                <button type="button" className="bets-filter-backdrop" aria-label="Close status filter menu" onClick={() => setStatusFilterOpen(false)} />
                <div className="bets-filter-menu" role="listbox" aria-label="Filter by status">
                  {(['all', 'active', 'won', 'lost', 'cashed_out'] as const).map((f) => (
                    <button key={f} type="button" role="option" aria-selected={statusFilter === f} className={`bets-filter-option${statusFilter === f ? ' selected' : ''}`} onClick={() => { setStatusFilter(f); setStatusFilterOpen(false); }}>
                      {f === 'all' ? 'All' : f === 'active' ? 'Active' : f === 'won' ? 'Won' : f === 'lost' ? 'Lost' : 'Cashed out'}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
          </div>
          {betsFilter !== 'multi' && (
            <>
              {filteredBets.length === 0 && !myBetsLoading && (<p>{emptyBetsText('single')}</p>)}
          {filteredBets.map(({ row, market: prev, position: prevPos }) => {
            const prevStake = Number(prevPos.amountYes + prevPos.amountNo) / 1000000;
            const prevOdds = prevPos.lockedOddsMilli > 0 ? prevPos.lockedOddsMilli / 1000 : null;
            const prevWon = prev.status === 1 && prev.winningSide === prevPos.side;
            const prevCashedOut = row.status === 'cashed_out';
            // House payout is capped at 1000 USDC, the only safety.
            // An old parimutuel row has no locked odds, so its saved
            // payout is shown as it is, the cap only applies to
            // house rows, which always have locked odds.
            const prevPayout = row.payout_usdc !== null
              ? (row.locked_odds_milli !== null ? Math.min(row.payout_usdc, HOUSE_MAX_PAYOUT_USDC) : row.payout_usdc)
              : prevWon && prevOdds !== null ? cappedPayoutFor(prevStake, prevOdds) : null;
            // Claim only pays a winner. A lost bet claims nothing,
            // so its Claim button stays disabled and never sends a
            // claim transaction.
            const prevCanClaim = prev.status === 1 && !prevPos.claimed && prevWon;
            // Per-bet cash out, 10 Dec 2026: a single bet can be
            // cashed out from My Bets, on its own asset, not only
            // from the Cash Out tab, which runs on the featured
            // market. The value is computed exactly like the Cash
            // Out tab does, but with this bet's own market: its
            // own live price, threshold and time left, its own
            // yes and no liabilities with the bettor's own capped
            // payout excluded from its side, and the aggregate
            // book for this asset, siblings from
            // multiSibAggByAsset plus this market's own
            // liabilities, same pattern as a multi leg.
            const prevAsset = assetForSourceId(prev.sourceId);
            // Posted price only, exact preview, see houseCashOut.
            const prevPrice = postedPrices[prevAsset]
              ? { priceUsd: postedPrices[prevAsset]!.priceUsd, confUsd: 0, publishTime: new Date(postedPrices[prevAsset]!.postedAt * 1000), ageSeconds: 0, source: 'CoinGecko' }
              : null;
            const prevTimeLeft = Number(prev.closeTs) - nowSecs;
            const prevThreshold = Number(prev.thresholdMicroUsd) / 1000000;
            const prevOwnLiability =
              prevOdds !== null ? cappedPayoutFor(prevStake, prevOdds) : 0;
            const prevAssetAgg = multiSibAggByAsset[prevAsset] ?? { yes: 0, no: 0 };
            const prevAggYes = prevAssetAgg.yes + Number(prev.yesLiability) / 1000000;
            const prevAggNo = prevAssetAgg.no + Number(prev.noLiability) / 1000000;
            const prevIsStock = tierStocks.some((r) => r.symbol === prevAsset);
            const prevHouseCashOut =
              prevPrice !== null && prevTimeLeft > 0
                ? houseOdds({ skewMaxBps: configLimits?.skewMaxBps, skewScaleUsdc: configLimits?.skewScaleUsdc,
                    livePriceUsd: prevPrice.priceUsd,
                    thresholdUsd: prevThreshold,
                    timeLeftSecs: prevTimeLeft,
                    yesLiabilityUsdc: Math.max(0, Number(prev.yesLiability) / 1000000 - (prevPos.side === SIDE_YES ? prevOwnLiability : 0)),
                    noLiabilityUsdc: Math.max(0, Number(prev.noLiability) / 1000000 - (prevPos.side === SIDE_NO ? prevOwnLiability : 0)),
                    aggYesLiabilityUsdc: Math.max(0, prevAggYes - (prevPos.side === SIDE_YES ? prevOwnLiability : 0)),
                    aggNoLiabilityUsdc: Math.max(0, prevAggNo - (prevPos.side === SIDE_NO ? prevOwnLiability : 0)),
                    sigmaUsd: sigmaUsdForMarket(prev.sigmaBps, prevAsset, prevIsStock, configLimits?.sigmaFloorsBps, prev.sourceId),
                  })
                : null;
            const prevCurrentOdds =
              prevHouseCashOut !== null
                ? prevPos.side === SIDE_YES
                  ? prevHouseCashOut.yesOdds
                  : prevHouseCashOut.noOdds
                : null;
            // Cash out v3, 5 Dec 2026: the keeper posted price
            // for this bet's asset must be at most 300 seconds
            // old. Unknown age is stale, cash out pauses and
            // shows no figure at all, never a stale figure.
            const prevPriceStale =
              priceAge[prevAsset] === undefined ||
              priceAge[prevAsset] === null ||
              (priceAge[prevAsset] as number) > CASHOUT_MAX_PRICE_AGE_SECS;
            const prevCashOutValue =
              !prevPriceStale && prevPos.lockedOddsMilli > 0 && prevCurrentOdds !== null
                ? Number(singleCashOutPayoutBase(
                    prevPos.amountYes + prevPos.amountNo,
                    prevPos.lockedOddsMilli,
                    oddsMilli(prevCurrentOdds),
                    configLimits?.maxPayoutBase ?? BigInt(HOUSE_MAX_PAYOUT_USDC) * 1000000n,
                  )) / 1000000
                : null;
            const prevCanCashOut =
              prev.status === 0 &&
              !prevCashedOut &&
              !prevPos.claimed &&
              prevTimeLeft > 0 &&
              prevCashOutValue !== null &&
              prevCashOutValue > 0;
            const prevCashOutPaused =
              prev.status === 0 &&
              !prevCashedOut &&
              !prevPos.claimed &&
              prevTimeLeft > 0 &&
              prevOdds !== null &&
              prevPriceStale;
            return (
              <div key={prev.address.toBase58()} style={{ borderTop: '1px solid #333', paddingTop: 12, marginTop: 12 }}>
                <h3 style={{ marginBottom: 4 }}>Will {prevAsset} close above {formatThresholdUsd(prevAsset, prevThreshold, prev.status === 1 ? Number(prev.resolvedPriceMicroUsd) / 1000000 : prevPrice?.priceUsd)} in {row.series}?</h3>
                <p>Closed: {new Date(Number(prev.closeTs) * 1000).toLocaleString()} · Opening price: {microUsdToUsd(prev.thresholdMicroUsd, prev.status === 1 ? prev.resolvedPriceMicroUsd : undefined)}</p>
                <p>Your bet: {prevPos.side === SIDE_YES ? 'Yes' : 'No'} {prevStake.toFixed(2)} USDC{prevOdds !== null ? ` at ${formatOdds(prevOdds)}` : ''}</p>
                {prevCashedOut ? (
                  <p>Result: you cashed out{row.cashout_usdc !== null && row.cashout_usdc !== undefined ? ` for ${row.cashout_usdc.toFixed(2)} USDC` : ''}.</p>
                ) : prev.status === 1 ? (
                  <p>Result: {prev.winningSide === SIDE_YES ? 'Yes' : 'No'} won at {microUsdToUsd(prev.resolvedPriceMicroUsd, prev.thresholdMicroUsd)}. {prevWon ? (prevPayout !== null ? `You won ${prevPayout.toFixed(2)} USDC.` : 'You won.') : 'You lost.'}{prevPos.claimed ? ' Claimed.' : ''}</p>
                ) : null}
                {!prevCashedOut && prev.status === 0 && (
                  <p>Waiting for result.</p>
                )}
                {prevCanClaim && (
                  <button className="btn green" disabled={!publicKey || !!busy} onClick={() => { if (!prevCanClaim) return; run('Claim', async () => { return new Transaction().add(await claimIx(publicKey!, prev.address)); }, prev); }}>Claim winnings</button>
                )}{' '}
                {prevCashOutPaused && (
                  <p>Cash out is paused while the price updates, try again in a moment.</p>
                )}
                {prevCanCashOut && prevCashOutValue !== null && (
                  <span>
                    {!singleCashOutConfirm || singleCashOutConfirm !== prev.address.toBase58() ? (
                      <button className="btn" disabled={!publicKey || !!busy} onClick={() => setSingleCashOutConfirm(prev.address.toBase58())}>
                        Cash out for {prevCashOutValue.toFixed(2)} USDC
                      </button>
                    ) : (
                      <span>
                        <p>Confirm cash out for {prevCashOutValue.toFixed(2)} USDC? Cash out now and that is it, you cannot claim later.</p>
                        <button
                          className="btn amber"
                          disabled={!publicKey || !!busy}
                          onClick={() => {
                            run(
                              'Cash out bet',
                              async () => {
                                // Cash out fix, 9 Dec 2026: refresh
                                // the keeper posted price for this
                                // bet's asset in the transaction
                                // right before this cash out, or it
                                // reads a stale price. Throws on
                                // failure, so no cash out happens.
                                await refreshLivePrice(prevAsset);
                                const tx = new Transaction().add(
                                  await cashOutIx(publicKey!, prev.address, prevAsset, siblingMarketPdas(prev.creator, row.market_id, nowSecs)),
                                );
                                return tx;
                              },
                              prev,
                              undefined,
                              prevCashOutValue,
                            );
                          }}
                        >
                          {busy === 'Cash out bet' ? 'Working' : 'Yes, cash out now'}
                        </button>{' '}
                        <button className="btn" type="button" disabled={!!busy} onClick={() => setSingleCashOutConfirm(null)}>Keep my bet</button>
                      </span>
                    )}
                  </span>
                )}{' '}
                <button className="btn" type="button" disabled={slipImageBusy !== null} onClick={() => void shareSlipImageNow(singleBetImageData(row, prev, prevPos), `single-${row.id}`)}>
                  {slipImageBusy === `single-${row.id}` ? 'Making image...' : 'Slip image'}
                </button>
              </div>
            );
          })}
            </>
          )}
          {betsFilter !== 'single' && (
            <>
              <h3>Multi bets</h3>
              {filteredMultis.length === 0 && !myMultisLoading && (<p>{emptyBetsText('multi')}</p>)}
          {filteredMultis.map(({ row, legs }) => {
            const results = legs.map(({ leg, market: legMarket }) =>
              legMarket
                ? legResult(legMarket.status, legMarket.winningSide, leg.side)
                : (leg.result as 'pending' | 'won' | 'lost' | 'void'),
            );
            const progress = multiProgress(results);
            const multiCanClaim =
              progress.allWon && !row.claimed && row.status !== 'claimed' && row.status !== 'cashed_out';
            const multiPayout =
              row.payout_usdc !== null && row.payout_usdc !== undefined
                ? row.payout_usdc
                : row.capped_payout_usdc;
            // Cash out v2, 5 Dec 2026: a slip can be cashed out
            // after some legs have won, not only while every leg
            // market is still open. A won leg counts 1.00x in
            // current odds, its locked odds stay in the locked
            // product. A void leg drops out of both locked and
            // current, exactly as on claim. A lost leg ends the
            // slip, no cash out. Only still open legs are priced
            // live, with the slip's own stake excluded from that
            // market's money flow totals, the same flow fix as a
            // single cash out. No sentiment, because the program
            // does not take it.
            const multiLockedCashoutOdds = row.legs
              .filter((_, i) => results[i] !== 'void')
              .map((l) => (l.locked_odds_milli ?? 0) / 1000);
            const multiLockedCashoutCombined = combinedOdds(multiLockedCashoutOdds);
            const multiCashoutCap = cappedPayoutUsdc(row.stake_usdc, multiLockedCashoutOdds);
            // Cash out v3, 5 Dec 2026: the won product is the
            // product of the locked odds of the legs that already
            // won, 1 when none have won. The cash out is capped
            // at 0.95 x stake x the won legs, so with no leg won
            // it pays at most 0.95 x stake.
            // Cash out v3, 5 Dec 2026: every still open leg needs
            // a CoinGecko price at most 300 seconds old, per leg asset.
            // Won and void legs need no price. A stale or unknown
            // price pauses the cash out, it never shows a stale
            // figure: on 5 Dec 2026 a stale ETH price made a
            // multi preview wrong by 68 percent.
            const multiPriceStale = legs.some(({ leg }, i) => {
              if (results[i] !== 'pending') return false;
              const age = priceAge[leg.asset ?? 'SOL'];
              return age === undefined || age === null || age > CASHOUT_MAX_PRICE_AGE_SECS;
            });
            const multiCurrentOdds = legs.map(({ leg, market: legMarket }, i) => {
              if (results[i] === 'won' || results[i] === 'void') return 1;
              if (results[i] === 'lost') return null;
              if (!legMarket) return null;
              // Each leg is priced with its own asset price and
              // its own sigma, so a mixed SOL and ETH slip prices
              // each leg right. The leg asset comes from the saved
              // row, old rows without it are SOL.
              const legAsset = leg.asset ?? 'SOL';
              // Posted price only, exact preview, see houseCashOut.
              const legPrice = postedPrices[legAsset]
                ? { priceUsd: postedPrices[legAsset]!.priceUsd, confUsd: 0, publishTime: new Date(postedPrices[legAsset]!.postedAt * 1000), ageSeconds: 0, source: 'CoinGecko' }
                : null;
              if (!legPrice) return null;
              const timeLeftLeg = Number(legMarket.closeTs) - nowSecs;
              if (timeLeftLeg <= 0) return null;
              // Aggregate book for this leg asset, fix 3, 5 Dec
              // 2026: the sibling markets of the open legs plus
              // every leg market of this slip on the same asset,
              // exactly as the program sums them. The slip's own
              // capped payout is excluded once per leg on this
              // asset and side, because the slip added it to
              // every one of those leg markets.
              const legAssetAgg = multiSibAggByAsset[legAsset] ?? { yes: 0, no: 0 };
              const legsOnAssetSide = legs.filter(({ leg: otherLeg }) => (otherLeg.asset ?? 'SOL') === legAsset && otherLeg.side === leg.side).length;
              const ownInAgg = (row.capped_payout_usdc ?? 0) * legsOnAssetSide;
              const aggYesLeg = legAssetAgg.yes + legs.reduce((sum, { leg: otherLeg, market: otherMarket }) => sum + ((otherLeg.asset ?? 'SOL') === legAsset && otherMarket ? Number(otherMarket.yesLiability) / 1000000 : 0), 0);
              const aggNoLeg = legAssetAgg.no + legs.reduce((sum, { leg: otherLeg, market: otherMarket }) => sum + ((otherLeg.asset ?? 'SOL') === legAsset && otherMarket ? Number(otherMarket.noLiability) / 1000000 : 0), 0);
              const o = houseOdds({ skewMaxBps: configLimits?.skewMaxBps, skewScaleUsdc: configLimits?.skewScaleUsdc,
                livePriceUsd: legPrice.priceUsd,
                thresholdUsd: Number(legMarket.thresholdMicroUsd) / 1000000,
                timeLeftSecs: timeLeftLeg,
                yesLiabilityUsdc: Math.max(0, Number(legMarket.yesLiability) / 1000000 - (leg.side === SIDE_YES ? (row.capped_payout_usdc ?? 0) : 0)),
                noLiabilityUsdc: Math.max(0, Number(legMarket.noLiability) / 1000000 - (leg.side === SIDE_NO ? (row.capped_payout_usdc ?? 0) : 0)),
                aggYesLiabilityUsdc: Math.max(0, aggYesLeg - (leg.side === SIDE_YES ? ownInAgg : 0)),
                aggNoLiabilityUsdc: Math.max(0, aggNoLeg - (leg.side === SIDE_NO ? ownInAgg : 0)),
                sigmaUsd: sigmaUsdForMarket(legMarket.sigmaBps, legAsset, false, configLimits?.sigmaFloorsBps, legMarket.sourceId),
              });
              return leg.side === SIDE_YES ? o.yesOdds : o.noOdds;
            });
            const multiCurrentCombined = multiPriceStale || multiCurrentOdds.some((o) => o === null)
              ? null
              : combinedOdds(multiCurrentOdds as number[]);
            // Exact preview in base units, mirror of
            // multi_cashout_payout: milli leg odds, integer
            // truncation, capped payout recomputed from the
            // locked milli odds under the slip's stored cap,
            // exactly as cash_out_multi does on chain.
            const multiStakeBase = BigInt(Math.round(row.stake_usdc * 1000000));
            const multiLockedMilli = row.legs
              .filter((_, i) => results[i] !== 'void')
              .map((l) => l.locked_odds_milli ?? 0);
            const multiWonMilli = row.legs
              .filter((_, i) => results[i] === 'won')
              .map((l) => l.locked_odds_milli ?? 0);
            const multiCashOutValue =
              multiCurrentCombined !== null && multiLockedMilli.length > 0 && multiLockedMilli.every((o) => o > 0)
                ? Number(multiCashOutPayoutBase(
                    multiStakeBase,
                    multiLockedMilli,
                    (multiCurrentOdds as number[]).map(oddsMilli),
                    multiCappedPayoutBase(multiStakeBase, multiLockedMilli, BigInt(Math.round((row.capped_payout_usdc ?? multiCashoutCap) * 1000000))),
                    multiWonMilli,
                  )) / 1000000
                : null;
            const multiCanCashOut =
              row.status === 'open' &&
              !results.includes('lost') &&
              multiLockedCashoutCombined > 0 &&
              multiCashOutValue !== null && multiCashOutValue > 0;
            return (
              <div key={row.multi_address} style={{ borderTop: '1px solid #333', paddingTop: 12, marginTop: 12 }}>
                <h3 style={{ marginBottom: 4 }}>Multi bet, {row.legs.length} picks</h3>
                <p>Stake {row.stake_usdc.toFixed(2)} USDC{row.combined_odds_milli !== null && row.combined_odds_milli !== undefined ? ` · Total odds ${formatOdds(row.combined_odds_milli / 1000)}` : ''}{row.capped_payout_usdc !== null && row.capped_payout_usdc !== undefined ? ` · You could win ${row.capped_payout_usdc.toFixed(2)} USDC` : ''}</p>
                {legs.map(({ leg }, i) => {
                  return (
                    <div key={leg.market_address}>
                      <p>Will {leg.asset ?? 'SOL'} close above {formatThresholdUsd(leg.asset ?? 'SOL', leg.threshold_usd)} in {leg.series}? {leg.side === SIDE_YES ? 'Yes' : 'No'} {leg.locked_odds_milli !== null && leg.locked_odds_milli !== undefined ? formatOdds(leg.locked_odds_milli / 1000) : ''} · {results[i] === 'won' ? 'Won' : results[i] === 'lost' ? 'Lost' : results[i] === 'void' ? 'Cancelled, stake back' : 'Waiting for result'}</p>
                    </div>
                  );
                })}
                {row.status === 'claimed' ? (
                  <p>Result: claimed{multiPayout !== null && multiPayout !== undefined ? ` ${multiPayout.toFixed(2)} USDC` : ''}.</p>
                ) : row.status === 'cashed_out' ? (
                  <p>Result: you cashed out{row.cashout_usdc !== null && row.cashout_usdc !== undefined ? ` for ${row.cashout_usdc.toFixed(2)} USDC` : ''}.</p>
                ) : row.status === 'refunded' ? (
                  <p>Result: all picks were void, so you got your stake back.</p>
                ) : row.status === 'lost' ? (
                  <p>Result: {progressText(progress)}</p>
                ) : (
                  <p>Result: {progressText(progress)}</p>
                )}
                {row.status === 'open' && !results.includes('lost') && multiCashOutValue === null && (
                  <p>Cash out is paused while the price updates, try again in a moment.</p>
                )}
                {multiCanCashOut && multiCashOutValue !== null && (
                  <div>
                    {!multiCashOutConfirm || multiCashOutConfirm !== row.multi_address ? (
                      <button className="btn" disabled={!publicKey || !!busy} onClick={() => setMultiCashOutConfirm(row.multi_address)}>
                        Cash out for {multiCashOutValue.toFixed(2)} USDC
                      </button>
                    ) : (
                      <div>
                        <p>Confirm cash out for {multiCashOutValue.toFixed(2)} USDC? Cash out now and that is it, you cannot claim later.</p>
                        <button
                          className="btn amber"
                          disabled={!publicKey || !!busy}
                          onClick={() => {
                            run(
                              'Cash out slip',
                              async () => {
                                // Cash out fix, 9 Dec 2026, same
                                // as a single: refresh the keeper
                                // posted price for every leg asset
                                // in the transaction right before
                                // this cash out, or a leg reads a
                                // stale price. Throws on failure,
                                // so no cash out happens.
                                for (const legAsset of [...new Set(row.legs.map((l) => l.asset ?? 'SOL'))]) {
                                  await refreshLivePrice(legAsset);
                                }
                                const siblings = siblingMarketPdasForLegs(
                                  legs
                                    .filter(({ market: legMarket }) => legMarket !== null)
                                    .map(({ leg, market: legMarket }) => ({ marketId: leg.market_id, creator: (legMarket as ReturnType<typeof decodeMarket>).creator })),
                                  Math.floor(Date.now() / 1000),
                                );
                                const tx = new Transaction().add(
                                  await cashOutMultiIx(
                                    publicKey!,
                                    new PublicKey(row.multi_address),
                                    row.legs.map((l) => new PublicKey(l.market_address)),
                                    row.legs.map((l) => l.asset ?? 'SOL'),
                                    siblings,
                                  ),
                                );
                                return tx;
                              },
                              undefined,
                              row.multi_address,
                              multiCashOutValue,
                            );
                          }}
                        >
                          {busy === 'Cash out slip' ? 'Working' : 'Yes, cash out now'}
                        </button>{' '}
                        <button className="btn" type="button" disabled={!!busy} onClick={() => setMultiCashOutConfirm(null)}>Keep my slip</button>
                      </div>
                    )}
                  </div>
                )}{' '}
                {multiCanClaim && (
                <button
                  className="btn green"
                  disabled={!publicKey || !!busy}
                  onClick={() => {
                    if (!multiCanClaim) return;
                    run(
                      'Claim winnings',
                      async () => {
                        const tx = new Transaction().add(
                          await claimMultiIx(
                            publicKey!,
                            new PublicKey(row.multi_address),
                            row.legs.map((l) => new PublicKey(l.market_address)),
                          ),
                        );
                        return tx;
                      },
                      undefined,
                      row.multi_address,
                    );
                  }}
                >
                  Claim winnings
                </button>
                )}{' '}
                <button className="btn" disabled={!publicKey || !!shareBusy} onClick={() => shareMyMulti(row)}>Share</button>{' '}
                <button className="btn" type="button" disabled={slipImageBusy !== null} onClick={() => void shareSlipImageNow(multiSlipImageData(row, legs, results), `multi-${row.multi_address}`)}>
                  {slipImageBusy === `multi-${row.multi_address}` ? 'Making image...' : 'Slip image'}
                </button>
                {multiShareByAddress[row.multi_address] && (
                  <p>Share code: {multiShareByAddress[row.multi_address].code} <button className="btn" type="button" onClick={() => copyCode(multiShareByAddress[row.multi_address].code)}>Copy code</button> · <button className="btn" type="button" onClick={() => copyLink(multiShareByAddress[row.multi_address].link)}>Copy link</button></p>
                )}
              </div>
            );
          })}
            </>
          )}
        </section>
      )}
    </>
  );

  // Mobile bottom navigation, 11 Dec 2026, SportyBet style footer
  // bar in Agora colours. It reuses existing state and views, no
  // new pages: Home and Long Tail switch the asset tab, Open Bets
  // opens the My Bets slip tab, Profile goes to /profile when a
  // wallet is connected and opens the wallet modal when not.
  const bottomActive = isProfilePage
    ? 'profile'
    : assetClass === 'memecoins'
      ? 'longtail'
      : bottomChoice === 'openbets' && slipTab === 'mybets'
        ? 'openbets'
        : 'home';
  const scrollTop = () => window.scrollTo({ top: 0, behavior: scrollBehavior() });
  const bottomNav = (
    <nav className="bottom-nav" aria-label="Main">
      <button type="button" className={bottomActive === 'home' ? 'active' : ''} aria-current={bottomActive === 'home' ? 'page' : undefined} onClick={() => {
        setBottomChoice('home');
        if (isProfilePage) { window.location.assign('/'); return; }
        setAssetClass('stocks');
        scrollTop();
      }}>
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 10.5 12 3l9 7.5" /><path d="M5 9.5V21h14V9.5" /><path d="M9.5 21v-6h5v6" /></svg>
        <span>Home</span>
      </button>
      <button type="button" className={bottomActive === 'longtail' ? 'active' : ''} aria-current={bottomActive === 'longtail' ? 'page' : undefined} onClick={() => {
        setBottomChoice('longtail');
        if (isProfilePage) { window.location.assign('/?tab=longtail'); return; }
        setAssetClass('memecoins');
        scrollTop();
      }}>
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 20V10" /><path d="M10 20V4" /><path d="M16 20v-8" /><path d="M22 20H2" /></svg>
        <span>Long Tail</span>
      </button>
      <button type="button" className={bottomActive === 'openbets' ? 'active' : ''} aria-current={bottomActive === 'openbets' ? 'page' : undefined} onClick={() => {
        setBottomChoice('openbets');
        if (isProfilePage) {
          document.getElementById('mybets')?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
          return;
        }
        if (assetClass === 'memecoins') setAssetClass('stocks');
        setSlipTab('mybets');
        window.setTimeout(() => {
          document.getElementById('slip-tabs')?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
        }, 60);
      }}>
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a2.5 2.5 0 0 0 0 5v1a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-1a2.5 2.5 0 0 0 0-5Z" /><path d="M13 6v2" /><path d="M13 11v2" /><path d="M13 16v2" /></svg>
        <span>Open Bets</span>
      </button>
      <button type="button" className={bottomActive === 'profile' ? 'active' : ''} aria-current={bottomActive === 'profile' ? 'page' : undefined} onClick={() => {
        setBottomChoice('profile');
        if (publicKey) {
          if (isProfilePage) scrollTop();
          else window.location.assign('/profile');
        } else {
          setWalletModalVisible(true);
        }
      }}>
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4" /><path d="M4 21c0-4 3.6-6.5 8-6.5s8 2.5 8 6.5" /></svg>
        <span>Profile</span>
      </button>
    </nav>
  );

  // /profile is a profile-only page: header with the wallet connect
  // button, then Your profile and My bets. Nothing else from the
  // betting page is shown. Home is the header logo and bottom nav.
  if (isProfilePage) {
    return (
      <div className="page">
        <header className="topbar">
          <a className="brand" href="/"><img src={AGORA_LOGO_URL} alt="Agora logo" width="32" height="32" /><span><strong>AGORA</strong><small>Solana prediction market</small></span></a>
          <div className="walletbtn"><WalletMultiButton /></div>
        </header>
        <p className="notice" role="status">Prices are not live.</p>
        {busy && <p className="notice" role="status">Working: {busy}</p>}
        {notice && <div className="notice" role="status">{notice}</div>}
        {profileSection}
        <Suspense fallback={null}><LongTailPositions connection={connection} publicKey={publicKey} sendTransaction={sendTransaction} onOpenLongTail={() => window.location.assign('/?tab=longtail')} /></Suspense>
        <Suspense fallback={null}><CreatorMarkets publicKey={publicKey} onOpenLongTail={() => window.location.assign('/?tab=longtail')} /></Suspense>
        {myBetsSection}
        {bottomNav}
      </div>
    );
  }

  // Row market addresses for the current tab, real odds fix,
  // 10 Dec 2026: the market address for every row on the tab,
  // current duration, from the same rowMarket helper the slip
  // uses. The key is the joined symbols, not the row objects,
  // because the Top 20 rows get fresh prices every 10 seconds
  // and a new array identity each tick, while the addresses only
  // change when the list membership, the duration, the asset
  // class, or the epoch changes. marketId changes exactly when
  // the epoch rolls, so it is the epoch signal here.
  const rowSymbolsKey = (assetClass === 'crypto' ? tierCrypto : tierStocks).map((r) => r.symbol).join(',');
  const rowMarketAddrs = useMemo(() => {
    const out: { symbol: string; addr: PublicKey }[] = [];
    for (const symbol of rowSymbolsKey.split(',').filter(Boolean)) {
      const rm = rowMarket(symbol);
      if (!rm) continue;
      try {
        out.push({ symbol, addr: new PublicKey(rm.marketAddress) });
      } catch {
        // Skip an unparseable address, that row shows no odds.
      }
    }
    return out;
  }, [rowSymbolsKey, duration, marketId]);

  // Load every row market on the current tab in one batched
  // getMultipleAccountsInfo call, real odds fix, 10 Dec 2026.
  // One call for up to 20 accounts, never 20 sequential reads.
  // Refreshes on the same 10 second poll as loadMarket. A row
  // whose read fails or comes back empty keeps its last known
  // market, so a transient RPC error does not blank the rows.
  // A whole-call failure keeps every last known market, and the
  // next tick retries. Same endpoint fallback as the single
  // account read: the proxy first, the public devnet RPC second.
  // Rows that left the tab or the duration are dropped, so a
  // switch never shows the old duration's market as odds.
  const loadRowMarkets = useCallback(async () => {
    if (rowMarketAddrs.length === 0) return;
    if (rowMarketsInFlight.current) return;
    rowMarketsInFlight.current = true;
    try {
      const fresh = await fetchAccountsBatched(rowMarketAddrs.map((a) => a.addr));
      setRowMarkets((prev) => {
        const next: Record<string, ReturnType<typeof decodeMarket>> = {};
        for (const { addr } of rowMarketAddrs) {
          const key = addr.toBase58();
          if (prev[key]) next[key] = prev[key];
        }
        rowMarketAddrs.forEach(({ addr }, i) => {
          const info = fresh[i];
          if (!info) return;
          try {
            next[addr.toBase58()] = decodeMarket(addr, info.data);
          } catch {
            // Keep the last known market on a decode failure.
          }
        });
        return next;
      });
    } catch {
      // Keep every last known market, next tick retries.
    } finally {
      rowMarketsInFlight.current = false;
    }
  }, [rowMarketAddrs]);

  useEffect(() => {
    loadRowMarkets();
    const t = pollWhileVisible(loadRowMarkets, 10_000);
    return () => t();
  }, [loadRowMarkets]);

  // Tier 1 rows for the market list, and real odds for every
  // asset on chain, 10 Dec 2026. Each row's market is read in
  // one batched call above, so the odds use the real threshold
  // from the market, the real book, and the stored sigma. The old
  // preview used the current price as the threshold and always
  // read 1.90x. The featured asset still uses the house odds
  // above, which already read its real market.
  const tierRows = assetClass === 'crypto' ? tierCrypto : tierStocks;
  const rowOdds = (symbol: string): { yes: number; no: number } | null => {
    const lp = liveByAsset[symbol];
    if (!lp) return null;
    if (symbol === asset && house) return { yes: house.yesOdds, no: house.noOdds };
    // Real odds, 10 Dec 2026: the threshold comes from this
    // row's market on chain, not from the current price. No
    // market loaded yet means no odds, never the preview as if
    // it were real. A resolved market shows no odds either.
    // The market is looked up by its own address, 10 Dec 2026,
    // derived for this asset and this duration, so a tab switch
    // never shows the old duration's odds.
    const rmAddr = rowMarket(symbol);
    if (!rmAddr) return null;
    const rm = rowMarkets[rmAddr.marketAddress];
    if (!rm || rm.status !== 0) return null;
    // Slot identity guard, 12 Dec 2026: a slot market stored
    // for another asset after a lock reorder (SPCX/CRCL
    // swap) has no odds on this row, never odds priced from
    // this asset's price against that asset's threshold.
    if (!slotMarketMatchesAsset(rm.sourceId, symbol)) return null;
    const timeLeftRow = Number(rm.closeTs) - nowSecs;
    if (timeLeftRow <= 0) return null;
    const isStock = tierStocks.some((r) => r.symbol === symbol);
    // Skew from this market's own book only. The aggregate book
    // across all four durations would need 160 reads per poll,
    // so rows do not load it. The slip reprice at confirm reads
    // the aggregate, so the locked odds stay correct.
    const o = houseOdds({ skewMaxBps: configLimits?.skewMaxBps, skewScaleUsdc: configLimits?.skewScaleUsdc,
      livePriceUsd: lp.priceUsd,
      thresholdUsd: Number(rm.thresholdMicroUsd) / 1000000,
      timeLeftSecs: timeLeftRow,
      yesLiabilityUsdc: Number(rm.yesLiability) / 1000000,
      noLiabilityUsdc: Number(rm.noLiability) / 1000000,
      sigmaUsd: sigmaUsdForMarket(rm.sigmaBps, symbol, isStock, configLimits?.sigmaFloorsBps, rm.sourceId),
    });
    return { yes: o.yesOdds, no: o.noOdds };
  };

  return (
    <div className="page">
      <header className="topbar">
        <a className="brand" href="/"><img src={AGORA_LOGO_URL} alt="Agora logo" width="32" height="32" /><span><strong>AGORA</strong><small>Solana prediction market</small></span></a>
        <div className="walletbtn">
          {publicKey && walletUsdcKnown && walletUsdc !== null && (
            <span className="balance">Balance <b>{walletUsdc.toFixed(2)} USDC</b></span>
          )}
          {publicKey ? (<a className="profile-top-btn" href="/profile">Profile</a>) : (<WalletMultiButton />)}
        </div>
      </header>
      <p className="notice" role="status">Prices are not live.</p>

      <nav className="assetbar" aria-label="Asset class and market time">
        <button type="button" className={`asset-tab${assetClass === 'stocks' ? ' active' : ''}`} onClick={() => { setAssetClass('stocks'); setBottomChoice('home'); }}>Stocks</button>
        <button type="button" className={`asset-tab${assetClass === 'crypto' ? ' active' : ''}`} onClick={() => { setAssetClass('crypto'); setBottomChoice('home'); }}>Crypto</button>
        <button type="button" className={`asset-tab${assetClass === 'memecoins' ? ' active' : ''}`} onClick={() => { setAssetClass('memecoins'); setBottomChoice('longtail'); }}>Long Tail</button>
        <span className="spacer" />
        {assetClass !== 'memecoins' && assetSeries.map((s, i) => (
          <button key={s.label} type="button" className={`duration-tab${i === duration ? ' active' : ''}`} onClick={() => setDuration(i)}>{s.label}</button>
        ))}
        {assetClass !== 'memecoins' && (
        <span className="live-line">
          {livePrice ? <>LIVE {asset} {formatPriceUsd(livePrice.priceUsd, threshold ?? undefined)}{pctText ? <> <span className={pctClass} title="24h change">{pctText}</span></> : null} via {livePrice.source}{(() => {
            const age = postedAgeSecs(asset);
            const fresh = age !== null && age <= FRESH_PRICE_MAX_AGE_SECS;
            return <> · <span className={`price-age ${fresh ? 'fresh' : 'stale'}`}>{age === null ? 'waiting for price update' : `updated ${formatPriceAge(age)} ago`}</span></>;
          })()}</> : (priceError || 'Loading live price')}
        </span>
        )}
      </nav>

      {busy && <p className="notice" role="status">Working: {busy}</p>}
      {notice && <div className="notice" role="status">{notice}</div>}

      {assetClass === 'memecoins' ? (
        <Suspense fallback={null}><Tier2
          connection={connection}
          publicKey={publicKey}
          sendTransaction={sendTransaction}
          onNeedWallet={() => setWalletModalVisible(true)}
        /></Suspense>
      ) : (
      <>
      {sharedBetMissing && (
        <section className="card" id="shared">
          <h2>Shared bet</h2>
          <p>That code was not found, check it and try again.</p>
          <button className="btn" type="button" onClick={clearSharedBet}>Close</button>
        </section>
      )}

      {sharedBet && (() => {
        // A shared bet is a slip, one or more picks. Its legs
        // carry everything the copy needs, no market or odds
        // read is needed here.
        if (sharedBet.is_multi && sharedBet.legs) {
          const lastClose = Math.max(...sharedBet.legs.map((l) => l.close_ts));
          const sharedMultiExpired = sharedBet.expired ?? nowSecs >= lastClose;
          const sharedCombined = sharedBet.combined_odds_milli ? sharedBet.combined_odds_milli / 1000 : 0;
          const sharedPayout = sharedBet.capped_payout_usdc !== null && sharedBet.capped_payout_usdc !== undefined
            ? sharedBet.capped_payout_usdc
            : Math.min(sharedBet.stake_usdc * sharedCombined, MULTI_MAX_PAYOUT_USDC);
          const sharedWinText = sharedBet.legs.length === 1
            ? `if ${sharedBet.legs[0].side === SIDE_YES ? 'Yes' : 'No'} wins`
            : 'if all picks win';
          const liveLegOdds = sharedBet.legs.filter((l) => !sharedLive[l.market_address]?.finished && sharedLive[l.market_address]?.odds).map((l) => sharedLive[l.market_address].odds as number);
          const liveCombined = liveLegOdds.length > 0 ? combinedOdds(liveLegOdds) : 0;
          const finishedCount = sharedBet.legs.filter((l) => sharedLive[l.market_address]?.finished).length;
          return (
            <section className="card" id="shared">
              <h2>Shared slip</h2>
              <p>{sharedBet.legs.length} {sharedBet.legs.length === 1 ? 'pick' : 'picks'} · Locked total odds {sharedCombined ? formatOdds(sharedCombined) : ''} · Stake {sharedBet.stake_usdc.toFixed(2)} USDC · You could win {sharedPayout.toFixed(2)} USDC {sharedWinText}.</p>
              <p>Live total odds now {liveCombined ? formatOdds(liveCombined) : 'checking'} · {liveLegOdds.length} open {liveLegOdds.length === 1 ? 'pick' : 'picks'}{finishedCount > 0 ? ` · ${finishedCount} finished` : ''}. Live odds are what a copy places at now, finished picks are left out.</p>
              {sharedBet.legs.map((l) => {
                const live = sharedLive[l.market_address];
                return (
                <p key={l.market_address}>Will {l.asset ?? 'SOL'} close above {formatThresholdUsd(l.asset ?? 'SOL', l.threshold_usd)} in {l.series}? {l.side === SIDE_YES ? 'Yes' : 'No'} · Locked {l.locked_odds_milli !== null && l.locked_odds_milli !== undefined ? formatOdds(l.locked_odds_milli / 1000) : ''} · {live?.finished ? live.result : live?.odds ? `Live now ${formatOdds(live.odds)}` : 'Live odds checking'} · Closes {new Date(l.close_ts * 1000).toLocaleString()}</p>
                );
              })}
              <button className="btn" type="button" onClick={clearSharedBet}>Close</button>
              {!sharedMultiExpired && (
                <div>
                  <button className="btn green" disabled={!!busy} onClick={copySharedMulti}>
                    Copy this slip
                  </button>
                  {copiedShared && (
                    <p>Copied. Your bet slip is filled in with the same picks and stake, at the current odds.</p>
                  )}
                  {!publicKey && (
                    <p>Connect a wallet to place this slip.</p>
                  )}
                </div>
              )}
              {sharedMultiExpired && (
                <p>This slip has closed.</p>
              )}
            </section>
          );
        }
        return (
          <section className="card" id="shared">
            <h2>Shared bet</h2>
            <button className="btn" type="button" onClick={clearSharedBet}>Close</button>
          </section>
        );
      })()}

      <main className="layout">
        <section className="card" id="paste-code">
          <h2>Paste a code</h2>
          <p>To load a bet, paste its booking code or link.</p>
          <input
            value={pasteInput}
            onChange={(e) => { setPasteInput(e.target.value); setPasteError(false); }}
            onKeyDown={(e) => { if (e.key === 'Enter') loadPastedCode(); }}
            placeholder="Booking code"
            aria-label="Paste a shared bet code or link"
          />
          <button className="btn" type="button" onClick={loadPastedCode}>
            Load this bet
          </button>
          {pasteError && (
            <p>That code was not found, check it and try again.</p>
          )}
        </section>
        <div className="markets">
      <section className="market-list" aria-label="Markets">
        <h2>{assetClass === 'crypto' ? 'Top 20 crypto' : 'Top 20 stocks'}</h2>
        {tierLoading && tierRows.length === 0 && (
          <>
            <p className="market-note">Loading markets...</p>
            {[0, 1, 2, 3, 4].map((i) => (
              <div key={i} className="market-row" aria-hidden="true">
                <div className="market-name"><strong>Loading</strong><span>market</span></div>
                <div className="market-price">--</div>
                <div className="market-change" />
                <button type="button" disabled className="odds-btn yes stale">Yes</button>
                <button type="button" disabled className="odds-btn no stale">No</button>
              </div>
            ))}
          </>
        )}
        {tierError && tierRows.length === 0 && (
          <p className="market-note">{tierError}</p>
        )}
        {tierRows.map((row) => {
          const odds = rowOdds(row.symbol);
          const change = row.change24h;
          // Stale sides, 8 Dec 2026: only the featured asset
          // has a loaded aggregate book, so only its row can
          // go stale here. A row for another asset has no
          // aggregate known, so it stays pickable. When this
          // row's side is 95 percent full, its button is grey
          // and unpickable, with plain text, no numbers.
          const rowStaleYes = row.symbol === marketAsset && sideStale.yes;
          const rowStaleNo = row.symbol === marketAsset && sideStale.no;
          // The market address for this row, so the Yes and No
          // buttons can show when the pick is already on the
          // slip. Derived, not loaded. Null when the asset has
          // no series yet.
          const rowRm = rowMarket(row.symbol);
          const rowInSlipYes = rowRm ? slipLegs.some((l) => l.marketAddress === rowRm.marketAddress && l.side === SIDE_YES) : false;
          const rowInSlipNo = rowRm ? slipLegs.some((l) => l.marketAddress === rowRm.marketAddress && l.side === SIDE_NO) : false;
          // The question for this row, 10 Dec 2026: from this
          // row's market on chain, looked up by its own market
          // address, so the question always shows this duration's
          // threshold. No cached market for this exact address
          // means no question line, never a question from another
          // duration or another epoch. The featured market is used
          // only when it is the same market address as this row.
          const rowQuestionMarket = rowRm ? (rowMarkets[rowRm.marketAddress] ?? (row.symbol === asset && market && marketAddress && marketAddress.toBase58() === rowRm.marketAddress ? market : null)) : null;
          const rowSlotMismatch = !!(rowQuestionMarket && !slotMarketMatchesAsset(rowQuestionMarket.sourceId, row.symbol));
          const rowQuestion = rowRm && rowQuestionMarket && !rowSlotMismatch && rowQuestionMarket.status === 0 && Number(rowRm.closeTs) - nowSecs > 0
            ? `${questionFor(rowRm.series, Number(rowQuestionMarket.thresholdMicroUsd) / 1000000, row.priceUsd ?? undefined)} Closes ${formatCloseTime(rowRm.closeTs)}`
            : rowSlotMismatch
              ? `${row.symbol} market opens next round`
              : null;
          return (
            <div key={row.id} className="market-row">
              {rowQuestion ? <p className="market-question">{rowQuestion}</p> : null}
              <div className="market-name">
                <strong>{row.symbol}</strong>
                <span>{row.name}</span>
              </div>
              <div className="market-price">
                {row.priceUsd !== null ? formatPriceUsd(row.priceUsd, rowQuestionMarket ? Number(rowQuestionMarket.thresholdMicroUsd) / 1000000 : undefined) : 'Price unavailable'}
                {(() => {
                  // Trust UI, 11 Dec 2026: the price age under
                  // every row price, fresh at 120 seconds or
                  // younger, stale when older or unknown, so a
                  // stale market is obvious before a bet.
                  const age = postedAgeSecs(row.symbol);
                  const fresh = age !== null && age <= FRESH_PRICE_MAX_AGE_SECS;
                  return (
                    <span className={`price-age ${fresh ? 'fresh' : 'stale'}`}>
                      {age === null ? 'waiting for price update' : `updated ${formatPriceAge(age)} ago`}
                    </span>
                  );
                })()}
              </div>
              <div className={`market-change ${change === null ? '' : change >= 0 ? 'pct-up' : 'pct-down'}`}>{change === null ? '' : `${change >= 0 ? '+' : ''}${change.toFixed(2)}% 24h`}</div>
              {/* Buttons render with the row, 11 Dec 2026: odds
                  need the live price and the on-chain market read,
                  which can lag the row. Show plain disabled Yes
                  and No buttons straight away, odds fill in when
                  ready, never a blank gap where buttons belong. */}
              <button type="button" disabled={!!busy || rowStaleYes || !odds} title={rowStaleYes ? `Too many bets already on Yes for ${row.symbol}` : rowSlotMismatch ? `${row.symbol} market opens next round` : !odds ? 'Odds loading' : undefined} className={`odds-btn yes${rowInSlipYes ? ' selected' : ''}${rowStaleYes || !odds ? ' stale' : ''}`} onClick={(e) => { e.stopPropagation(); addRowToSlip(row.symbol, SIDE_YES); }}>{rowStaleYes ? 'Yes full' : odds ? `Yes ${formatOdds(odds.yes)}` : 'Yes'}</button>
              <button type="button" disabled={!!busy || rowStaleNo || !odds} title={rowStaleNo ? `Too many bets already on No for ${row.symbol}` : rowSlotMismatch ? `${row.symbol} market opens next round` : !odds ? 'Odds loading' : undefined} className={`odds-btn no${rowInSlipNo ? ' selected' : ''}${rowStaleNo || !odds ? ' stale' : ''}`} onClick={(e) => { e.stopPropagation(); addRowToSlip(row.symbol, SIDE_NO); }}>{rowStaleNo ? 'No full' : odds ? `No ${formatOdds(odds.no)}` : 'No'}</button>
            </div>
          );
        })}
        {tierPriceStale && tierRows.length > 0 && (
          <p className="market-note">Prices are unavailable right now, showing last known prices.</p>
        )}
      </section>




      <section className="card" id="settled">
        <h2>Last ten settled markets</h2>
        {settledError && <p>{settledError}</p>}
        {settledMarkets.length === 0 ? (
          <p>{settledLoaded && !settledError ? 'No settled markets found yet, check back after the next close.' : 'Loading settled markets.'}</p>
        ) : (
          <div>
            {settledMarkets.map((m) => (
              <p key={m.address}>
                {m.asset} {m.label} · closed {formatCloseDateTime(m.closeTs)} · opening price {formatThresholdUsd(m.asset, m.thresholdUsd, m.resolvedPriceUsd)} · close price {formatPriceUsd(m.resolvedPriceUsd, m.thresholdUsd)} · {m.settlementSignature ? (
                  <a href={`https://explorer.solana.com/tx/${m.settlementSignature}?cluster=devnet`} target="_blank" rel="noreferrer" style={{ textDecoration: 'underline' }}>{m.winningSide === SIDE_YES ? 'Yes' : 'No'} won</a>
                ) : (
                  <>{m.winningSide === SIDE_YES ? 'Yes' : 'No'} won · <a href={`https://explorer.solana.com/address/${m.address}?cluster=devnet`} target="_blank" rel="noreferrer" style={{ textDecoration: 'underline' }}>market account</a></>
                )}
              </p>
            ))}
          </div>
        )}
      </section>


        </div>
        <aside className="slip-col">
      <section className="card" id="slip">
        <h2>Bet slip</h2>
        {confirmedMulti && (
          <div className="info-panel" role="status" style={{ marginTop: 12 }}>
            <p>Slip confirmed. {confirmedMulti.legs} picks · Stake {confirmedMulti.stake.toFixed(2)} USDC · Total odds {formatOdds(confirmedMulti.odds)} · You could win {confirmedMulti.payout.toFixed(2)} USDC if all picks win. <a href={`https://explorer.solana.com/tx/${confirmedMulti.sig}?cluster=devnet`} target="_blank" rel="noreferrer">View on Solana Explorer</a></p>
            {confirmedMulti.lockedPrices && confirmedMulti.lockedPrices.length > 0 && (
              <p>Odds locked at {confirmedMulti.lockedPrices.map((p) => `${p.asset} ${formatPriceUsd(p.priceUsd)} (price ${formatPriceAge(p.ageSeconds)} old)`).join(' · ')}.</p>
            )}
            <button className="btn" type="button" disabled={slipImageBusy !== null || !confirmedMultiLegs} onClick={() => {
              if (!confirmedMultiLegs) return;
              void shareSlipImageNow({
                legs: confirmedMultiLegs.map((l): SlipImageLeg => ({
                  question: l.question,
                  side: l.side === SIDE_YES ? 'Yes' : 'No',
                  odds: l.odds,
                })),
                stakeUsdc: confirmedMulti.stake,
                combinedOdds: confirmedMulti.odds,
                payoutUsdc: confirmedMulti.payout,
                displayName: slipDisplayName(),
              }, 'confirmed-multi');
            }}>
              {slipImageBusy === 'confirmed-multi' ? 'Making image...' : 'Share slip image'}
            </button>{' '}
            <button className="btn" type="button" onClick={() => { setConfirmedMulti(null); setConfirmedMultiLegs(null); }}>Start a new slip</button>
          </div>
        )}
        {confirmedSingle && (
          <div className="info-panel" role="status" style={{ marginTop: 12 }}>
            <p>Bet confirmed. {confirmedSingle.side === SIDE_YES ? 'Yes' : 'No'} {confirmedSingle.amount.toFixed(2)} USDC at {formatOdds(confirmedSingle.odds)}, pays {confirmedSingle.payout.toFixed(2)} USDC if {confirmedSingle.side === SIDE_YES ? 'Yes' : 'No'} wins. <a href={`https://explorer.solana.com/tx/${confirmedSingle.sig}?cluster=devnet`} target="_blank" rel="noreferrer">View on Solana Explorer</a></p>
            {confirmedSingle.lockedPrice && (
              <p>Odds locked at {confirmedSingle.lockedPrice.asset} {formatPriceUsd(confirmedSingle.lockedPrice.priceUsd)}, price {formatPriceAge(confirmedSingle.lockedPrice.ageSeconds)} old.</p>
            )}
            <button className="btn" type="button" disabled={slipImageBusy !== null} onClick={() => void shareSlipImageNow({
              legs: [{ question: confirmedSingle.question, side: confirmedSingle.side === SIDE_YES ? 'Yes' : 'No', odds: confirmedSingle.odds }],
              stakeUsdc: confirmedSingle.amount,
              combinedOdds: confirmedSingle.odds,
              payoutUsdc: confirmedSingle.payout,
              displayName: slipDisplayName(),
            }, 'confirmed-single')}>
              {slipImageBusy === 'confirmed-single' ? 'Making image...' : 'Share slip image'}
            </button>{' '}
            <button className="btn" type="button" onClick={() => setConfirmedSingle(null)}>Dismiss</button>
          </div>
        )}
        {prunedSlipCount > 0 && (
          <p>A pick closed while you were building this slip, so it was removed.</p>
        )}
        {slipFull && (
          <p className="notice">You can only add 7 picks to one slip. Place this slip first, or remove a pick to add another.</p>
        )}
        {displaySlipLegs.map((l) => (
          <div key={l.marketAddress} style={{ borderTop: '1px solid #333', paddingTop: 8, marginTop: 8 }}>
            <h3 style={{ marginBottom: 4 }}>{l.question}</h3>
            <p>Your pick: {l.side === SIDE_YES ? 'Yes' : 'No'} · {formatOdds(l.odds)} · Closes {formatCloseTime(l.closeTs)}</p>
            <button className="btn" type="button" onClick={() => removeSlipLeg(l.marketAddress)}>Remove</button>
          </div>
        ))}
        {displaySlipLegs.length >= 1 && (
          <div>
            <p>{displaySlipLegs.length} {displaySlipLegs.length === 1 ? 'pick' : 'picks'} · Total odds {formatOdds(slipCombined)}</p>
            {slipTooBig ? (
              <p>These picks pay too much to place as one slip. Remove a pick to lower the total odds.</p>
            ) : (
              <>
            <label>Stake (USDC)</label>
            <p>Stake {MULTI_MIN_STAKE_USDC} to {slipMaxStakeForCount.toFixed(2)} USDC for {displaySlipLegs.length === 1 ? 'this pick' : 'these picks'}.</p>
            <div className="stake-row">
              <input value={multiStake} onChange={(e) => { setMultiStake(e.target.value); setMultiConfirm(false); setSlipReprice(null); setStakeAdjustedNote(null); setBookedShare(null); }} />
              <button className="btn max" type="button" disabled={!!busy} onClick={() => { setMultiStake(slipMaxStakeForCount.toFixed(2)); setMultiConfirm(false); setSlipReprice(null); setStakeAdjustedNote(null); setBookedShare(null); }}>Max</button>
            </div>
            {stakeAdjustedNote && (
              <p>{stakeAdjustedNote}</p>
            )}
            <p>You could win {slipPayout.toFixed(2)} USDC {slipIsSingle ? `if ${slipSingleLeg && slipSingleLeg.side === SIDE_YES ? 'Yes' : 'No'} wins` : 'if all picks win'} (largest win {MULTI_MAX_PAYOUT_USDC} USDC).</p>
            <button className="btn" type="button" disabled={slipImageBusy !== null} onClick={() => {
              const data = liveSlipImageData();
              if (data) void shareSlipImageNow(data, 'live-slip');
            }}>
              {slipImageBusy === 'live-slip' ? 'Making image...' : 'Share slip image'}
            </button>
            {slipReprice?.stale && (
              <p>{slipReprice.staleText || 'Price is updating, try again in a moment.'}</p>
            )}
            {slipReprice?.tooBig && (
              <p>These picks pay too much to place as one slip. Remove a pick to lower the total odds.</p>
            )}
            {slipReprice?.aggBlocked && (
              <p>{slipReprice.aggBlockedText}</p>
            )}
            {slipIsSingle ? (
              <button className="btn green" disabled={!canPlaceSlip} onClick={() => void placeSingleFromSlip()}>
                {busy === 'Place bet' ? 'Working' : 'Place bet'}
              </button>
            ) : !multiConfirm ? (
              <button className="btn green" disabled={!canPlaceSlip || slipRepriceBusy} onClick={() => void repriceSlipAndConfirm()}>
                {slipRepriceBusy ? 'Checking odds...' : 'Place bet'}
              </button>
            ) : (
              <div>
                <p>Place this slip? {displaySlipLegs.length} picks · Total odds {formatOdds(slipReprice && !slipReprice.stale ? slipReprice.combined : slipCombined)} · Stake {multiStakeNum.toFixed(2)} USDC · You could win {Math.min(multiStakeNum * (slipReprice && !slipReprice.stale ? slipReprice.combined : slipCombined), MULTI_MAX_PAYOUT_USDC).toFixed(2)} USDC if all picks win. <button className="info-btn" type="button" aria-label="How a multi bet slip wins" aria-expanded={infoOpen('slipConfirm')} onClick={() => toggleInfo('slipConfirm')}>i</button></p>
                {infoOpen('slipConfirm') && (
                  <div className="info-panel">
                    <p>All picks must win, one loss ends the slip.</p>
                  </div>
                )}
                <button
                  className="btn green"
                  disabled={!canPlaceMulti || slipReprice?.tooBig || slipReprice?.aggBlocked || (slipReprice !== null && !slipReprice.stale && Math.round(multiStakeNum * 100) > Math.round(slipReprice.maxStake * 100))}
                  onClick={() => {
                    // The wallet gate sits here, at the place step.
                    // No wallet, no placement: open the connect
                    // modal and say so plainly, instead of
                    // building a transaction that cannot sign.
                    if (!askForWalletToPlace()) return;
                    const id = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
                    placedMultiId.current = id;
                    const legs = liveSlipLegs.map((l) => ({ market: new PublicKey(l.marketAddress), side: l.side, asset: l.asset ?? 'SOL' }));
                    const siblings = (slipReprice?.siblings ?? []).map((s) => new PublicKey(s));
                    const confirmOdds = slipReprice && !slipReprice.stale ? slipReprice.combined : slipCombined;
                    const confirmLegs = liveSlipLegs.length;
                    const confirmStake = multiStakeNum;
                    let lockedPrices: Array<{ asset: string; priceUsd: number; ageSeconds: number }> = [];
                    run('Place slip', async () => {
                      // Bet path fix, settlement item 2, same as
                      // a single: refresh the keeper posted price
                      // for every leg asset in the transaction
                      // right before this slip, or a leg fails
                      // with PostedPriceTooOld. Trust UI, 11 Dec
                      // 2026: the refresh says plainly when a leg
                      // price was stale, blocks the slip if any
                      // price is still too old, and hands back the
                      // exact price each leg locked at. Throws on
                      // failure, so no slip is placed on a stale
                      // price.
                      // Massive shift guard: refuse only when
                      // live total odds moved more than the
                      // config threshold since confirm showed
                      // them. New odds go on the confirm panel.
                      const guardOdds = await priceLegsLive(liveSlipLegs);
                      if (guardOdds) {
                        const liveCombined = combinedOdds(guardOdds);
                        if (massiveOddsShift(confirmOdds, liveCombined, configLimits?.massiveShiftBps)) {
                          setSlipReprice((prev) => (prev ? { ...prev, combined: liveCombined, maxStake: maxStakeForCap(guardOdds) } : prev));
                          throw new Error(`Odds moved a lot. New total odds ${formatOdds(liveCombined)}. This bet was not placed, check the slip and place again if you still want it.`);
                        }
                      }
                      lockedPrices = await refreshLegPricesOrBlock(liveSlipLegs.map((l) => l.asset ?? 'SOL'));
                      const tx = new Transaction().add(
                        await placeMultiBetIx(publicKey!, id, usdcToBaseUnits(multiStake), legs, siblings),
                      );
                      return tx;
                    }, undefined, undefined, undefined, (sig) => {
                      setConfirmedMulti({
                        sig,
                        legs: confirmLegs,
                        stake: confirmStake,
                        odds: confirmOdds,
                        payout: Math.min(confirmStake * confirmOdds, MULTI_MAX_PAYOUT_USDC),
                        lockedPrices,
                      });
                      setConfirmedMultiLegs(liveSlipLegs);
                      setConfirmedSingle(null);
                    });
                  }}
                >
                  {busy === 'Place slip' ? 'Working' : 'Yes, place this slip'}
                </button>{' '}
                <button className="btn" type="button" disabled={!!busy} onClick={() => setMultiConfirm(false)}>Keep building</button>
              </div>
            )}
            <button className="btn" type="button" disabled={!canPlaceSlip || bookBusy} onClick={() => void bookSlip()}>
              {bookBusy ? 'Booking...' : 'Book Bet'}
            </button>
            {bookedShare && (
              <p>Booked. Code: {bookedShare.code} <button className="btn" type="button" onClick={() => void copyCode(bookedShare.code)}>Copy code</button> · <button className="btn" type="button" onClick={() => void copyLink(bookedShare.link)}>Copy link</button></p>
            )}
              </>
            )}
            {!publicKey && !slipTooBig && (
              <p>Connect a wallet to place this slip.</p>
            )}
          </div>
        )}
      </section>
      <div className="tabs" id="slip-tabs" role="tablist" aria-label="Cash out and my bets">
        <button type="button" role="tab" aria-selected={slipTab === 'cashout'} className={`tab${slipTab === 'cashout' ? ' active' : ''}`} onClick={() => { setBetsFilter('all'); setStatusFilter('active'); setSlipTab('cashout'); setBottomChoice('home'); }}>Cash Out</button>
        <button type="button" role="tab" aria-selected={slipTab === 'mybets'} className={`tab${slipTab === 'mybets' ? ' active' : ''}`} onClick={() => { setSlipTab('mybets'); setBottomChoice('openbets'); }}>My Bets</button>
      </div>
      <div className="slip-panel">
            {slipTab === 'cashout' && (
              <>
      {cashOutPaused && (
        <section className="card" id="cashout">
          <h2>Cash out</h2>
          <p>Cash out is paused while the price updates{typeof priceAge[marketAsset] === 'number' ? `, the ${marketAsset} price is ${formatPriceAge(priceAge[marketAsset] as number)} old` : ''}, try again in a moment.</p>
        </section>
      )}

      {canCashOut && (
        <section className="card" id="cashout">
          <h2>Cash out</h2>
          <p>Your {position!.side === SIDE_YES ? 'Yes' : 'No'} bet of {positionStakeUsdc.toFixed(2)} USDC at {lockedOdds !== null ? formatOdds(lockedOdds) : ''} is worth {cashOutValue !== null ? `${cashOutValue.toFixed(2)} USDC` : ''} now. Cash out now to take {cashOutValue !== null ? `${cashOutValue.toFixed(2)} USDC` : ''}, and that is it, you cannot claim later.</p>
          {!cashOutConfirm ? (
            <button className="btn" disabled={!publicKey || !!busy} onClick={() => setCashOutConfirm(true)}>
              Cash out for {cashOutValue !== null ? `${cashOutValue.toFixed(2)} USDC` : ''}
            </button>
          ) : (
            <div>
              <p>Confirm cash out for {cashOutValue !== null ? `${cashOutValue.toFixed(2)} USDC` : ''}? Cash out now and that is it, you cannot claim later.</p>
              <button
                className="btn amber"
                disabled={!publicKey || !!busy}
                onClick={() =>
                  run('Cash out', async () => {
                    // Cash out fix, 9 Dec 2026, same pattern as
                    // the bet path fix: refresh the keeper posted
                    // price in the transaction right before this
                    // cash out, or it reads a stale price, up to
                    // 300 seconds old, or a close price left by
                    // a settle. Throws on failure, so run() shows
                    // the plain error and no cash out happens.
                    await refreshLivePrice(marketAsset);
                    const tx = new Transaction().add(
                      await cashOutIx(publicKey!, liveMarket!.address, marketAsset, siblingMarketPdas(liveMarket!.creator, Number(marketId), nowSecs)),
                    );
                    return tx;
                  })
                }
              >
                {busy === 'Cash out' ? 'Working' : 'Yes, cash out now'}
              </button>{' '}
              <button className="btn" type="button" disabled={!!busy} onClick={() => setCashOutConfirm(false)}>Keep my bet</button>
            </div>
          )}
        </section>
      )}

      {market !== null && canClaim && (
        <section className="card">
          <h2>Claim winnings</h2>
          {canClaim && (
            <button className="btn green" disabled={!publicKey || !!busy} onClick={() => { if (!canClaim) return; run('Claim', async () => { return new Transaction().add(await claimIx(publicKey!, market.address)); }, market); }}>Claim winnings</button>
          )}
        </section>
      )}

      {market !== null && !cashOutPaused && !canCashOut && !canClaim && openBetCount === 0 && (
        <section className="card" id="cashout">
          <h2>Cash out</h2>
          <p>No open bets to cash out right now.</p>
        </section>
      )}
      {openBetCount > 0 && (
        <>
          {!canCashOut && !cashOutPaused && (
            <section className="card" id="cashout-open">
              <h2>Cash out</h2>
              <p>Your open bets are below. Cash out any of them there.</p>
            </section>
          )}
          {publicKey ? myBetsSection : <p>Connect a wallet to see your bets.</p>}
        </>
      )}
              </>
            )}
            {slipTab === 'mybets' && (
              <>
                {publicKey ? myBetsSection : (<p>Connect a wallet to see your bets.</p>)}
              </>
            )}
          </div>
        </aside>
      </main>
      </>
      )}

      <footer>
        <div className="footer-inner">
          <div className="footer-top">
            <div className="footer-signature">
              <img src={AGORA_LOGO_URL} alt="Agora logo" width="28" height="28" />
              <a className="footer-brand" href="/">AGORA</a>
              <span>Built by <a href="https://x.com/iamsuperflly" target="_blank" rel="noopener">Superfly</a>.</span>
            </div>
            <nav className="footer-dev" aria-label="Developers">
              <a href="/docs">Agora docs</a>
              <a href="/docs#api">Get an API key</a>
            </nav>
          </div>
        </div>
        <div className="footer-giant" aria-hidden="true">AGORA</div>
        <p className="footer-powered"><span>Data by CoinGecko API.</span> <span>Powered by <a href="https://www.helius.dev" target="_blank" rel="noopener">Helius</a> · <a href="https://www.coingecko.com" target="_blank" rel="noopener">CoinGecko</a> · <a href="https://solana.com" target="_blank" rel="noopener">Solana</a></span></p>
      </footer>
      {displaySlipLegs.length > 0 && (
        <button type="button" className="slip-fab" aria-label={`Open your bet slip, ${displaySlipLegs.length} ${displaySlipLegs.length === 1 ? 'pick' : 'picks'}`} onClick={() => {
          document.getElementById('slip')?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
        }}>
          <span className="slip-fab-count">{displaySlipLegs.length}</span>
          {formatOdds(slipCombined)}
        </button>
      )}
      {bottomNav}
    </div>
  );
}
