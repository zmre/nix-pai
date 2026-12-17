/**
 * `ai-journal verify`: compare our computed list-price cost against Claude
 * Code's own cost-state `costUSD`, per session and model.
 *
 * Per (session, model):
 *   rate        our price table applied to cost-state's OWN token totals
 *               (+ web-search fees) vs costUSD. Isolates price-table errors.
 *               Aggregate, so base rates are used (no per-request tiers).
 *   transcript  cost of the requests visible in the transcripts (computed per
 *               request, exactly as the journal does) vs costUSD. Shows how
 *               much usage never reaches the transcripts (side queries).
 *   journal     what the journal records: transcript requests + cost-state
 *               reconciled side usage, by running the real ingest pipeline
 *               in memory (nothing is written).
 */
import fs from 'node:fs';
import type { AiJournalConfig } from './config';
import { type ClaudeState, ingest, listMainTranscripts, newState, queueFlush, readNewLines, segmentSinks } from './claude';
import { localDate } from './names';
import { emptyBreakdown, normalizeModel, requestCost, sumBreakdown, webSearchCost } from './pricing';
import type { Segment } from './segment';

interface Agg {
  reported: number;
  rate: number | null;
  transcript: number | null;
  journal: number | null;
}

export interface VerifyRow extends Agg {
  session: string;
  model: string;
  /** Main-thread requests logged after the final cost-state (costUSD is stale) */
  afterLastCostState: number;
}

export interface VerifyReport {
  sessions: number;
  sessionsWithCostState: number;
  rows: VerifyRow[];
  byModel: Record<string, Agg & { pairs: number }>;
}

const pct = (calc: number | null, rep: number) =>
  calc === null ? null : rep === 0 ? (calc === 0 ? 0 : 100) : ((calc - rep) / rep) * 100;

const add = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);

const afterLast = new Map<string, number>();

export function verifySession(cfg: AiJournalConfig, transcript: string, sessionId: string): Map<string, Agg> | null {
  // Last cost-state per process (startTime), summed across processes.
  const perProcess = new Map<string, any>();
  let tailReqs = new Set<string>();
  for (const line of readNewLines(transcript, 0).lines) {
    if (line.includes('"type":"assistant"')) {
      const m = /"requestId":"([^"]+)"/.exec(line);
      if (m) tailReqs.add(m[1]);
      continue;
    }
    if (!line.includes('"cost-state"')) continue;
    try {
      const rec = JSON.parse(line);
      if (rec.type === 'cost-state') {
        perProcess.set(String(rec.startTime ?? 'unknown'), rec);
        tailReqs = new Set();
      }
    } catch {}
  }
  if (perProcess.size === 0) return null;
  afterLast.set(transcript, tailReqs.size);

  const out = new Map<string, Agg>();
  const get = (model: string) => {
    let a = out.get(model);
    if (!a) out.set(model, (a = { reported: 0, rate: 0, transcript: 0, journal: 0 }));
    return a;
  };
  for (const rec of perProcess.values()) {
    const date = localDate(Number(rec.startTime) || Date.now());
    for (const [model, u] of Object.entries<any>(rec.modelUsage ?? {})) {
      const tb = emptyBreakdown();
      tb.fresh = Number(u.inputTokens) || 0;
      tb.cacheRead = Number(u.cacheReadInputTokens) || 0;
      tb.cw5m = Number(u.cacheCreationEphemeral5mInputTokens) || 0;
      tb.cw1h = Number(u.cacheCreationEphemeral1hInputTokens) || 0;
      const cc = Number(u.cacheCreationInputTokens) || 0;
      if (cc - tb.cw5m - tb.cw1h > 0) tb.cw5m += cc - tb.cw5m - tb.cw1h;
      tb.text = Number(u.outputTokens) || 0; // includes thinking; same rate
      const c = requestCost(model, date, tb, 'standard', { tier: false });
      const web = webSearchCost(model, date, Number(u.webSearchRequests) || 0);
      const a = get(model);
      a.reported += Number(u.costUSD) || 0;
      a.rate = c === null || web === null ? null : add(a.rate, sumBreakdown(c) + web);
    }
  }

  // Run the real ingest in memory and observe every closed segment.
  const st: ClaudeState = newState(sessionId, transcript);
  const segs: Segment[] = [];
  segmentSinks.set(st, (s) => segs.push(s));
  ingest(cfg, st);
  queueFlush(cfg, st);
  for (const seg of segs) {
    for (const t of Object.values(seg.tokens)) {
      const a = get(t.model);
      const cost = t.priced ? t.cost : null;
      a.journal = add(a.journal, cost);
      if (!t.src) a.transcript = add(a.transcript, cost);
    }
    for (const w of Object.values(seg.searches ?? {})) {
      const a = get(w.model);
      const cost = w.priced ? w.cost : null;
      a.journal = add(a.journal, cost);
      if (!w.src) a.transcript = add(a.transcript, cost);
    }
  }
  return out;
}

