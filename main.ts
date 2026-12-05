// BTC Ledger bot: EMA trend following with drawdown control.
//
// The bot trades ETH, SOL and RAY against BTC on 15-minute candles. One
// decision per line, no network, no randomness: the same input always gives
// the same answers.
//
// Strategy (see STRATEGY.md for the reasoning and the practice-window
// measurements behind each number):
//   - Per asset, a fast EMA (8 candles, 2 h) and a slow EMA (24 candles,
//     6 h) on closes. Enter long when the fast EMA rises 0.8% above the
//     slow EMA; exit when it falls 1.2% below it. The wider exit band keeps
//     the bot from being shaken out by ordinary noise.
//   - Entry size is 33% of total holdings per asset, so at most about a
//     third of the book rides any single asset and a third stays in BTC
//     unless all three assets trend at once.
//   - A trailing stop: once in a position, if the close falls 5% below the
//     highest close seen since entry, exit. This is the drawdown control:
//     the score multiplies final BTC by one minus the worst drawdown, so a
//     losing position is cut before it can drag the equity curve down.
//   - The bot models the ledger exactly (integer pBTC arithmetic, 0.3% fee,
//     fills at the next candle's open) so it knows its BTC balance, its
//     positions and whether a buy would fit; a buy that would not fit is
//     tried at 20% instead, then skipped.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit.
//     Each 15-minute step sends one line per asset in the order ETH, SOL, RAY.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//     (N a whole number 20 to 100). Anything else counts as a hold.
//   - Read lines until end of input, then exit.
//
// What the bot keeps of the rules, only as far as its own decisions need:
//   - An order decided on an asset's line fills at the open of that asset's
//     next candle, the next step (t + 15 minutes). So when the asset's next
//     line closes at exactly t + 15 minutes the order filled: a buy leaves
//     it holding, a sell of 100% leaves it holding none. When the next line
//     is later (the asset had no candle at the next step) the order was
//     rejected and nothing changed. An order on the last step never fills.
//   - A buy's spend is floor(E * pct / 100) where E is total holdings; it is
//     rejected when the spend is more than the BTC balance less the spend of
//     buys still waiting to fill. The bot reserves every pending buy's spend,
//     so its fit check matches the replay's. A buy that fills spends the
//     full amount and buys floor(spend * 9970 / 10000 * 10^12 / open) units.
//   - A sell of 100% sells the whole position; it fills at the next open and
//     the proceeds are floor(value(qty, open) * 9970 / 10000).
//   - Prices are compared as integers (BigInt) wherever the rules count
//     them; the EMAs are the only floats, and they are pure functions of
//     the closes, so two runs on the same input decide identically.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const FEE_NUM = 9970n;
const FEE_DEN = 10_000n;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;

// Strategy parameters (see STRATEGY.md).
const FAST_N = 8;
const SLOW_N = 24;
const THR_IN = 1.008; // enter when fast EMA > slow EMA * 1.008
const THR_OUT = 0.988; // exit when fast EMA < slow EMA * 0.988
const BUY_PCT = 33;
const BUY_FALLBACK_PCT = 20;
const TRAIL_NUM = 95n; // trailing stop: close < peak * 95 / 100
const TRAIL_DEN = 100n;
const FIT_MARGIN_NUM = 995n; // require spend <= available * 995 / 1000
const FIT_MARGIN_DEN = 1000n;

const HOLD = { action: 'hold' } as const;
const SELL_ALL = { action: 'sell', pct: 100 } as const;

/** One asset's view: EMAs, whether it holds some, its peak close since entry, and its pending order. */
interface AssetView {
  emaFast: number | null;
  emaSlow: number | null;
  held: boolean;
  peak: bigint | null;
  pending: { side: 'buy' | 'sell'; spend: bigint; qty: bigint; t: number } | null;
}

const views = new Map<string, AssetView>();
for (const a of ASSETS) {
  views.set(a, { emaFast: null, emaSlow: null, held: false, peak: null, pending: null });
}

/** The bot's model of the ledger: BTC balance, quantities, latest closes. */
let btc = PBTC;
const qty = new Map<string, bigint>(ASSETS.map((a) => [a, 0n]));
const latest = new Map<string, bigint>();

const value = (q: bigint, p: bigint): bigint => (q * p) / PBTC;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

