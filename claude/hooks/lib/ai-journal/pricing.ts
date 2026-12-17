/**
 * Dated list-price table and per-request cost computation.
 *
 * Cost is ALWAYS computed per API request and then summed, never as
 * total tokens x rate, so per-request tiers (Haiku 5.5 long-context) and
 * fast mode are priced correctly.
 */
import priceTable from './prices.json';

/** Token kinds, in posting order. Values are account suffixes. */
export const TOKEN_KINDS = {
  fresh: 'input:fresh',
  cacheRead: 'input:cache-read',
  cw5m: 'input:cache-write:5m',
  cw1h: 'input:cache-write:1h',
  cw: 'input:cache-write',
  text: 'output:text',
  thinking: 'output:thinking',
} as const;

export type TokenKind = keyof typeof TOKEN_KINDS;
export type TokenBreakdown = Record<TokenKind, number>;

export function emptyBreakdown(): TokenBreakdown {
  return { fresh: 0, cacheRead: 0, cw5m: 0, cw1h: 0, cw: 0, text: 0, thinking: 0 };
}

interface RateSet {
  input: number;
  output: number;
  cacheRead: number;
}

export interface PriceEntry extends RateSet {
  from: string;
  fastMultiplier?: number;
  contextWindow?: number;
  cacheWrite5mMultiplier?: number;
  cacheWrite1hMultiplier?: number;
  longContext?: RateSet & { threshold: number };
}

interface PriceTable {
  defaults: { cacheWrite5mMultiplier: number; cacheWrite1hMultiplier: number; webSearchPer1k: number };
  models: Record<string, PriceEntry[]>;
}

const TABLE = priceTable as unknown as PriceTable;

/**
 * Normalize a model id for price lookup: lowercase, drop provider prefixes
 * ("anthropic/"), context suffixes ("[1m]") and date suffixes ("-20251001").
 */
export function normalizeModel(model: string): string {
  let m = (model ?? '').trim().toLowerCase();
  m = m.replace(/^.*\//, '');
  m = m.replace(/\[[^\]]*\]$/, '');
  m = m.replace(/-\d{8}$/, '');
  m = m.replace(/@.*$/, '');
  return m;
}

export function priceFor(model: string, date: string): PriceEntry | null {
  const entries = TABLE.models[normalizeModel(model)];
  if (!entries || entries.length === 0) return null;
  let best: PriceEntry | null = null;
  for (const e of entries) {
    if (e.from <= date && (!best || e.from > best.from)) best = e;
  }
  // A request older than every entry still gets the earliest known price.
  return best ?? [...entries].sort((a, b) => a.from.localeCompare(b.from))[0];
}

export function contextWindowFor(model: string, date: string): number | undefined {
  return priceFor(model, date)?.contextWindow;
}

export function promptTokens(t: TokenBreakdown): number {
  return t.fresh + t.cacheRead + t.cw5m + t.cw1h + t.cw;
}

/** Cost of ONE request, per token kind, in USD. */
export function costWithRates(
  rates: RateSet,
  t: TokenBreakdown,
  mult5m: number,
  mult1h: number,
  multiplier = 1,
): TokenBreakdown {
  const per = (n: number, rate: number) => (n * rate * multiplier) / 1_000_000;
  return {
    fresh: per(t.fresh, rates.input),
    cacheRead: per(t.cacheRead, rates.cacheRead),
    cw5m: per(t.cw5m, rates.input * mult5m),
    cw1h: per(t.cw1h, rates.input * mult1h),
    // Undifferentiated cache writes (opencode) are billed at the 5m rate.
    cw: per(t.cw, rates.input * mult5m),
    text: per(t.text, rates.output),
    // Thinking is billed at the output rate.
    thinking: per(t.thinking, rates.output),
  };
}

/**
 * Cost of ONE request. Returns null when the model is unknown (unpriced).
 * `tier: false` uses base rates regardless of prompt size; only for
 * aggregated usage that has no per-request breakdown (cost-state side usage).
 */
export function requestCost(
  model: string,
  date: string,
  t: TokenBreakdown,
  speed: string = 'standard',
  opts: { tier?: boolean } = {},
): TokenBreakdown | null {
  const entry = priceFor(model, date);
  if (!entry) return null;
  const mult5m = entry.cacheWrite5mMultiplier ?? TABLE.defaults.cacheWrite5mMultiplier;
  const mult1h = entry.cacheWrite1hMultiplier ?? TABLE.defaults.cacheWrite1hMultiplier;
  const useTier = opts.tier !== false && entry.longContext && promptTokens(t) > entry.longContext.threshold;
  const rates: RateSet = useTier ? entry.longContext! : entry;
  const multiplier = speed === 'fast' ? (entry.fastMultiplier ?? 1) : 1;
  return costWithRates(rates, t, mult5m, mult1h, multiplier);
}

export function sumBreakdown(t: TokenBreakdown): number {
  let s = 0;
  for (const k of Object.keys(t) as TokenKind[]) s += t[k];
  return s;
}

/** Server web-search fee for `n` searches (null when the model is unpriced). */
export function webSearchCost(model: string, date: string, n: number): number | null {
  if (!priceFor(model, date)) return null;
  return (n * TABLE.defaults.webSearchPer1k) / 1000;
}
