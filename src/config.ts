// The five paper accounts and every tunable number, in one place.
// Change the account split here: each entry is one simulated $100 account.
import type { Market } from "./types.ts";

export type StrategyKind = "vwap_intraday" | "momentum_intraday" | "vwap_trend_daily" | "vwap_trend_6h" | "vwap_options";

/**
 * Bar size for the quick accounts, in minutes. Netlify checks every 15 minutes, so it stays on 5-minute bars.
 * On a computer, set BAR_MINUTES=1 to run the quick accounts on 1-minute bars with a check every minute.
 * Hold times and breakout windows are set in clock time, so they mean the same thing at either bar size.
 */
export const BAR_MINUTES: 1 | 5 = (() => {
  const raw = typeof process !== "undefined" ? process.env?.BAR_MINUTES : undefined;
  return Number(raw) === 1 ? 1 : 5;
})();

export interface FeeModel {
  /** Fee as a fraction of notional on limit-style fills (entries at VWAP, profit targets). */
  makerPct: number;
  /** Fee as a fraction of notional on market-style fills (stops, time exits, momentum exits). */
  takerPct: number;
  /** Assumed slippage as a fraction of price on market-style fills (stops, time exits), on top of the spread. */
  slippagePct: number;
  /** Half the bid-ask spread as a fraction of price: every fill pays it, limit fills included. */
  spreadPct: number;
  /** Per options contract, each side (exchange and clearing pass-through fees). */
  perContract: number;
  /** SEC fee as a fraction of the sale value, charged on sells only (long exits and short entries). */
  secFeeRate: number;
  /** CAT fee per executed equivalent share, buys and sells (an options contract counts as 100 shares). */
  catPerShare: number;
  /** Broker adds up each trading day's pass-through fees and rounds the total up to the next cent (Alpaca). */
  roundDailyUp: boolean;
  /** Annual borrow cost for short positions, as a fraction (paper only). */
  shortBorrowAnnual: number;
  /** Cash from stock and option sales settles the next business day in a cash account. */
  settlesNextDay: boolean;
}

export interface AccountConfig {
  id: string;
  name: string;
  market: Market;
  strategy: StrategyKind;
  universe: string[];
  startingBalance: number;
  fees: FeeModel;
  allowShort: boolean;
  /** Plain-English note on whether this account's trades could be copied with $100 at Alpaca (crypto, stocks, options). */
  robinhoodNote: string;
  /** "quick" accounts hold minutes to hours; the "control" keeps longer holds to test whether they earn more. */
  role: "quick" | "control";
}

// Alpaca crypto spot, Tier 1 (under $100K 30-day crypto volume): 0.15% maker, 0.25% taker, charged on what you receive.
// Source: Alpaca's "Crypto Spot Trading Fees" docs page (docs.alpaca.markets/docs/crypto-fees, last modified Nov 24, 2026; read Dec 5, 2026).
// All eight coins the bot trades have USD pairs at Alpaca (Alpaca support, "What cryptocurrencies does Alpaca currently support", Mar 2026).
// Prices still come from Coinbase's free public feed; Alpaca's fills can differ slightly from Coinbase's price.
const ALPACA_CRYPTO: FeeModel = {
  makerPct: 0.0015,
  takerPct: 0.0025,
  // Realistic fills: half-spread of 0.06% (BTC and ETH are tighter, XRP and DOGE wider) plus 0.10% slippage on stops and other market exits.
  slippagePct: 0.001,
  spreadPct: 0.0006,
  perContract: 0,
  secFeeRate: 0,
  catPerShare: 0,
  roundDailyUp: false,
  // Alpaca crypto can't short or use margin; borrow modeled on a typical exchange margin rollover (~0.02% per 4 hours), paper only.
  shortBorrowAnnual: 0.0002 * 6 * 365,
  settlesNextDay: false,
};

// Alpaca (Trading API), from the Alpaca Clearing Brokerage Fee Schedule revised Nov 17, 2026:
// $0 commission on stocks. Pass-through fees: SEC fee $0.0000206 x sale value (sells only), FINRA TAF $0,
// CAT fee $0.000003 per share (buys and sells). Alpaca adds a day's fees up and rounds the total up to the next cent.
const ALPACA_STOCKS: FeeModel = {
  makerPct: 0,
  takerPct: 0,
  // Realistic fills: half-spread of 0.02% on these large, busy stocks plus 0.05% slippage on market exits.
  slippagePct: 0.0005,
  spreadPct: 0.0002,
  perContract: 0,
  secFeeRate: 0.0000206,
  catPerShare: 0.000003,
  roundDailyUp: true,
  shortBorrowAnnual: 0.02, // easy-to-borrow large caps; borrow charged at an annual rate / 360 per day
  settlesNextDay: true,
};

