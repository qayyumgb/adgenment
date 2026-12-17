/**
 * Exchange rates, for adding up spend from ad accounts in different
 * currencies (a PKR account and a USD budget, say). Daily reference rates from
 * the free currency-api (jsDelivr, with a Cloudflare mirror), cached for 12
 * hours. Only currency codes are sent. When no rates can be had, `converter()`
 * still converts same-currency amounts and returns null for the rest, so
 * callers say "can't compare" instead of adding PKR to USD.
 */

const SOURCES = [
  "https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.min.json",
  "https://latest.currency-api.pages.dev/v1/currencies/usd.min.json",
];
const TTL = 12 * 60 * 60 * 1000;
const RETRY_AFTER = 10 * 60 * 1000;

/** Units of each currency per 1 USD, keys upper-case. */
type Rates = Record<string, number>;

let cache: { rates: Rates; at: number } | null = null;
let failedAt = 0;
let inflight: Promise<Rates | null> | null = null;

async function fetchRates(): Promise<Rates | null> {
  for (const url of SOURCES) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) continue;
      const body = (await res.json()) as { usd?: Record<string, unknown> };
      const rates: Rates = { USD: 1 };
      for (const [k, v] of Object.entries(body.usd ?? {})) if (typeof v === "number" && v > 0) rates[k.toUpperCase()] = v;
      if (Object.keys(rates).length > 20) return rates;
    } catch {
      // next mirror
    }
  }
  return null;
}

/** Today's rates (cached), the last good ones if a refresh fails, or null. */
export async function usdRates(now = Date.now()): Promise<Rates | null> {
  if (cache && now - cache.at < TTL) return cache.rates;
  if (now - failedAt < RETRY_AFTER) return cache?.rates ?? null;
  inflight ??= fetchRates().finally(() => {
    inflight = null;
  });
  const fresh = await inflight;
  if (fresh) cache = { rates: fresh, at: now };
  else failedAt = now;
  return cache?.rates ?? null;
}

export type Convert = (amount: number, from: string | null | undefined, to: string | null | undefined) => number | null;

/**
 * A converter. Rates are fetched only when `currencies` really differ, so
 * single-currency workspaces never call out. Same currency (or an unknown one
 * on either side with nothing to convert) passes through.
 */
export async function converter(currencies: Iterable<string | null | undefined>): Promise<Convert> {
  const set = new Set([...currencies].filter((c): c is string => !!c).map((c) => c.toUpperCase()));
  const rates = set.size > 1 ? await usdRates() : null;
  return (amount, from, to) => {
    const f = from?.toUpperCase();
    const t = to?.toUpperCase();
    if (!amount || !f || !t || f === t) return amount;
    const rf = rates?.[f];
    const rt = rates?.[t];
    if (!rf || !rt) return null;
    return (amount / rf) * rt;
  };
}

/** For tests. */
export function _setRatesForTest(rates: Rates | null) {
  cache = rates ? { rates, at: Date.now() } : null;
  failedAt = 0;
}
