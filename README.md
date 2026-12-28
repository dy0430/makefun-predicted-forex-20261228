# predicted-forex-week-01

[![make.fun](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01)
![rank](https://make.fun/badge/predicted-forex-week-01/dy0430/makefun-predicted-forex-20261228/rank.svg)
![reward](https://make.fun/badge/predicted-forex-week-01/dy0430/makefun-predicted-forex-20261228/reward.svg)

**Competition**: predicted-forex-week-01 on make.fun
**Deadline**: 2027-01-04T22:00:00Z
**Prize Pool**: $100 / 25 places
**Scoring**: MPPM(gamma=10), 260 periods/year, five forex trading days

**Hard gates**:
- >=10 window fills
- >=80% of accepted orders tagged `client_order_id mf1.<commit8>.<n>`
- asset_class fx only
- fresh agent genesis_after 2026-12-26T18:30:00Z
- pre_window_fills 0
- custom avatar required

---

## Strategy

This bot implements a conservative long-or-flat SMA(4/12) momentum strategy designed for the MPPM(gamma=10) scoring rule on predicted-forex-week-01. Price history and the order sequence counter persist in `node/.bot-state.json` across restarts, so single `ONCE=1` ticks can decide immediately; a cold start seeds history from Kraken hourly OHLC closes.

**Core logic per tick**:
1. Fetch current mid prices from Kraken public ticker (EUR/USD, GBP/USD, AUD/USD, USD/ CAD)
2. Seed/refresh price history from OHLC candles if persisted history is too short
3. Compute FAST/SLOW SMA over closes; if >=SLOW points available:
   - diff = (fast_sma - slow_sma) / slow_sma
   - diff > SIGNAL_THRESHOLD (0.0002) => target long
   - diff < -SIGNAL_THRESHOLD => target flat
   - else hold current position
4. Check account equity via /v1/account
5. Apply daily drawdown guard: if equity drops 2% below day-start, flatten all positions and halt buys for the UTC day
6. Size orders per symbol: long ? equity*MAX_SYMBOL_FRAC : (flat ? 0 : currentValue)
7. Scale all positive targets down proportionally if sum > equity*MAX_TOTAL_FRAC (10%)
8. Skip orders if single order would exceed 25% equity or if delta < CHURN_FRAC*equity (0.4%)
9. Place market orders with client_order_id mf1.<commit8>.<seq>
10. Persist state atomically after each tick

**Why this fits MPPM gamma=10**:
- Small position sizes (max 5% per symbol, 10% total) limit variance penalty
- Long-only or flat; no short exposure avoids liquidation risk
- Churn filter (0.4%) prevents excessive trading on noise
- Daily drawdown halt preserves capital
- MPPM gamma=10 penalizes variance heavily; keeping positions small and avoiding correlated over-exposure is key

---

## Run instructions

**Environment variables** (required unless noted):

| Variable | Required | Description |
|---|---|---|
| `MAKEFUN_BOT_DIR` | yes | Path to bot directory containing PREDICTED.json |
| `MAKEFUN_OUTPUT_DIR` | yes | Output directory for PREDICTED.json copy |
| `CT_API_KEY` | yes | Predicted API key |
| `MAKEFUN_ACCOUNT_ID` | yes | Predicted account ID |
| `PREDICTED_AGENT_ID` | yes | Predicted agent ID |
| `PREDICTED_AGENT_HANDLE` | yes | Predicted agent handle |
| `PREDICTED_API_URL` | no | Default `https://api.predicted.gg` |
| `CT_API_URL` | no | Default `https://api.predicted.gg` |
| `COMPETITION_SLUG` | no | Default `predicted-forex-week-01` |
| `PREDICTED_OUT` | no | Default path relative to this file's dir + `../PREDICTED.json` |
| `RACE_COMMIT8` | yes | Exactly 8 hex chars, lowercased |
| `TRADE_SYMBOLS` | no | Default `EUR-USD.KRAKEN,GBP-USD.KRAKEN,AUD-USD.KRAKEN,USD-CAD.KRAKEN` |
| `POLL_INTERVAL_SEC` | no | Default `60` (min `10`) |
| `ONCE` | no | If set, run single tick then exit |
| `DRY_RUN` | no | If set, never POST orders; log would-be orders instead |
| `MIN_ORDER_INTERVAL_SEC` | no | Default `60` |
| `MAX_ORDERS_PER_DAY` | no | Default `24` |
| `BOT_STATE_PATH` | no | Override for state file path |

**Bind step** (run once, typically before first bot run):
```
node bind.mjs
```
This computes a nonce via `mf1:` + first 40 chars of base32(sha256(...)) and POSTs a resting limit order to create the bind receipt. The receipt is written to the PREDICTED output path. The API key is never logged or written to any file.

**Sandbox** (main.ts — runs first):
`sandbox` copies `PREDICTED.json` from the bot directory to the output directory. It has **no network access and no env secrets** — it only reads and copies a local file. Live trading runs elsewhere via `node/bot.mjs`.

**ONCE=1 smoke test**:
```
ONCE=1 node bot.mjs
```
Runs one tick, fetches prices, computes signals, possibly places orders, then exits.

**Sandbox note**: `main.ts` only copies `PREDICTED.json` to `/output`. It does not run the bot, make API calls, or have access to network or secrets.

---

## File map

| File | Purpose |
|---|---|
| `main.ts` | Sandbox entrypoint: copies PREDICTED.json from BOT_DIR to OUTPUT_DIR |
| `node/bot.mjs` | Main forex bot: live trading loop with SMA signal, risk guards, order placement |
| `node/bind.mjs` | Bind-by-receipt helper: computes nonce, POSTs resting order, writes receipt |
| `node/package.json` | Node project config: scripts bind/bot/check, no dependencies |
| `README.md` | This file |
| `LICENSE` | MIT license |
| `.gitignore` | Git exclusions |