# ARBIC paper trading bot

**Simulated money only.** No real orders and no real-money broker connection. Optional: every simulator trade can be copied to a free Alpaca paper (practice) account, locked to Alpaca's paper address and to paper keys only (see `src/alpaca.ts`). It reads free public prices and trades five $100 paper accounts:

- Crypto Fast: quick VWAP trades, out within 4 hours
- Crypto Momentum: volume-spike breakouts, out within 3 hours
- Stocks Fast: quick VWAP trades, out within 4 hours
- Stocks Momentum: today's top movers and opening-range breakouts, out within 3 hours, flat by 3:55 PM
- Options Control: longer holds (one call or put at a time), kept as the comparison for the four quick accounts

Nothing is held for days. The dashboard's grades tab compares the quick accounts with the Control on profit after fees.

Ten methods found on GitHub are rebuilt from their rules and tested next to VWAP in a strategy lab; the best three per market also trade inside the quick accounts.

## Where it runs
- **Before:** its own Netlify project on the free plan, checking every 15 minutes (removed Dec 5).
- **Now:** your own computer, second by second, with 1-minute checks: `npm install && npm start`. Step-by-step guide: `docs/RUN-ON-YOUR-COMPUTER.md`.

Netlify builds and deploys every update to `main` (15 credits each), so updates are batched.

## Practice mode (Dec 5, 2026, on request)
Crypto Fast runs its loosest settings until midnight New York (05:00 UTC Dec 6): thin volume and choppy markets allowed, no losing-streak pause (the daily loss limit stays on), and up to 3 practice trades, one new one per check. Each practice trade says "Practice mode" in its reason, has a stop (the wider of 1.5 ATR and 1%), a 2R target, sells half at +1R and trails the rest, and closes after 4 hours at most. The learning loop ignores them. Settings in `src/practice.ts`. Paper money only.
