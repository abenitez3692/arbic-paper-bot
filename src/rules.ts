// The rules in plain English, shown on the dashboard. Numbers in {braces} are filled in
// from the account's current settings, so the page always matches what the bot actually does.

export interface RuleSheet {
  accountId: string;
  title: string;
  idea: string;
  entries: string[];
  exits: string[];
  risk: string[];
  approximated: string[];
  sources: string[];
}

const COMMON_RISK = [
  "Every account is paper money only. No order is ever sent anywhere.",
  "No borrowing to trade bigger: total positions can never be worth more than the account.",
  "Shorts set aside cash equal to the position and pay a daily borrow fee, like a real broker.",
  "Trades get smaller when prices swing harder than usual (down to half size), and after a 10% drop from the account's high (half size) or a 20% drop (quarter size). Options skip the drop brake.",
  "No new trades while price drifts sideways, on inflation-report days from 8:00 to 10:30 AM, or on Fed decision days from 1:00 to 4:30 PM New York time.",
];

const DAILY_STOP = "If the account is down {dailyLossPct}% on the day, or loses {maxConsecLosses} trades in a row, it stops opening trades until the next day.";

export const RULES: RuleSheet[] = [
  {
    accountId: "crypto-fast",
    title: "Crypto Fast: VWAP intraday",
    idea: "Trade with the day's VWAP (the average price weighted by volume since midnight UTC). Buy dips that hold VWAP when Bitcoin is strong; short pops that fail at VWAP when Bitcoin is weak.",
    entries: [
      "Long setup: price dips to within {vwapTouchAtr} ATR of VWAP and closes above it, or crosses back above it.",
      "Short setup: price pops to within {vwapTouchAtr} ATR of VWAP and closes below it, or crosses back below it.",
      "All five checks must agree: Bitcoin on the same side of its VWAP and of yesterday's close (market bias); price on the right side of yesterday's close (key level); 9 EMA above 20 EMA for longs, below for shorts; volume at least {minRelVol}x its 20-bar average; RSI(14) between {rsiLongMin} and {rsiLongMax} for longs, {rsiShortMin} and {rsiShortMax} for shorts.",
      "If exactly one check fails, the setup is logged as a missed opportunity and graded later.",
    ],
    exits: [
      "Stop: {stopAtr} ATR beyond VWAP. Target: {targetR}x the risk.",
      "At +1x risk the stop moves to the entry price (breakeven).",
      "After breakeven, sell when momentum changes: price closes back across VWAP or the 9 EMA crosses the 20 EMA.",
      "Time stop: out after 4 hours.",
      "Stops and targets are checked on every live Coinbase price, not just every 5 minutes.",
    ],
    risk: ["Each trade risks {riskPct}% of the account if the stop is hit, and uses at most {maxPositionPct}% of it.", "At most {maxOpen} trades open at once.", DAILY_STOP, ...COMMON_RISK],
    approximated: ["Shorts are paper only: Coinbase spot trading can't short. Long trades carry over."],
    sources: [
      "VWAP as the institutional benchmark price: Berkowitz, Logue & Noser, 'The Total Cost of Transactions on the NYSE', Journal of Finance, 1988.",
      "Trading pullbacks to VWAP with the trend: Brian Shannon, 'Maximum Trading Gains with Anchored VWAP', 2023.",
      "Sizing by risk and R-multiples: Van K. Tharp, 'Trade Your Way to Financial Freedom'.",
      "Fees: Coinbase Advanced US entry tier (under $10K a month), 0.50% maker / 0.90% taker since Sep 16, 2026, as reported by CryptoDaily; Coinbase's own fee page couldn't be opened from here, so confirm it in Coinbase before trading real money.",
    ],
  },
  {
    accountId: "crypto-momentum",
    title: "Crypto Momentum: volume-spike breakouts",
    idea: "Jump on coins that suddenly pop: a breakout to a new 1-hour high (or low) on a volume spike, then get out within a few hours.",
    entries: [
      "Long: a 5-minute close above the highest high of the last {breakoutBars} bars (1 hour), on volume at least {spikeRelVol}x its 20-bar average.",
      "Short: a close below the lowest low of the last {breakoutBars} bars, on the same volume spike.",
      "Also needed: price on the right side of today's VWAP, 9 EMA above 20 EMA for longs (below for shorts), RSI not past {rsiLongMax} for longs or under {rsiShortMin} for shorts, price no more than {maxExtAtr} ATR from VWAP, and Bitcoin not trending against the trade.",
      "Coins: BTC, ETH, SOL, XRP, DOGE, ADA, AVAX and LINK.",
    ],
    exits: [
      "Stop just past the breakout level or {stopAtr} ATR, whichever is closer, so a failed breakout gets out fast. Target: {targetR}x the risk.",
      "At +1x risk the stop moves to the entry price. After that it sells as soon as price closes back across the 9 EMA.",
      "Time stop: out after 3 hours, no matter what.",
    ],
    risk: ["Each trade risks {riskPct}% of the account, using at most {maxPositionPct}% of it.", "At most {maxOpen} trades open at once.", DAILY_STOP, ...COMMON_RISK],
    approximated: ["Shorts are paper only: Coinbase spot trading can't short. Long trades carry over."],
    sources: ["Breakouts on volume: William O'Neil, 'How to Make Money in Stocks' (volume confirms a breakout).", "Fees: Coinbase Advanced US entry tier (under $10K a month), 0.50% maker / 0.90% taker since Sep 16, 2026, as reported by CryptoDaily; Coinbase's own fee page couldn't be opened from here, so confirm it in Coinbase before trading real money. Quick trades pay these often, so the 30-day test shows whether the moves are big enough to cover them."],
  },
  {
    accountId: "stocks-fast",
    title: "Stocks Fast: VWAP intraday, sticky-note style",
    idea: "tradertvshawn-style day trading: each morning pick the few stocks most in play, then trade only VWAP holds and rejections in the direction of the overall market.",
    entries: [
      "Sticky note: at the start of each trading day, rank the list by opening gap times first-15-minute volume versus normal, and keep the top {watchlistSize}.",
      "Same five checks as Crypto Fast, with QQQ as the market-bias gauge and yesterday's close as the key level.",
      "Trades the 23/5 stock hours (from Dec 6, 2026): Sunday 9:00 PM to Friday 8:00 PM ET, with a pause from 8:00 to 9:00 PM. VWAP resets at the start of each trading day (8:00 PM the evening before). No new trades from 7:30 to 9:15 PM. Fractional shares allowed.",
    ],
    exits: ["Same stop, target, breakeven and momentum exits as Crypto Fast.", "Everything is closed by 7:55 PM, before the daily pause. A trade is also closed after 4 hours.", "Stops and targets are checked on live quotes every 15 seconds."],
    risk: ["Each trade risks {riskPct}% of the account, using at most {maxPositionPct}% of it.", "Sale cash settles the next business day (cash account rules).", DAILY_STOP, ...COMMON_RISK],
    approximated: [
      "Shawn picks names by catalysts (news, earnings day 2-3, short interest) and draws his own key levels. The bot can't read news, so it uses gap x volume to find stocks in play and yesterday's close as the key level.",
      "'Feel of the market' is approximated by QQQ versus its VWAP and yesterday's close.",
      "Overnight prices come from the free Yahoo feed. If it has no overnight stock prices, the account trades crypto overnight instead (see below).",
      "Shorts are paper only: shorting stocks needs a margin account with at least $2,000.",
    ],
    sources: ["tradertvshawn's public posts on X (sticky-note watchlist, VWAP, hold until momentum changes).", "Brian Shannon, 2023.", "Fees: Alpaca Clearing Brokerage Fee Schedule (Nov 17, 2026): $0 commission, SEC fee $0.0000206 x sale value on sells, CAT fee $0.000003 per share on buys and sells, FINRA TAF $0. Alpaca rounds each day's total up to the next cent."],
  },
  {
    accountId: "stocks-momentum",
    title: "Stocks Momentum: top movers and opening-range breakouts",
    idea: "Trade the day's biggest movers: buy the top gainers when they break out, short the top losers when they break down, and be out the same day.",
    entries: [
      "Every 5 minutes it ranks 15 fast movers (TSLA, NVDA, AMD, PLTR, SOFI, COIN, MSTR, SMCI, MARA, HOOD, RIVN, NIO, TQQQ, SOXL, META) by how far they've moved since yesterday's close, and watches the top {moversSize}.",
      "Opening-range breakout: after the first {orbMinutes} minutes (9:30 to 10:00 AM), a close above that range's high (or below its low).",
      "Or a breakout to a new 1-hour high (or low), {breakoutBars} five-minute bars.",
      "Both need a volume spike of at least {spikeRelVol}x normal, price on the right side of VWAP, the 9 EMA on the right side of the 20 EMA, and the trade in the direction of the day's move (gainers long, losers short).",
      "New trades from 9:45 AM to 3:30 PM New York time only.",
    ],
    exits: [
      "Stop just past the breakout level or {stopAtr} ATR, whichever is closer. Target: {targetR}x the risk.",
      "At +1x risk the stop moves to the entry price, then it sells when price closes back across the 9 EMA.",
      "Out after 3 hours, and always flat by 3:55 PM: never held overnight.",
    ],
    risk: ["Each trade risks {riskPct}% of the account, using at most {maxPositionPct}% of it.", "At most {maxOpen} trades open at once.", DAILY_STOP, ...COMMON_RISK],
    approximated: ["Real traders pick movers from news and pre-market scanners. The bot can't read news, so it ranks a fixed list of fast movers by their move since yesterday's close.", "Shorts are paper only: shorting stocks needs a margin account with at least $2,000."],
    sources: ["Opening-range breakout: Toby Crabel, 'Day Trading with Short Term Price Patterns and Opening Range Breakout', 1990.", "Fees: Alpaca Clearing Brokerage Fee Schedule (Nov 17, 2026): $0 commission, SEC fee $0.0000206 x sale value on sells, CAT fee $0.000003 per share on buys and sells, FINRA TAF $0. Alpaca rounds each day's total up to the next cent."],
  },
  {
    accountId: "options",
    title: "Options (Control): VWAP trend, one contract, longer holds",
    idea: "The Control account: it keeps holding for days to weeks while the other four trade quick moves, so you can see on profit after fees whether longer holds earn more. Buy one call when a cheap stock is trending up on the daily chart and above today's VWAP; buy one put when it's trending down and below.",
    entries: [
      "Daily trend: close above the 20-day VWAP with 9 EMA over 20 EMA (calls), or the reverse (puts).",
      "Confirmation: price on the same side of today's VWAP. Checked every 30 minutes, 10:00 AM to 3:30 PM ET.",
      "Contract: {minDte} to {maxDte} days out, delta {minDelta} to {maxDelta}, costs at most {maxPremiumPct}% of the account, tight spread, real open interest.",
    ],
    exits: ["Take profit at +{takeProfitPct}%, stop at -{stopLossPct}%.", "Sell with {exitDte} days left, before time decay speeds up.", "Sell if the daily trend flips."],
    risk: ["Only buys calls and puts, so the most it can lose is what it paid.", "One contract at a time.", DAILY_STOP, ...COMMON_RISK],
    approximated: [
      "Live prices come from Cboe's free feed, which is 15 minutes delayed.",
      "Backtest option prices are MODELED (Black-Scholes from realized volatility plus a 5% spread), because free historical option quotes don't exist.",
      "Buying calls and puts needs options approval on the Alpaca account. Fees per contract, buys and sells: Options Regulatory Fee $0.015 + OCC clearing $0.025 + CAT $0.0003, plus the SEC fee on sales. $0 commission for retail traders.",
    ],
    sources: ["Alpaca Clearing Brokerage Fee Schedule, revised Nov 17, 2026.", "Black-Scholes pricing model (1973)."],
  },
];

