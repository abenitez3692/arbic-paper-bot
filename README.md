# ARBIC paper trading bot

**Simulated money only.** No broker or exchange connection, no trading keys, no real orders. It reads free public prices and trades five $100 paper accounts:

- Crypto, quick trades (VWAP, intraday)
- Crypto, rides bigger moves (6-hour bars)
- Stocks, quick trades during the day (VWAP)
- Stocks, holds for days (daily bars)
- Options, one call or put at a time

Ten methods found on GitHub are rebuilt from their rules and tested next to VWAP in a strategy lab; the best three per market also trade inside the quick accounts.

## Where it runs
- **Now:** its own Netlify project on the free plan, checking every 15 minutes. The dashboard sits at a secret address with a password.
- **Later:** your own computer, second by second. See `docs/RUN-ON-YOUR-COMPUTER.md`.

Netlify builds and deploys every update to `main` (15 credits each), so updates are batched.
