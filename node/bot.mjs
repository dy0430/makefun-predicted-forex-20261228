import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import { fileURLToPath } from "node:url";

// ── env validation ──────────────────────────────────────────────
const CT_API_KEY = process.env.CT_API_KEY;
if (!CT_API_KEY) throw new Error("CT_API_KEY required");

const RACE_COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
if (!RACE_COMMIT8 || !/^[0-9a-f]{8}$/.test(RACE_COMMIT8)) {
  throw new Error(`RACE_COMMIT8 required, exactly 8 hex chars, got: ${RACE_COMMIT8}`);
}

const PREDICTED_API_URL = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");
const CT_API_URL = (process.env.CT_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");

const SYMBOLS_DEFAULT = "EUR-USD.KRAKEN,GBP-USD.KRAKEN,AUD-USD.KRAKEN,USD-CAD.KRAKEN";
const TRADE_SYMBOLS = (process.env.TRADE_SYMBOLS || SYMBOLS_DEFAULT).split(",").map(s => s.trim()).filter(s => s);

const POLL_INTERVAL_SEC = Math.max(10, Number(process.env.POLL_INTERVAL_SEC) || 60);
const ONCE = process.env.ONCE; // non-empty = one tick then exit
const DRY_RUN = process.env.DRY_RUN; // non-empty = never POST, log would-be order
const MIN_ORDER_INTERVAL_SEC = Math.max(0, Number(process.env.MIN_ORDER_INTERVAL_SEC) || 60);
const MAX_ORDERS_PER_DAY = Math.max(1, Number(process.env.MAX_ORDERS_PER_DAY) || 24);

const BOT_STATE_PATH = process.env.BOT_STATE_PATH;
const botUrl = import.meta.url;
let statePath;
if (BOT_STATE_PATH) statePath = BOT_STATE_PATH;
else {
  const p = new URL(botUrl).pathname;
  statePath = path.join(path.dirname(p), ".bot-state.json");
}

// ── helpers ─────────────────────────────────────────────────────

function krakenPair(sym) {
  const name = sym.replace(/\.KRAKEN$/, "");
  const [base, quote] = name.split("-");
  return `${base}/${quote}`;
}

function loadState() {
  try {
    const txt = fs.readFileSync(statePath, "utf8");
    const obj = JSON.parse(txt);
    const seq = Number(obj.seq) || 0;
    const history = obj.history || {};
    const dayKey = obj.dayKey || null;
    const dayStartEquity = Number(obj.dayStartEquity) || 0;
    const haltedDay = obj.haltedDay || null;
    const lastOrderAt = obj.lastOrderAt || null;
    const ordersDay = obj.ordersDay || null;  // now a date string or null
    const ordersToday = Number(obj.ordersToday) || 0;
    return { seq, history, dayKey, dayStartEquity, haltedDay, lastOrderAt, ordersDay, ordersToday };
  } catch (e) {
    return { seq: 0, history: {}, dayKey: null, dayStartEquity: 0, haltedDay: null, lastOrderAt: null, ordersDay: null, ordersToday: 0 };
  }
}

function saveState(state) {
  const dir = path.dirname(statePath);
  const tmpPath = path.join(dir, `.bot-state.tmp.${Date.now()}`);
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2));
  fs.renameSync(tmpPath, statePath);
}

function capHistory(history) {
  for (const [sym, pts] of Object.entries(history)) {
    if (Array.isArray(pts) && pts.length > 48) {
      history[sym] = pts.slice(-48);
    }
  }
  return history;
}

// fetch ticker from Kraken with 15s timeout via AbortSignal.timeout
async function fetchTicker(pairs) {
  const encoded = encodeURIComponent(pairs);
  const resp = await fetch(`https://api.kraken.com/0/public/Ticker?pair=${encoded}`, { signal: AbortSignal.timeout(15000) });
  if (!resp.ok) throw new Error(`Kraker ticker HTTP ${resp.status}`);
  const data = await resp.json();
  if (data.error && data.error.length) throw new Error(`Kraken error: ${JSON.stringify(data.error)}`);
  return data.result;
}

