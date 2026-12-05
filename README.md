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
- **Now:** its own Netlify project on the free plan, checking every 15 minutes. The dashboard sits at a secret address with a password.
- **Later:** your own computer, second by second, with 1-minute checks. See `docs/RUN-ON-YOUR-COMPUTER.md`.

Netlify builds and deploys every update to `main` (15 credits each), so updates are batched.