// Alpaca options, same fee schedule: $0 commission for retail traders. Per contract, buys and sells:
// Options Regulatory Fee $0.015 + OCC clearing fee $0.025 = $0.04, plus CAT $0.0003 (100 shares x $0.000003).
// SEC fee $0.0000206 x sale value on sells. FINRA TAF $0. Daily total rounded up to the next cent.
const ALPACA_OPTIONS: FeeModel = {
  makerPct: 0,
  takerPct: 0,
  slippagePct: 0,
  spreadPct: 0, // options already buy at the ask and sell at the bid
  perContract: 0.04,
  secFeeRate: 0.0000206,
  catPerShare: 0.000003,
  roundDailyUp: true,
  shortBorrowAnnual: 0,
  settlesNextDay: true,
};

const NO_SHORT_CARRY =
  "Short trades here are paper only: shorting stocks needs a margin account with at least $2,000, and Alpaca crypto can't short. Long trades carry over.";

export const ACCOUNTS: AccountConfig[] = [
  {
    id: "crypto-fast",
    name: "Crypto Fast (VWAP intraday)",
    market: "crypto",
    strategy: "vwap_intraday",
    universe: ["BTC-USD", "ETH-USD", "SOL-USD", "XRP-USD", "DOGE-USD", "ADA-USD", "AVAX-USD", "LINK-USD", "LTC-USD", "BCH-USD", "DOT-USD", "UNI-USD", "AAVE-USD", "SHIB-USD", "PEPE-USD"], // every one also trades on Alpaca (Alpaca support page, March 2026)
    startingBalance: 100,
    fees: ALPACA_CRYPTO,
    allowShort: true,
    robinhoodNote: NO_SHORT_CARRY,
    role: "quick",
  },
  {
    id: "crypto-momentum",
    name: "Crypto Momentum (volume-spike breakouts)",
    market: "crypto",
    strategy: "momentum_intraday",
    universe: ["BTC-USD", "ETH-USD", "SOL-USD", "XRP-USD", "DOGE-USD", "ADA-USD", "AVAX-USD", "LINK-USD", "LTC-USD", "BCH-USD", "DOT-USD", "UNI-USD", "AAVE-USD", "SHIB-USD", "PEPE-USD"],
    startingBalance: 100,
    fees: ALPACA_CRYPTO,
    allowShort: true,
    robinhoodNote: NO_SHORT_CARRY,
    role: "quick",
  },
  {
    id: "stocks-fast",
    name: "Stocks Fast (VWAP intraday, sticky-note style)",
    market: "stock",
    strategy: "vwap_intraday",
    universe: ["SPY", "QQQ", "TQQQ", "NVDA", "TSLA", "AAPL", "AMD", "META", "AMZN", "GOOGL", "MSFT", "PLTR", "INTC", "SOFI", "IBIT"],
    startingBalance: 100,
    fees: ALPACA_STOCKS,
    allowShort: true,
    robinhoodNote: NO_SHORT_CARRY,
    role: "quick",
  },
  {
    id: "stocks-momentum",
    name: "Stocks Momentum (top movers, opening-range breakouts)",
    market: "stock",
    strategy: "momentum_intraday",
    // Fast movers: high-volume names that make big daily moves, so the top gainers and losers come from here.
    universe: ["TSLA", "NVDA", "AMD", "PLTR", "SOFI", "COIN", "MSTR", "SMCI", "MARA", "HOOD", "RIVN", "NIO", "TQQQ", "SOXL", "META"],
    startingBalance: 100,
    fees: ALPACA_STOCKS,
    allowShort: true,
    robinhoodNote: NO_SHORT_CARRY,
    role: "quick",
  },
  {
    id: "options",
    name: "Options Control (longer holds: VWAP trend, buys calls or puts)",
    market: "option",
    strategy: "vwap_options",
    // Underlyings cheap enough that one contract fits a $100 account.
    universe: ["F", "SOFI", "INTC", "AAL", "NIO", "SNAP", "T", "PLTR"],
    startingBalance: 100,
    fees: ALPACA_OPTIONS,
    allowShort: false, // bearish view is expressed by BUYING puts (options approval needed at the broker)
    robinhoodNote: "Buying calls and puts carries over to Alpaca once options trading is approved on the account.",
    // The Control: keeps holding for days to weeks so longer holds can prove (or fail to prove) they earn more.
    // Options suit this best: their wide bid-ask spreads and 15-minute-delayed free quotes punish quick round trips.
    role: "control",
  },
];

