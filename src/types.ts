// Shared types. PAPER ONLY: nothing in this project places, routes or sends a real order.

export type Market = "crypto" | "stock" | "option";
export type Side = "long" | "short";
export type RunMode = "live" | "backtest";

/** One price bar. `t` is the bar's open time in epoch milliseconds (UTC). */
export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/** Indicator readings captured at the moment a decision was made. */
export type Readings = Record<string, number | string | boolean>;

export interface OptionContractRef {
  /** OCC-style symbol, e.g. F261218C00012000 */
  occ: string;
  underlying: string;
  type: "call" | "put";
  strike: number;
  expiry: string; // YYYY-MM-DD
  /** "quoted" = real delayed bid/ask from Cboe; "modeled" = Black-Scholes estimate (backtest or feed outage). */
  pricing: "quoted" | "modeled";
}

export interface Position {
  id: string;
  symbol: string;
  market: Market;
  side: Side;
  qty: number; // shares / coins / contracts (fractional allowed for stock & crypto)
  entryPrice: number; // per share/coin, or per-contract premium per share for options
  entryTime: number;
  stop: number;
  target: number | null;
  initialRisk: number; // price distance entry -> stop at entry
  entryReason: string;
  entryReadings: Readings;
  feesPaid: number;
  borrowPaid: number;
  lastBorrowAccrual: number;
  breakevenArmed: boolean;
  /** Part of the position already sold at the first profit level (scale-out). */
  partialTaken?: boolean;
  /** Take-profit ladder: rungs already sold, and the size before the first rung. */
  ladderDone?: number;
  qty0?: number;
  bestPrice: number; // most favourable price seen (for max favourable excursion)
  worstPrice: number;
  option?: OptionContractRef;
  /** Which strategy opened it (lab strategies and the fast accounts' top-3 picks). Absent = the account's own rules. */
  strategyId?: string;
}

export interface Trade {
  id: string;
  strategyId?: string;
  accountId: string;
  mode: RunMode;
  symbol: string;
  market: Market;
  side: Side;
  qty: number;
  entryPrice: number;
  exitPrice: number;
  entryTime: number;
  exitTime: number;
  holdMinutes: number;
  grossPnl: number;
  fees: number;
  borrowCost: number;
  netPnl: number;
  returnPct: number; // net P&L as % of capital used
  rMultiple: number;
  entryReason: string;
  exitReason: string;
  entryReadings: Readings;
  exitReadings: Readings;
  maxFavorablePct: number;
  maxAdversePct: number;
  paramsVersion: number;
  carriesToRobinhood: boolean;
  option?: OptionContractRef;
}

export interface CashFlow {
  time: number;
  kind: "deposit" | "withdrawal";
  amount: number;
  note: string;
}

export interface MissedSignal {
  time: number;
  accountId: string;
  symbol: string;
  side: Side;
  /** The single rule that blocked an otherwise-valid setup. */
  blockedBy: string;
  price: number;
  readings: Readings;
  /** Filled in later: what would have happened with the account's normal stop and target. */
  outcome?: "would_win" | "would_lose" | "flat";
  outcomeR?: number;
  resolvedAt?: number;
}

export interface EquityPoint {
  t: number;
  equity: number;
}

export interface CoinReading {
  symbol: string;
  price: number;
  /** Bar volume vs its 20-bar average (rule: at least minRelVol, or spikeRelVol for momentum). */
  relVol: number;
  /** Trend straightness 0 to 1 (rule: at least 0.12, below that counts as choppy). */
  trend: number;
  rsi: number;
  /** Distance from VWAP in ATRs (VWAP setups need a touch within vwapTouchAtr). */
  vwapAtr: number;
  verdict: string;
}

export interface CheckDiag {
  at: number;
  /** "own" = its own market, "crypto shift" = trading crypto while its market is closed, "closed" = nothing to trade. */
  mode: "own" | "crypto shift" | "closed";
  pricesOk: number;
  pricesOf: number;
  bars: number;
  setups: number;
  oneAway: number;
  opened: number;
  blocks: Record<string, number>;
  coins: CoinReading[];
  note: string;
}

export interface AccountState {
  id: string;
  mode: RunMode;
  startingBalance: number;
  cash: number;
  positions: Position[];
  trades: Trade[];
  cashFlows: CashFlow[];
  missed: MissedSignal[];
  equityCurve: EquityPoint[];
  dayKey: string; // trading day the counters below belong to
  dayStartEquity: number;
  consecutiveLosses: number;
  haltedReason: string | null;
  paramsVersion: number;
  lastPrices: Record<string, number>;
  /** Pass-through fees of the current trading day (Alpaca rounds each day's total up to the next cent). */
  regFees?: { day: string; accrued: number; charged: number };
  /** Sale proceeds not yet settled (cash account, next business day). */
  unsettled: { amount: number; settlesAt: number }[];
  /** Close time of the last bar processed, per symbol / step stream. */
  lastProcessed: Record<string, number>;
  seq: number;
  /** Today's "sticky note": the symbols the fast stock account is allowed to trade. */
  watchlist: { day: string; symbols: string[]; scores?: Record<string, number> };
  /** What the last check saw: bars checked, setups found, what blocked them, and each coin's readings vs the rules. */
  lastCheck?: CheckDiag;
  /** Beat-the-market score: the price of the benchmark (BTC-USD or SPY) when this account started, and now. */
  bench?: { symbol: string; startPrice: number; startAt: number; lastPrice: number; lastAt: number };
  /** Limit entries waiting for a pullback fill (the limit-entry rule). Cancelled if not filled in time. */
  pending?: import("./entryexit.ts").PendingEntry[];
  /** Research replays only (sweep, researcher, rule test): the -25% kill switch is off so the whole window is measured. */
  research?: boolean;
}

