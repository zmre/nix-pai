/**
 * Segment = the accumulators for one transaction:
 * one per (session, local calendar day, main-thread effort level).
 *
 * Segments are plain JSON so they can be persisted in session state.
 */
import type { AiJournalConfig } from './config';
import {
  TOKEN_KINDS,
  webSearchCost,
  type TokenBreakdown,
  type TokenKind,
  contextWindowFor,
  costWithRates,
  normalizeModel,
  requestCost,
} from './pricing';
import { sanitizeDescription, sanitizeSegment, sanitizeTagValue } from './names';

export interface TokenAcc {
  provider: string;
  model: string;
  kind: TokenKind;
  effort: string;
  speed: string;
  /** `main` for main-thread requests, else the subagent type */
  agent: string;
  /** '' for logged requests; 'side' for usage only known from cost-state */
  src: string;
  tokens: number;
  cost: number;
  priced: boolean;
}

export interface SearchAcc {
  provider: string;
  model: string;
  src: string;
  n: number;
  cost: number;
  priced: boolean;
}

export interface Segment {
  date: string;
  effort: string;
  /** Effort inherited (not yet confirmed by a main-thread request) */
  provisional: boolean;
  startMs: number;
  endMs: number;
  tokens: Record<string, TokenAcc>;
  /** Server web searches (billed per search) */
  searches: Record<string, SearchAcc>;
  /** account -> quantity (unit derived from the account, see unitFor) */
  counts: Record<string, number>;
  timeMs: { active: number; api: number; tool: number };
  lines: { added: number; removed: number };
  ctxPeak: number;
  ctxModel: string | null;
  ctxProvider: string | null;
  unpriced: string[];
  /** 'provider:model' -> USD at reference rates (local models only) */
  equivalent: Record<string, number>;
  /** Human prompts seen since the last main-thread request (moved on effort split) */
  promptsSinceMain: number;
}

export function newSegment(date: string, effort: string, provisional: boolean, ms: number): Segment {
  return {
    date,
    effort,
    provisional,
    startMs: ms,
    endMs: ms,
    tokens: {},
    searches: {},
    counts: {},
    timeMs: { active: 0, api: 0, tool: 0 },
    lines: { added: 0, removed: 0 },
    ctxPeak: 0,
    ctxModel: null,
    ctxProvider: null,
    unpriced: [],
    equivalent: {},
    promptsSinceMain: 0,
  };
}

export function touch(seg: Segment, ms: number): void {
  if (ms && ms < seg.startMs) seg.startMs = ms;
  if (ms && ms > seg.endMs) seg.endMs = ms;
}

export function addCount(seg: Segment, account: string, n = 1): void {
  if (!n) return;
  seg.counts[account] = (seg.counts[account] ?? 0) + n;
}

export interface RequestInput {
  provider: string;
  model: string;
  effort: string;
  speed: string;
  tokens: TokenBreakdown;
  /** Local date of the request, used for dated price lookup */
  date: string;
  /** Count toward ai:context:peak (main-thread requests only) */
  main: boolean;
  /** Subagent type; `main` (default) for the main thread */
  agent?: string;
  /** 'side' for cost-state-only usage (default '') */
  src?: string;
  /** Count one ai:api-requests (default true) */
  countRequest?: boolean;
  /** Apply per-request price tiers (default true; false for aggregates) */
  tier?: boolean;
  /** Server web searches made by this request */
  webSearches?: number;
}

export function isLocalProvider(cfg: AiJournalConfig, provider: string): boolean {
  return cfg.localProviders.includes(String(provider).toLowerCase());
}