export function verify(cfg: AiJournalConfig, days = 30, now = Date.now()): VerifyReport {
  const since = now - days * 86400_000;
  const rep: VerifyReport = { sessions: 0, sessionsWithCostState: 0, rows: [], byModel: {} };
  for (const t of listMainTranscripts(cfg)) {
    if (t.mtimeMs < since || !fs.existsSync(t.file)) continue;
    rep.sessions++;
    const res = verifySession(cfg, t.file, t.id);
    if (!res) continue;
    rep.sessionsWithCostState++;
    for (const [model, a] of res) {
      rep.rows.push({ session: t.id, model, ...a, afterLastCostState: afterLast.get(t.file) ?? 0 });
      const key = normalizeModel(model);
      const m = (rep.byModel[key] ??= { reported: 0, rate: 0, transcript: 0, journal: 0, pairs: 0 });
      m.pairs++;
      m.reported += a.reported;
      m.rate = add(m.rate, a.rate);
      m.transcript = add(m.transcript, a.transcript);
      m.journal = add(m.journal, a.journal);
    }
  }
  return rep;
}

export function formatVerify(rep: VerifyReport, threshold = 1): string {
  const f = (n: number | null) => (n === null ? 'unpriced' : `$${n.toFixed(4)}`);
  const p = (n: number | null) => (n === null ? 'n/a' : `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`);
  const out: string[] = [];
  out.push(`Sessions scanned: ${rep.sessions} (with cost-state: ${rep.sessionsWithCostState})`);
  out.push('');
  out.push('Per model, all sessions (diff vs Claude Code costUSD):');
  out.push(
    `  ${'model'.padEnd(18)} ${'pairs'.padStart(5)} ${'costUSD'.padStart(12)} ${'rate-check'.padStart(12)} ${'diff'.padStart(8)} ${'transcripts'.padStart(12)} ${'diff'.padStart(8)} ${'journal'.padStart(12)} ${'diff'.padStart(8)}`,
  );
  for (const [model, m] of Object.entries(rep.byModel).sort()) {
    out.push(
      `  ${model.padEnd(18)} ${String(m.pairs).padStart(5)} ${f(m.reported).padStart(12)} ${f(m.rate).padStart(12)} ${p(pct(m.rate, m.reported)).padStart(8)} ${f(m.transcript).padStart(12)} ${p(pct(m.transcript, m.reported)).padStart(8)} ${f(m.journal).padStart(12)} ${p(pct(m.journal, m.reported)).padStart(8)}`,
    );
  }
  const over = (x: number | null) => x === null || Math.abs(x) > threshold;
  for (const [label, key] of [
    ['Rate', 'rate'],
    ['Journal', 'journal'],
  ] as const) {
    const bad = rep.rows.filter((r) => (r.reported > 0 || (r[key] ?? 0) > 0) && over(pct(r[key], r.reported)));
    out.push('');
    out.push(`${label} mismatches > ${threshold}%: ${bad.length} of ${rep.rows.length} (session, model) pairs`);
    for (const r of bad.slice(0, 30)) {
      out.push(
        `  ${r.session}  ${r.model.padEnd(18)} costUSD=${f(r.reported)} ${key}=${f(r[key])} (${p(pct(r[key], r.reported))})  transcripts=${f(r.transcript)}` +
          (r.afterLastCostState ? `  [${r.afterLastCostState} requests after last cost-state: costUSD stale]` : ''),
      );
    }
  }
  return out.join('\n');
}