/** Tunable parameters per strategy. The learning loop may move these only inside BOUNDS. */
export const DEFAULT_PARAMS: Record<StrategyKind, Record<string, number>> = {
  vwap_intraday: {
    vwapTouchAtr: 0.35, // how close (in ATRs) a bar must come to VWAP to count as a test of it
    minRelVol: 1.1, // bar volume vs its 20-bar average
    rsiLongMin: 50,
    rsiLongMax: 75,
    rsiShortMin: 25,
    rsiShortMax: 50,
    stopAtr: 1.0, // stop distance beyond VWAP, in ATRs
    targetR: 2.0, // profit target as a multiple of risk
    riskPct: 0.01, // fraction of equity risked per trade
    maxPositionPct: 0.5, // cap on one position's size vs equity
    maxOpen: 2,
    dailyLossPct: 0.03,
    maxConsecLosses: 3,
    maxHoldBars: 48, // 4 hours (counted in 5-minute steps at any bar size); stocks also flatten before the 8:00 PM pause
    watchlistSize: 4,
  },
  momentum_intraday: {
    breakoutBars: 12, // breakout above the last hour's high (12 five-minute bars; scaled for 1-minute bars)
    spikeRelVol: 2.0, // volume spike: bar volume at least 2x its 20-bar average
    maxExtAtr: 3.0, // skip if price is already more than 3 ATR from VWAP (too stretched to chase)
    rsiLongMax: 85,
    rsiShortMin: 15,
    stopAtr: 1.5,
    targetR: 2.0,
    riskPct: 0.01,
    maxPositionPct: 0.5,
    maxOpen: 2,
    dailyLossPct: 0.03,
    maxConsecLosses: 3,
    maxHoldBars: 36, // 3 hours (counted in 5-minute steps)
    moversSize: 4, // stocks: watch the top 4 movers (biggest % move since yesterday's close)
    orbMinutes: 30, // stocks: opening range is the first 30 minutes after 9:30 AM
  },
  vwap_trend_daily: {
    vwapPeriod: 20,
    rsi2Long: 15,
    rsi2Short: 85,
    stopAtr: 2.0,
    maxHoldDays: 10,
    positionPct: 0.3,
    maxOpen: 3,
    dailyLossPct: 0.04,
    maxConsecLosses: 3,
  },
  vwap_trend_6h: {
    channel: 20,
    vwapPeriod: 20,
    exitChannel: 10,
    stopAtr: 2.5,
    riskPct: 0.02,
    maxPositionPct: 0.5,
    maxOpen: 2,
    dailyLossPct: 0.04,
    maxConsecLosses: 3,
  },
  vwap_options: {
    minDte: 14,
    maxDte: 45,
    maxPremiumPct: 0.6, // one contract's cost may be up to 60% of the account
    minDelta: 0.3,
    maxDelta: 0.65,
    takeProfitPct: 0.5,
    stopLossPct: 0.35,
    exitDte: 5,
    vwapPeriod: 20,
    dailyLossPct: 0.2, // one stopped-out contract ends the day
    maxConsecLosses: 2,
  },
};

export const BOUNDS: Record<string, [min: number, max: number, step: number]> = {
  vwapTouchAtr: [0.15, 0.8, 0.05],
  minRelVol: [0.3, 2.0, 0.1],
  rsiLongMin: [40, 60, 2],
  rsiLongMax: [65, 85, 2],
  rsiShortMin: [15, 35, 2],
  rsiShortMax: [40, 60, 2],
  stopAtr: [0.5, 3.0, 0.25],
  targetR: [1.0, 4.0, 0.25],
  rsi2Long: [5, 30, 5],
  rsi2Short: [70, 95, 5],
  maxHoldDays: [3, 20, 1],
  channel: [10, 40, 2],
  exitChannel: [5, 20, 1],
  takeProfitPct: [0.2, 1.5, 0.1],
  breakoutBars: [6, 36, 2],
  spikeRelVol: [1.0, 4.0, 0.25],
  chopMinEr: [0, 0.2, 0.02], // trend filter: below this efficiency the market counts as choppy
  maxExtAtr: [1.5, 5.0, 0.5],
  stopLossPct: [0.2, 0.6, 0.05],
};

/** Daily loss stop and position caps are safety rails: the learning loop never touches them. */
export const LOCKED_PARAMS = new Set(["riskPct", "maxPositionPct", "maxOpen", "dailyLossPct", "maxConsecLosses", "positionPct", "maxPremiumPct"]);

export function accountById(id: string): AccountConfig {
  const a = ACCOUNTS.find((x) => x.id === id);
  if (!a) throw new Error(`unknown account ${id}`);
  return a;
}