/** Add ONE API request. Cost is computed for this request alone. */
export function addRequest(seg: Segment, cfg: AiJournalConfig, r: RequestInput): void {
  const provider = sanitizeSegment(r.provider);
  const model = sanitizeSegment(r.model);
  const local = isLocalProvider(cfg, r.provider);
  const costs = local ? null : requestCost(r.model, r.date, r.tokens, r.speed, { tier: r.tier !== false });
  const agent = r.agent ? sanitizeSegment(r.agent) : 'main';
  const src = r.src ?? '';
  const priced = local || costs !== null;
  if (!priced) {
    const tag = sanitizeTagValue(normalizeModel(r.model) || r.model);
    if (!seg.unpriced.includes(tag)) seg.unpriced.push(tag);
  }
  for (const kind of Object.keys(TOKEN_KINDS) as TokenKind[]) {
    const n = r.tokens[kind];
    if (!n) continue;
    const key = `${provider}|${model}|${kind}|${r.effort}|${r.speed}|${agent}|${src}`;
    const acc = (seg.tokens[key] ??= {
      provider,
      model,
      kind,
      effort: r.effort,
      speed: r.speed,
      agent,
      src,
      tokens: 0,
      cost: 0,
      priced,
    });
    acc.tokens += n;
    acc.cost += costs ? costs[kind] : 0;
  }
  if (local) {
    const rates = cfg.equivalentRates;
    const eq = costWithRates(
      { input: rates.input, output: rates.output, cacheRead: rates.cacheRead },
      r.tokens,
      rates.cacheWrite / rates.input,
      rates.cacheWrite / rates.input,
    );
    const total = Object.values(eq).reduce((a, b) => a + b, 0);
    const k = `${provider}:${model}`;
    seg.equivalent[k] = (seg.equivalent[k] ?? 0) + total;
  }
  if (r.webSearches) {
    const fee = local ? 0 : webSearchCost(r.model, r.date, r.webSearches);
    const key = `${provider}|${model}|${src}`;
    const acc = (seg.searches[key] ??= { provider, model, src, n: 0, cost: 0, priced: fee !== null });
    acc.n += r.webSearches;
    acc.cost += fee ?? 0;
  }
  if (r.countRequest !== false) addCount(seg, 'ai:api-requests', 1);
  if (r.main) {
    const ctx = r.tokens.fresh + r.tokens.cacheRead + r.tokens.cw5m + r.tokens.cw1h + r.tokens.cw;
    if (ctx > seg.ctxPeak) {
      seg.ctxPeak = ctx;
      seg.ctxModel = r.model;
      seg.ctxProvider = r.provider;
    }
  }
}

