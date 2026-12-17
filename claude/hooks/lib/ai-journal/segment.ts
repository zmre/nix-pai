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
  harness: 'claude-code' | 'opencode';
  title: string;
  project: string;
  hv: string;
  session: string;
  seg: number;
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
    'commodity 1,000. REQ',
    'commodity 1,000. PROMPT',
    'commodity 1,000. CALL',
    'commodity 1,000. RUN',
    'commodity 1,000. USE',
    'commodity 1,000.00 MIN',
    'commodity 1,000. LINE',
    'commodity 1,000. CTX',
    'commodity 1,000. SEARCH',
    'commodity $1,000.000000',
    '',
    'account ai                     ; usage (tokens, counts, time)',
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
    'tag effort',
    'tag speed',
    'tag agent',
    'tag src',
    'tag unpriced',
    '',
    'include 20*.journal',
    '',
  ].join('\n');
}