/** Total holdings E: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const a of ASSETS) {
    const q = qty.get(a)!;
    const l = latest.get(a);
    if (q > 0n && l !== undefined) e += value(q, l);
  }
  return e;
}

/** BTC free for a new buy: the balance less the spend of buys still waiting to fill. */
function availableBtc(): bigint {
  let reserved = 0n;
  for (const a of ASSETS) {
    const p = views.get(a)!.pending;
    if (p !== null && p.side === 'buy') reserved += p.spend;
  }
  return btc - reserved;
}

/**
 * Settle the pending order for this asset, if any, against this line: it
 * filled at this candle's open when this is the very next step, and was
 * rejected otherwise. The fill arithmetic is the replay's, exactly.
 * `close` is this candle's close (already recorded as the asset's latest).
 */
function settle(v: AssetView, asset: string, open: bigint, close: bigint): void {
  const p = v.pending;
  v.pending = null;
  if (p === null) return;
  if (p.side === 'buy') {
    const q = (afterFee(p.spend) * PBTC) / open;
    if (q === 0n) return; // rejected at the fill (zero_qty): nothing changes.
    btc -= p.spend;
    qty.set(asset, qty.get(asset)! + q);
    v.held = true;
    v.peak = close;
  } else {
    const heldQty = qty.get(asset)!;
    const q = p.qty > heldQty ? heldQty : p.qty;
    if (q === 0n) return; // rejected (no_position): nothing changes.
    const gross = value(q, open);
    btc += afterFee(gross);
    qty.set(asset, heldQty - q);
    v.held = false;
    v.peak = null;
  }
}

/**
 * The decision for one candle line. A line it cannot read (never sent by
 * the replay: not JSON, a price that is not a U64 decimal of at most 20
 * digits) is answered hold, so it stays in lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !ASSETS.includes(asset as (typeof ASSETS)[number]) ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const v = views.get(asset as string)!;
  const o = BigInt(open);
  const k = BigInt(close);
  const now = t as number;

  // Record this candle's close first: the replay marks positions at it
  // before asking for the decision.
  latest.set(asset, k);

  // The order decided on this asset's previous line filled at this candle's
  // open only when this is the very next step; otherwise it was rejected.
  if (v.pending !== null) {
    if (now === v.pending.t + STEP_MS) {
      settle(v, asset, o, k);
    } else {
      v.pending = null;
    }
  }

  // Update the EMAs with this close (seeded with the first close seen).
  const price = Number(k);
  const alphaF = 2 / (FAST_N + 1);
  const alphaS = 2 / (SLOW_N + 1);
  if (v.emaFast === null || v.emaSlow === null) {
    v.emaFast = price;
    v.emaSlow = price;
  } else {
    v.emaFast = alphaF * price + (1 - alphaF) * v.emaFast;
    v.emaSlow = alphaS * price + (1 - alphaS) * v.emaSlow;
  }

  if (v.held) {
    // Track the highest close since entry for the trailing stop.
    if (v.peak === null || k > v.peak) v.peak = k;
    // Trailing stop: 5% below the peak close since entry.
    if (v.peak !== null && k * TRAIL_DEN < v.peak * TRAIL_NUM) {
      v.pending = { side: 'sell', spend: 0n, qty: qty.get(asset)!, t: now };
      return SELL_ALL;
    }
    // Trend exit: fast EMA 1.2% below slow EMA.
    if (v.emaFast! < v.emaSlow! * THR_OUT) {
      v.pending = { side: 'sell', spend: 0n, qty: qty.get(asset)!, t: now };
      return SELL_ALL;
    }
    return HOLD;
  }

  // Flat: trend entry, fast EMA 0.8% above slow EMA.
  if (v.emaFast! > v.emaSlow! * THR_IN) {
    const e = equity();
    const avail = availableBtc();
    for (const pct of [BUY_PCT, BUY_FALLBACK_PCT]) {
      const spend = (e * BigInt(pct)) / 100n;
      if (spend > 0n && spend * FIT_MARGIN_DEN <= avail * FIT_MARGIN_NUM) {
        v.pending = { side: 'buy', spend, qty: 0n, t: now };
        v.peak = k;
        return { action: 'buy', pct };
      }
    }
  }
  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and
 * a last line with no newline is yielded too. Each is answered before the
 * next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