/** Off-hours rule: each stock and options account trades crypto while its own market is closed. */
const CRYPTO_SHIFT_OPTIONS =
  "While the options market is closed (4:00 PM to 9:20 AM New York, and all weekend), this account trades crypto with the Crypto Fast rules and fees. Any crypto trade still open is closed at 9:20 AM so the account starts the day back in its own market. Market holidays are not counted as closed yet.";
const CRYPTO_SHIFT_STOCKS =
  "Stocks trade almost around the clock from Dec 6, 2026, so this account trades crypto only while stocks are closed: Friday 8:00 PM to Sunday 9:00 PM, and the 8:00 to 9:00 PM pause Monday to Thursday, with the Crypto Fast rules and fees. Any crypto trade still open is closed 10 minutes before stocks reopen. Market holidays are not counted as closed yet.";
const CRYPTO_SHIFT_REGULAR =
  "Outside regular stock hours (4:00 PM to 9:20 AM New York, and all weekend), this account trades crypto with the Crypto Fast rules and fees. Any crypto trade still open is closed at 9:20 AM. Market holidays are not counted as closed yet.";
for (const r of RULES) {
  if (r.accountId === "options") r.entries.push(CRYPTO_SHIFT_OPTIONS);
  if (r.accountId === "stocks-fast") r.entries.push(CRYPTO_SHIFT_STOCKS);
  if (r.accountId === "stocks-momentum") r.entries.push(CRYPTO_SHIFT_REGULAR);
}


/** Fills {name} with the account's current setting (risk settings shown as percents). */
export function fillRule(text: string, params: Record<string, number>): string {
  const pctKeys = new Set(["riskPct", "maxPositionPct", "dailyLossPct", "positionPct", "maxPremiumPct", "takeProfitPct", "stopLossPct"]);
  return text.replace(/\{(\w+)\}/g, (m, k: string) => {
    const v = params[k];
    if (v == null) return m;
    return pctKeys.has(k) ? String(Math.round(v * 1000) / 10) : String(v);
  });
}