export interface ParamChange {
  version: number;
  time: number;
  accountId: string;
  changed: Record<string, { from: number; to: number }>;
  reason: string;
  tuneBefore: Metrics;
  tuneAfter: Metrics;
  validateBefore: Metrics;
  validateAfter: Metrics;
  adopted: boolean;
}

export interface Metrics {
  trades: number;
  wins: number;
  netPnl: number;
  winRate: number;
  maxDrawdownPct: number;
  profitFactor: number;
  score: number;
}

export interface Health {
  /** When the bot first started (uptime is measured from here). */
  startedAt: number;
  /** When the current process started, and how many times it has restarted. */
  lastRestartAt: number;
  restarts: number;
  lastTickAt: number;
  ticks: number;
  failedTicks: number;
  lastErrors: { time: number; source: string; message: string }[];
  feeds: Record<string, { ok: boolean; at: number; note: string }>;
}

export interface BotState {
  /** Accounts that were replaced (kept for the record, no longer traded). */
  retired?: Record<string, AccountState>;
  schema: 1;
  live: Record<string, AccountState>;
  backtest: Record<string, AccountState> | null;
  backtestMeta: { ranAt: number; from: number; to: number; note: string; bench?: Record<string, number | null> } | null;
  /** Fresh-weeks retest: each account replayed with today's settings on the 30 days BEFORE the days those settings were tuned on. */
  holdout?: Record<string, AccountState> | null;
  holdoutMeta?: { ranAt: number; windows: Record<string, { from: number; to: number }>; bench: Record<string, number | null>; note: string } | null;
  /** The lab strategies replayed on the 30 days before the ranking window (unseen by the ranking). */
  labHoldout?: Record<string, AccountState> | null;
  /** High-selectivity test accounts (paper): the fast accounts' rules, trading only when every signal agrees. */
  shadow?: Record<string, AccountState>;
  shadowBacktest?: Record<string, AccountState> | null;
  shadowHoldout?: Record<string, AccountState> | null;
  params: Record<string, Record<string, number>>;
  paramHistory: ParamChange[];
  /** Lab rule switches the rule test turned on (revertGate: mean reversion only in choppy markets). */
  labRules?: Record<string, number>;
  /** Latest entry/exit rule test: each rule replayed on/off after fees, and which were kept. */
  ruleTest?: import("./ruletest.ts").RuleTestReport | null;
  /** Latest crypto tuning sweep (every 6 hours): every version tested and which one went live. */
  sweep?: import("./sweep.ts").SweepReport | null;
  /** The researcher/critic log: one rule changed per pass, kept, rejected, killed, reverted or confirmed. */
  mutations?: import("./mutate.ts").MutationEntry[];
  /** The HOLD/FLAT desk: two paper books on the same Bitcoin candles and fees. */
  desk?: import("./desk.ts").DeskReport | null;
  /** The new-coin gate pipeline's own $100 paper account (DexScreener listings). */
  newcoins?: import("./newcoins.ts").NewCoinBook;
  /** The news agent's latest reading: free crypto headlines and the Fear & Greed index. */
  intel?: import("./agents.ts").Intel | null;
  /** Today's stock movers the stock accounts scan on top of their fixed lists. */
  movers?: import("./movers.ts").MoversState | null;
  /** The Alpaca practice (paper) account mirror: orders copied from the simulator and their real fills. */
  alpaca?: import("./alpaca.ts").AlpacaState | null;
  health: Health;
  /** Last New York date each daily job ran, so a restart never runs a job twice. */
  jobs: Record<string, string>;
  /** Strategy lab: one paper account per GitHub strategy and market (live run). */
  lab: Record<string, AccountState>;
  /** The lab's 30-day backtest, and the ranking built from it. */
  labBacktest: Record<string, AccountState> | null;
  labRanking: import("./lab.ts").LabRanking | null;
  /** Results of dashboard requests (withdrawals, re-runs) applied by the bot, newest first. */
  requestLog: { at: number; kind: string; ok: boolean; message: string }[];
  /** The dashboard's live feed: what each check did, newest last. */
  activity?: import("./activity.ts").ActivityEvent[];
  /** The agent team's latest reading for the dashboard. */
  agentBoard?: import("./activity.ts").AgentBoard | null;
  /** Liquidation Hunter: two shadow paper accounts, the cascade fits, the walk-forward test and which version is promoted. */
  liq?: import("./liqlive.ts").LiqState;
  /** Feed bookkeeping: the last tuning sweep already written to the feed. */
  activitySeen?: { sweepAt: number };
}