export function isEmpty(seg: Segment): boolean {
  return (
    Object.values(seg.tokens).every((t) => !t.tokens) &&
    Object.values(seg.searches ?? {}).every((t) => !t.n) &&
    Object.values(seg.counts).every((n) => !n) &&
    !seg.timeMs.active &&
    !seg.timeMs.api &&
    !seg.timeMs.tool &&
    !seg.lines.added &&
    !seg.lines.removed
  );
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * Root for local-model list-price equivalents, kept outside `ai:` so real
 * usage/cost reports exclude it. NOTE: hledger account queries are
 * unanchored regexes: `bal ai` also matches `ai-equivalent:` (and any model
 * name containing "ai", e.g. openai/...). Query real usage with `^ai:`.
 */
export const EQUIVALENT_ROOT = 'ai-equivalent';

export interface TxnMeta {
  harness: 'claude-code' | 'opencode' | 'codex';
  title: string;
  project: string;
  hv: string;
  session: string;
  seg: number;
  turn?: string;
}

function unitFor(account: string): string {
  if (account === 'ai:api-requests') return 'REQ';
  if (account === 'ai:prompts') return 'PROMPT';
  if (account.startsWith('ai:tools:')) return 'CALL';
  if (account.startsWith('ai:agents:')) return 'RUN';
  if (account.startsWith('ai:skills:')) return 'USE';
  return 'N';
}

const KIND_ORDER = Object.keys(TOKEN_KINDS) as TokenKind[];
const COUNT_GROUP_ORDER = ['ai:api-requests', 'ai:prompts', 'ai:tools:', 'ai:agents:', 'ai:skills:'];

function countGroup(account: string): number {
  const i = COUNT_GROUP_ORDER.findIndex((p) => (p.endsWith(':') ? account.startsWith(p) : account === p));
  return i < 0 ? COUNT_GROUP_ORDER.length : i;
}

const usd = (n: number) => `$${n.toFixed(6)}`;

interface Line {
  account: string;
  amount: string;
  suffix: string;
}

export function contextMax(cfg: AiJournalConfig, seg: Segment): number | undefined {
  if (!seg.ctxModel) return undefined;
  const byProvider = cfg.contextWindows[`${seg.ctxProvider}:${seg.ctxModel}`];
  if (byProvider) return byProvider;
  const byModel = cfg.contextWindows[seg.ctxModel] ?? cfg.contextWindows[normalizeModel(seg.ctxModel)];
  if (byModel) return byModel;
  return contextWindowFor(seg.ctxModel, seg.date);
}

/** Render a segment as one hledger transaction (no trailing blank line). */
export function renderTransaction(cfg: AiJournalConfig, seg: Segment, meta: TxnMeta): string {
  const tags: string[] = [
    `project:${sanitizeTagValue(meta.project) || 'unknown'}`,
    `harness:${meta.harness}`,
    `hv:${sanitizeTagValue(meta.hv) || 'unknown'}`,
    `session:${meta.session}`,
    `seg:${meta.seg}`,
    ...(meta.turn ? [`turn:${sanitizeTagValue(meta.turn)}`] : []),
    `effort:${sanitizeTagValue(seg.effort) || 'none'}`,
    ...seg.unpriced.map((m) => `unpriced:${m}`),
  ];
  const title = sanitizeDescription(meta.title, 100) || '(untitled)';
  const header = `${seg.date} ${meta.harness} | ${title}  ; ${tags.join(', ')}`;

  const lines: Line[] = [];

  const toks = Object.values(seg.tokens)
    .filter((t) => t.tokens > 0)
    .sort(
      (a, b) =>
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model) ||
        KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
        (a.src ?? '').localeCompare(b.src ?? '') ||
        Number((a.agent ?? 'main') !== 'main') - Number((b.agent ?? 'main') !== 'main') ||
        (a.agent ?? 'main').localeCompare(b.agent ?? 'main') ||
        Number(a.effort !== seg.effort) - Number(b.effort !== seg.effort) ||
        a.effort.localeCompare(b.effort) ||
        a.speed.localeCompare(b.speed),
    );
  for (const t of toks) {
    const ptags: string[] = [];
    if (t.agent && t.agent !== 'main') ptags.push(`agent:${sanitizeTagValue(t.agent)}`);
    if (t.effort !== seg.effort) ptags.push(`effort:${sanitizeTagValue(t.effort)}`);
    if (t.speed !== 'standard') ptags.push(`speed:${sanitizeTagValue(t.speed)}`);
    if (t.src) ptags.push(`src:${t.src}`);
    lines.push({
      account: `ai:${t.provider}:${t.model}:${TOKEN_KINDS[t.kind]}`,
      amount: `${t.tokens} TOK` + (t.priced ? ` @@ ${usd(t.cost)}` : ''),
      suffix: ptags.length ? `  ; ${ptags.join(', ')}` : '',
    });
  }
  for (const w of Object.values(seg.searches ?? {}).filter((w) => w.n > 0).sort((a, b) => `${a.provider}${a.model}${a.src}`.localeCompare(`${b.provider}${b.model}${b.src}`))) {
    lines.push({
      account: `ai:${w.provider}:${w.model}:web-search`,
      amount: `${w.n} SEARCH` + (w.priced ? ` @@ ${usd(w.cost)}` : ''),
      suffix: w.src ? `  ; src:${w.src}` : '',
    });
  }

  const counts = Object.entries(seg.counts)
    .filter(([, n]) => n > 0)
    .sort(([a, na], [b, nb]) => countGroup(a) - countGroup(b) || nb - na || a.localeCompare(b));
  for (const [account, n] of counts) {
    lines.push({ account, amount: `${n} ${unitFor(account)}`, suffix: '' });
  }

  const minutes = (ms: number) => (ms / 60000).toFixed(2);
  for (const [k, ms] of [
    ['active', seg.timeMs.active],
    ['api', seg.timeMs.api],
    ['tool', seg.timeMs.tool],
  ] as const) {
    if (ms > 0 && minutes(ms) !== '0.00') lines.push({ account: `ai:time:${k}`, amount: `${minutes(ms)} MIN`, suffix: '' });
  }
  if (seg.lines.added > 0) lines.push({ account: 'ai:code:lines:added', amount: `${seg.lines.added} LINE`, suffix: '' });
  if (seg.lines.removed > 0) lines.push({ account: 'ai:code:lines:removed', amount: `${seg.lines.removed} LINE`, suffix: '' });
  if (seg.ctxPeak > 0) {
    lines.push({ account: 'ai:context:peak', amount: `${seg.ctxPeak} CTX`, suffix: '' });
    const max = contextMax(cfg, seg);
    if (max) lines.push({ account: 'ai:context:max', amount: `${max} CTX`, suffix: '' });
  }
  for (const [k, v] of Object.entries(seg.equivalent).sort()) {
    lines.push({ account: `${EQUIVALENT_ROOT}:${k}`, amount: usd(v), suffix: '' });
  }

  // Align: account column padded, amounts right-aligned on the number part.
  const acctW = Math.max(...lines.map((l) => l.account.length + 2));
  const splitAmt = (a: string) => {
    const i = a.indexOf(' ');
    return i < 0 ? [a, ''] : [a.slice(0, i), a.slice(i)];
  };
  const numW = Math.max(...lines.map((l) => splitAmt(l.amount)[0].length));
  const unitW = Math.max(...lines.map((l) => splitAmt(l.amount)[1].length));
  const body = lines.map((l) => {
    const [num, rest] = splitAmt(l.amount);
    const acct = `(${l.account})`.padEnd(acctW);
    const amt = `${num.padStart(numW)}${rest}`;
    return `    ${acct}  ${l.suffix ? amt.padEnd(numW + unitW) : amt}${l.suffix}`.trimEnd();
  });
  return [header, ...body].join('\n');
}