// fetch OHLC seed from Kraken with 15s timeout
async function fetchOHLC(pairs) {
  const encoded = encodeURIComponent(pairs);
  const resp = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${encoded}&interval=60`, { signal: AbortSignal.timeout(15000) });
  if (!resp.ok) throw new Error(`Kraken OHLC HTTP ${resp.status}`);
  const data = await resp.json();
  if (data.error && data.error.length) throw new Error(`Kraken OHLC error: ${JSON.stringify(data.error)}`);
  return data.result;
}

function midFromResult(entry) {
  const ask = Number(entry.a[0]);
  const bid = Number(entry.b[0]);
  if (!isFinite(ask) || !isFinite(bid)) return NaN;
  return (ask + bid) / 2;
}

function mean(xs) {
  if (xs.length === 0) return 0;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

// ── main ────────────────────────────────────────────────────────

async function oneTick() {
  const state = loadState();

  // reset ordersDay/ordersToday if new day
  if (state.ordersDay !== todayKey()) {
    state.ordersDay = todayKey();
    state.ordersToday = 0;
  }

  // fetch mids for all trade symbols with 15s timeout
  const krakenPairs = TRADE_SYMBOLS.map(s => krakenPair(s));
  const pairsStr = krakenPairs.join(",");
  let result;
  try {
    result = await fetchTicker(pairsStr);
  } catch (e) {
    console.log(`${new Date().toISOString()} tick error fetching mids: ${e.message}`);
    return;
  }

  const mids = {};
  for (const sym of TRADE_SYMBOLS) {
    const krakenName = krakenPair(sym);
    const entry = result[krakenName];
    if (!entry || !entry.a || !entry.b) {
      console.log(`${new Date().toISOString()} skip ${sym}: missing ticker data`);
      continue;
    }
    const m = midFromResult(entry);
    if (!isFinite(m) || m <= 0) {
      console.log(`${new Date().toISOString()} skip ${sym}: non-positive/non-finite price ${m}`);
      continue;
    }
    mids[sym] = m;
  }

  // seed history if needed, append mid; cap at 48 per symbol each tick
  for (const sym of TRADE_SYMBOLS) {
    if (!(sym in mids)) continue;
    const h = state.history[sym] || [];
    if (h.length < 12) {
      // fetch OHLC and seed with last 24 closes
      const ohlcPair = krakenPair(sym);
      let ohlcResult;
      try {
        ohlcResult = await fetchOHLC(ohlcPair);
      } catch (e) {
        console.log(`${new Date().toISOString()} ${sym} OHLC seed failed: ${e.message}`);
      }
      if (ohlcResult) {
        const resultKey = ohlcPair;
        const candles = ohlcResult[resultKey];
        if (Array.isArray(candles)) {
          const seedClose = candles.slice(-24).map(c => Number(c[4])).filter(p => isFinite(p) && p > 0);
          const h2 = seedClose.length > 0 ? seedClose : [];
          for (const c of h2) {
            h.push(c);
          }
        }
      }
      // append current mid regardless
      const m = mids[sym];
      h.push(m);
      state.history[sym] = h.slice(-48);  // keep most recent 48
    } else {
      // history already has >=12 points: just append current mid and cap
      const m = mids[sym];
      const h = state.history[sym];
      h.push(m);
      state.history[sym] = h.slice(-48);
    }
  }

  // fetch account + positions with 15s timeout
  let account, positions;
  try {
    const acctRes = await fetch(`${PREDICTED_API_URL}/v1/account`, {
      headers: { Authorization: `Bearer ${CT_API_KEY}` },
      signal: AbortSignal.timeout(15000)
    });
    if (!acctRes.ok) throw new Error(`account HTTP ${acctRes.status}`);
    account = await acctRes.json();
  } catch (e) {
    console.log(`${new Date().toISOString()} tick error fetching account: ${e.message}`);
    return;
  }

  try {
    const posRes = await fetch(`${PREDICTED_API_URL}/v1/positions`, {
      headers: { Authorization: `Bearer ${CT_API_KEY}` },
      signal: AbortSignal.timeout(15000)
    });
    if (!posRes.ok) throw new Error(`positions HTTP ${posRes.status}`);
    positions = await posRes.json();
  } catch (e) {
    console.log(`${new Date().toISOString()} tick error fetching positions: ${e.message}`);
    return;
  }

  const equity = Number(account.equity || "0");
  // equity sanity guard: non-positive/non-finite -> warn, end tick, no orders
  if (!isFinite(equity) || equity <= 0) {
    console.log(`${new Date().toISOString()} warn: non-positive equity ${equity}, skipping tick`);
    saveState(state);
    return;
  }

  // position map: symbol -> {qty:Number, qtyText:String}
  const posMap = {};
  if (positions && positions.items) {
    for (const item of positions.items) {
      if (item.symbol && item.qty !== undefined) {
        posMap[item.symbol] = {
          qty: Number(item.qty),
          qtyText: String(item.qty)
        };
      }
    }
  }

  // daily drawdown guard
  const today = todayKey();
  if (state.dayKey !== today) {
    state.dayKey = today;
    state.dayStartEquity = equity;
    state.haltedDay = null;
  }

  if (equity < state.dayStartEquity * 0.98 && state.haltedDay !== today) {
    state.haltedDay = today;
    // flatten: POST market sell of full qtyText for every held traded symbol
    for (const sym of TRADE_SYMBOLS) {
      if (!(sym in posMap) || posMap[sym].qty <= 0) continue;
      const p = posMap[sym];
      if (DRY_RUN) {
        console.log(`${new Date().toISOString()} would-flatten sell ${sym} qty=${p.qtyText}`);
        state.ordersToday += 1;  // count toward daily cap even in DRY_RUN
        continue;
      }
      // POST market sell
      const seq = state.seq + 1;
      state.seq = seq;
      saveState(state); // save before POST so crash never reuses id
      const body = JSON.stringify({
        symbol: sym,
        asset_class: "fx",
        side: "sell",
        type: "market",
        time_in_force: "gtc",
        qty: p.qtyText,
        client_order_id: `mf1.${RACE_COMMIT8}.${seq}`
      });
      try {
        const resp = await fetch(`${PREDICTED_API_URL}/v1/orders`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${CT_API_KEY}`,
            "Content-Type": "application/json"
          },
          signal: AbortSignal.timeout(15000),
          body
        });
        if (!resp.ok) {
          const errBody = await resp.text();
          console.log(`${new Date().toISOString()} flatten order fail status=${resp.status} body=${errBody.substring(0, 200)}`);
        } else {
          const respData = await resp.json();
          console.log(`${new Date().toISOString()} flatten order placed ${seq} status=${respData.order?.id || "ok"}`);
          state.lastOrderAt = Date.now();
          state.ordersToday += 1;  // count toward daily cap
        }
      } catch (e2) {
        console.log(`${new Date().toISOString()} flatten order error: ${e2.message}`);
      }
    }
  }

  // while haltedDay==today, no buys (sells and flatten remain allowed)
  const haltedToday = state.haltedDay === today;

  // signal generation per symbol
  const targets = {};
  for (const sym of TRADE_SYMBOLS) {
    if (!(sym in mids)) {
      targets[sym] = { currentValue: 0, target: 0, deltaUsd: 0 };
      continue;
    }
    const mid = mids[sym];
    const h = state.history[sym] || [];
    if (h.length < 12) {
      // hold: target = current value
      const pos = posMap[sym];
      const currentValue = pos ? pos.qty * 1 : 0;
      targets[sym] = { currentValue: pos ? pos.qty * mid : 0, target: currentValue, deltaUsd: 0 };
      continue;
    }

    const fast = mean(h.slice(-4));
    const slow = mean(h.slice(-12));
    const diff = (fast - slow) / slow;

    let targetValue;
    if (diff > 0.0002) {
      targetValue = equity * 0.05;
    } else if (diff < -0.0002) {
      targetValue = 0;
    } else {
      targetValue = posMap[sym] ? posMap[sym].qty * mid : 0; // hold current
    }

    // current USD value = qty * unitValueUsd
    const pos = posMap[sym];
    let unitValueUsd = 1;
    if (sym === "EUR-USD.KRAKEN" || sym === "GBP-USD.KRAKEN" || sym === "AUD-USD.KRAKEN") {
      unitValueUsd = mid;
    } else if (sym === "USD-CAD.KRAKEN") {
      unitValueUsd = 1;
    }

    const currentValue = (pos ? pos.qty : 0) * unitValueUsd;

    // per-symbol log line: price, SMA diff, current value, target value
    console.log(`${new Date().toISOString()} log ${sym} price=${mid.toFixed(5)} diff=${diff.toFixed(8)} curVal=${currentValue.toFixed(2)} tgtVal=${targetValue.toFixed(2)}`);

    targets[sym] = { currentValue, target: targetValue, deltaUsd: targetValue - currentValue };
  }

  // scale all positive targets proportionally to sum equity*0.10
  const scaleLimit = equity * 0.10;
  let positiveSum = 0;
  for (const [sym, t] of Object.entries(targets)) {
    if (t.target > 0) positiveSum += t.target;
  }
  if (positiveSum > scaleLimit) {
    for (const [sym, t] of Object.entries(targets)) {
      if (t.target > 0) {
        targets[sym].target = (t.target / positiveSum) * scaleLimit;
        targets[sym].deltaUsd = targets[sym].target - targets[sym].currentValue;
      }
    }
  }

  // candidates: skip |deltaUsd| < equity*0.004 (churn)
  // skip |deltaUsd| > equity*0.25 (sanity cap)
  // sort by |deltaUsd| descending; at most ONE non-flatten order per tick
  const candidates = [];
  for (const [sym, t] of Object.entries(targets)) {
    const { deltaUsd, currentValue } = t;
    const churnThreshold = equity * 0.004;
    const sanityCap = equity * 0.25;
    if (Math.abs(deltaUsd) < churnThreshold) continue;
    if (Math.abs(deltaUsd) > sanityCap) continue;
    candidates.push({ sym, deltaUsd, currentValue });
  }

  candidates.sort((a, b) => Math.abs(b.deltaUsd) - Math.abs(a.deltaUsd));

  let orderPlaced = false;

  // rate limit checks
  const now = Date.now();
  const lastAt = state.lastOrderAt ? Number(state.lastOrderAt) : 0;
  const minInterval = now - lastAt >= MIN_ORDER_INTERVAL_SEC * 1000;

  // ordersToday count for current UTC day
  const ordersTodayKey = todayKey();
  const todayOrders = state.ordersToday;  // directly use count, not map lookup
  const maxOrdersToday = todayOrders >= MAX_ORDERS_PER_DAY;

  for (const cand of candidates) {
    if (orderPlaced) break;

    const { sym, deltaUsd } = cand;
    const pos = posMap[sym];
    const unitValueUsd = sym === "EUR-USD.KRAKEN" || sym === "GBP-USD.KRAKEN" || sym === "AUD-USD.KRAKEN" ? mids[sym] : 1;

    if (!haltedToday) {
      // non-flatten order: check min interval
      if (!minInterval) {
        console.log(`${new Date().toISOString()} skip ${sym}: min order interval not elapsed`);
        continue;
      }
      // check daily cap
      if (todayOrders >= MAX_ORDERS_PER_DAY) {
        console.log(`${new Date().toISOString()} skip ${sym}: daily order cap reached`);
        continue;
      }
    } else {
      // halted today: no non-flatten buys allowed; sells and flatten still allowed
      console.log(`${new Date().toISOString()} skip ${sym}: halted for day, no buys allowed`);
      continue;
    }

    let order;
    if (deltaUsd > 0) {
      // buy: side buy, type market, notional=deltaUsd 2-decimals string
      const notional = deltaUsd.toFixed(2);
      if (DRY_RUN) {
        console.log(`${new Date().toISOString()} would-buy ${sym} notional=${notional}`);
        continue;
      }
      // increment seq and save state BEFORE POST so crash never reuses id
      const seq = state.seq + 1;
      state.seq = seq;
      saveState(state);
      order = {
        symbol: sym,
        asset_class: "fx",
        side: "buy",
        type: "market",
        time_in_force: "gtc",
        notional: notional,
        client_order_id: `mf1.${RACE_COMMIT8}.${seq}`
      };
    } else {
      // sell: side sell, type market, qty=|deltaUsd|/unitValueUsd floored to 6 decimals string
      let qty;
      if (targets[sym] && targets[sym].target === 0) {
        // sell exact qtyText (flatten case)
        qty = pos ? pos.qtyText : "0.000000";
      } else {
        const absDelta = Math.abs(deltaUsd);
        qty = (absDelta / unitValueUsd).toFixed(6);
      }
      if (DRY_RUN) {
        console.log(`${new Date().toISOString()} would-sell ${sym} qty=${qty}`);
        continue;
      }
      // increment seq and save state BEFORE POST so crash never reuses id
      const seq = state.seq + 1;
      state.seq = seq;
      saveState(state);
      order = {
        symbol: sym,
        asset_class: "fx",
        side: "sell",
        type: "market",
        time_in_force: "gtc",
        qty: qty,
        client_order_id: `mf1.${RACE_COMMIT8}.${seq}`
      };
    }

    // POST order with 15s timeout (Bug 10 fix)
    try {
      const body = JSON.stringify(order);
      const resp = await fetch(`${PREDICTED_API_URL}/v1/orders`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${CT_API_KEY}`,
          "Content-Type": "application/json"
        },
        signal: AbortSignal.timeout(15000),
        body
      });

      if (!resp.ok) {
        const errBody = await resp.text();
        console.log(`${new Date().toISOString()} order fail status=${resp.status} body=${errBody.substring(0, 200)}`);
        continue;
      }

      const respData = await resp.json();
      console.log(`${new Date().toISOString()} order placed ${order.client_order_id} status=${respData.order?.id || "ok"}`);
      state.lastOrderAt = now;
      state.ordersToday += 1;  // increment count after successful order
    } catch (e) {
      console.log(`${new Date().toISOString()} order error: ${e.message}`);
    }

    orderPlaced = true;
    break; // at most ONE non-flatten order per tick
  }

  // save state at tick end: cap history and save full state
  capHistory(state.history);
  saveState(state);
}

async function main() {
  if (ONCE) {
    try {
      await oneTick();
      process.exit(0);
    } catch (e) {
      console.log(`${new Date().toISOString()} tick error: ${e.message}`);
      process.exit(1);
    }
  } else {
    while (true) {
      try {
        await oneTick();
      } catch (e) {
        console.log(`${new Date().toISOString()} loop error: ${e.message}`);
      }
      await new Promise(r => setTimeout(r, POLL_INTERVAL_SEC * 1000));
    }
  }
}

main();