export function journalHeader(): string {
  return [
    '; AI usage journal (generated by ai-journal; private, local only)',
    '; Month files are included below. Postings are unbalanced virtual postings.',
    '',
    'commodity 1,000. TOK',
    '    ; alias: 1e-3 kTOK',
    '    ; alias: 1e-6 MTOK',
    '    ; alias: 1e-9 GTOK',
    'commodity 1,000. REQ',
    'commodity 1,000. PROMPT',
    'commodity 1,000. CALL',
    'commodity 1,000. RUN',
    'commodity 1,000. USE',
    'commodity 1,000.00 MIN',
    '    ; alias: minutes',
    '    ; alias: 0.01666 hours',
    '    ; alias: 0.0006944444 days',
    'commodity 1,000. LINE',
    'commodity 1,000. CTX',
    'commodity 1,000. SEARCH',
    'commodity $1,000.00',
    '',
    '; Rough equivalency units',
    'commodity 1,000. kTOK',
    'commodity 1,000. MTOK',
    'commodity 1,000. GTOK',
    'commodity 1,000.0 AA            ; AA batteries',
    'commodity 1,000. heartbeats     ; human heartbeats',
    'commodity 1,000.0 raisins       ; the energy in 1 raisin',
    'commodity 1,000.0 prius_miles   ; miles in a prius',
    'commodity 1,000. led_secs       ; a 10-watt LED running for 1 second',
    'commodity 1,000. kgm            ; 1 kilogram lifted 1 meter',
    'commodity 1,000.0 kg            ; kilograms of CO2 emission',
    '    ; alias: 1e3 g',
    'commodity 1,000. g',
    'commodity 1,000.0 kWh           ; kilowatt hours of energy',
    '    ; alias: 1e3 Wh',
    '    ; alias: 1e-3 MWh',
    '    ; alias: 1e-6 GWh',
    'commodity 1,000.0 kJ            ; kilojoules of energy',
    '    ; alias: 1e3 J',
    '    ; alias: 1e-3 MJ',
    '    ; alias: 1e-6 GJ',
    'commodity 1,000. J',
    'commodity 1,000.0 L             ; litres of water',
    '    ; alias: 1e3 mL',
    'commodity 1,000. mL',
    'commodity 1,000.0 dryer_hours',
    'commodity 1,000.00 kWh_cost                ; a guess on what the tokens cost the provider in energy',
    'commodity 1,000.0 house_energy_days        ; american homes use 29 kWh/day on average',
    'commodity 1,000. fiftyW_laptop_secs',
    'commodity 1,000.0 fridge_hours',
    'commodity 1,000.0 gasoline_gallons',
    'commodity 1,000.0 hamburgers      ; quarter-pound beef burgers, by CO2 emitted',
    'commodity 1,000.00 flights        ; economy return flights London - New York, by CO2 per passenger',
    'commodity 1,000. car_miles        ; miles in an average US car, by CO2 emitted',
    'commodity 1,000. showers          ; average US showers, by water used',
    'commodity 1,000. water_days       ; days of one American\'s household water use',
    'commodity 1,000. google_search',
    'commodity 1,000.0 iphone_charge',
    'commodity 1,000.0 kcal',
    'commodity 1,000.0 microwave_hours',
    'commodity 1,000.0 oven_hours',
    'commodity 1,000. waterdrop_fiftyC_heating',
    '',
    'account ai                     ; type:expense, usage (tokens, counts, time)',
    'account ai:api-requests',
    'account ai:prompts',
    'account ai:tools',
    'account ai:agents',
    'account ai:skills',
    'account ai:time',
    'account ai:code',
    'account ai:context',
    `account ${EQUIVALENT_ROOT}             ; list-price equivalent of local-model usage (query real usage with '^ai:')`,
    '',
    'tag project',
    'tag harness',
    'tag hv',
    'tag session',
    'tag seg',
    'tag turn',
    'tag effort',
    'tag speed',
    'tag agent',
    'tag src',
    'tag unpriced',
    '',
    '; From https://github.com/hledgerorg/hledger/blob/main/doc/ai/ai.journal',
    '',
    '# ** Some ballpark conversion rates.',
    '#',
    '# Three assumptions, checked 2026-12. Nobody publishes these for Claude, so they are estimates.',
    '#',
    '# 1. Energy: 50 J per output token, all-in (range ~20-150 J).',
    '#    Two estimates for Claude Code use, both including the context:',
    '#    - 61 J: Couch\'s per-token-type estimates (Wh per million tokens: input 390, output 1950, cache write 490,',
    '#      cache read 39), applied to our own token mix (Aug-Nov 2026 transcripts; output only ~7 J of it).',
    '#      https://simonpcouch.com/blog/2026-01-20-cc-impact',
    '#    - 48 J (20-93): Hausfather\'s 8 weeks of Claude Code use, ~170 kWh for ~12.8M output tokens.',
    '#      https://www.theclimatebrink.com/p/the-real-energy-use-of-agentic-ai',
    '#    The biggest uncertainty is the energy of a cache read, assumed to be 10% of fresh input\'s (1-25% gives the range).',
    '# 2. Carbon: 550 g CO2 per kWh. Location-based: the grids hyperscale data centres actually use,',
    '#    ~545-564 g/kWh, vs a US average of ~370 (eGRID 2023) (arXiv:2606.05420). Providers\' renewable',
    '#    energy purchases (market-based accounting) would make it lower.',
    '# 3. Water: 5 L per kWh, for data centres (~0.4 L/kWh on site) and power generation (4.5 L/kWh),',
    '#    US averages in LBNL\'s 2024 United States Data Center Energy Usage Report.',
    '#',
    '# Cross-check: OpenAI\'s per-query ChatGPT figures (July 2026, ~1/4 of its inference fleet; no per-token data).',
    '#   Electricity: median 0.33 Wh, average 2.9 Wh, p90 2.7 Wh.',
    '#   Water: on site 0.002 / 0.97 mL, plus electricity generation 0.91 / 11 mL (median / average, US only).',
    '#   Emissions: 0.15 / 1.5 g CO2e (median / average, US only, local grid).',
    '#   Implied rates: ~455-517 g CO2 per kWh (vs our 550) and ~4.1 L water per kWh (vs our 5), so both hold.',
    '#   Its comparisons match ours: 1 minute of microwave = 51 median queries (~1 kW), and 22 miles of',
    '#   driving = 58,000 median queries (~0.4 kg CO2 per mile).',
    '#   The median query is about 24 tokens at our 50 J. Chat has little context, while our 50 J is mostly',
    '#   context reads, so this doesn\'t contradict it.',
    '#   https://openai.com/index/how-much-water-and-electricity-does-ai-use/ (2026-12-09)',
    '#',
    'P 0000-01-01 TOK 50 J',
    'P 0000-01-01 kWh 3600000 J',
    'P 0000-01-01 kWh 0.55 kg',
    'P 0000-01-01 kWh 5 L',
    '#',
    '# So 1 output token =~',
    '#  50 J, 0.014 Wh, 7.6 mg CO2, 0.07 mL water',
    '#  Lifting a 1 kg bag of sugar 5 meters',
    '#  A 10W LED running for 5 seconds (or a 100W bulb for 1/2 s)',
    '#  A laptop running for ~1 second at typical 50W load',
    '#  ~1/140th of an AA battery (a fully charged AA stores ~7 kJ)',
    '#  ~1/1,000th of an iPhone battery charge (~50 kJ)',
    '#  Heating five drops of water by ~50 °C (a drop is ~50 mg; 10 J warms it from ~20 °C to ~70 °C)',
    '#  ~50 human heartbeats\' worth of mechanical work (heart does ~1 J/beat)',
    '#  ~0.012 food calories (kcal)',
    '#  ~1/170 of a raisin (~2 kcal)',
    '#  ~1/500,000th of a hamburger\'s CO2 (a quarter-pound beef burger is ~4 kg CO2e)',
    '#  ~1/20th of a Google search in 2009 (0.3 Wh), or 1/17th of a median Gemini prompt in 2025 (0.24 Wh)',
    '#',
    '# Other units, defined in J or kWh so they follow the rates above:',
    'P 0000-01-01 opus_output_tokens $0.00002',
    'P 0000-01-01 opus_output_tokens 3 chars',
    'P 0000-01-01 kgm 9.8 J',
    'P 0000-01-01 led_secs 10 J',
    'P 0000-01-01 fiftyW_laptop_secs 50 J',
    'P 0000-01-01 AA 7000 J',
    'P 0000-01-01 iphone_charge 50000 J',
    'P 0000-01-01 waterdrop_fiftyC_heating 10 J',
    'P 0000-01-01 heartbeats 1 J',
    'P 0000-01-01 kcal 4184 J',
    'P 0000-01-01 raisins 8400 J',
    'P 0000-01-01 google_search 1080 J',
    '# A modern US fridge: ~550 kWh/yr, ~63 W average.',
    'P 0000-01-01 kWh 16 fridge_hours',
    'P 0000-01-01 kWh 1 microwave_hours',
    'P 0000-01-01 kWh 0.5 oven_hours',
    'P 0000-01-01 kWh 0.2 dryer_hours',
    '# this is the average commercial rate of $0.143/kWh (residential is $0.17)',
    'P 0000-01-01 kWh 0.143 kWh_cost',
    'P 0000-01-01 kWh 0.0344827586 house_energy_days',
    'P 0000-01-01 kWh 1.48 prius_miles',
    'P 0000-01-01 gasoline_gallons 33.7 kWh',
    '# A quarter-pound (113 g) beef burger: ~4 kg CO2e (range ~3-6). Beyond Meat\'s lifecycle study puts',
    '# the patty at 4.22 kg (based on Putman, Rotz & Thoma 2023, US beef); a 2023 meta-analysis at ~3.6 kg.',
    'P 0000-01-01 hamburgers 4 kg',
    '# An economy return flight London - New York: 0.77 t CO2e per passenger, or 1.3 t including non-CO2',
    '# warming effects at altitude (UK government (DESNZ) 2026 factors, 5,540 km each way). We use the first, like for like.',
    'P 0000-01-01 flights 770 kg',
    '# An average US passenger car: ~400 g CO2 per mile (US EPA).',
    'P 0000-01-01 car_miles 0.4 kg',
    '# An average US shower: ~65 L (17 gallons: 8 minutes at 2.1 gallons/minute; US EPA WaterSense).',
    'P 0000-01-01 showers 65 L',
    '# One American\'s household water use: ~300 L (82 gallons) a day (USGS 2015).',
    'P 0000-01-01 water_days 300 L',
    '',
    'include 20*.journal',
    '',
  ].join('\n');
}
