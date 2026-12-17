/**
 * Claude Code transcript ingestion with exactly-once journal output.
 *
 * State per session lives at <dir>/.state/<sessionId>.json and holds byte
 * offsets for the main transcript and every subagent transcript, the open
 * segment's accumulators, seen requestIds, the last cost-state snapshot and
 * any transactions rendered but not yet confirmed written (`pending`).
 *
 * Write protocol (crash-safe, never duplicates):
 *   1. ingest new bytes; segments that close are rendered into `pending`
 *   2. save state (new offsets + pending) atomically
 *   3. append each pending transaction to its month file (journal lock)
 *   4. clear pending, save state
 * If we crash between 3 and 4, the next run finds `pending` non-empty and
 * re-appends only transactions whose `session:<id>, seg:<n>,` marker is not
 * already in the file.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AiJournalConfig } from './config';
import { stateDir } from './config';
import {
  type PendingWrite,
  appendPending,
  logError,
  monthFileName,
  readJson,
  segMarker,
  sessionsInJournals,
  withLock,
  writeJsonAtomic,
} from './journal';
import { agentAccount, agentName, localDate, projectFromCwd, sanitizeDescription, skillAccount, toolAccount } from './names';
import { type TokenBreakdown, emptyBreakdown } from './pricing';
import { type Segment, addCount, addRequest, isEmpty, newSegment, renderTransaction, touch } from './segment';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export interface FileCursor {
  offset: number;
  /** Last timestamp seen (for records without one) */
  lastTs: number;
  /** Last api-request effort in this file (fallback for assistant records) */
  lastEffort?: string;
  /** Subagent type for subagent transcripts (from .meta.json) */
  agent?: string;
}

/** Per-model usage vector used to reconcile transcripts with cost-state. */
export interface UsageVec {
  fresh: number;
  cacheRead: number;
  /** Explicitly-5m cache writes (cost-state: may be absent in old versions) */
  cw5m: number;
  /** Explicitly-1h cache writes */
  cw1h: number;
  /** All cache writes (>= cw5m + cw1h) */
  cwTotal: number;
  text: number;
  thinking: number;
  web: number;
}
export type ModelVecs = Record<string, UsageVec>;

/**
 * Reconciliation for one Claude Code process (cost-state startTime).
 * cost-state is cumulative per process and also counts side queries that
 * never appear as transcript records (WebSearch/WebFetch helpers, away
 * summaries, compaction, titles). side = costState - transcript - posted.
 */
export interface ProcRecon {
  startTime: number | null;
  tx: ModelVecs;
  posted: ModelVecs;
}

export interface CostSnapshot {
  startTime: number | null;
  api: number;
  tool: number;
  added: number;
  removed: number;
}

export interface ClaudeState {
  v: 1;
  harness: 'claude-code';
  sessionId: string;
  transcriptPath: string;
  files: Record<string, FileCursor>;
  open: Segment | null;
  seg: number;
  project: string | null;
  cwd: string | null;
  hv: string | null;
  title: string | null;
  titleSource: 'custom' | 'ai' | null;
  firstPrompt: string | null;
  /** requestId -> epoch ms; pruned to a rolling window */
  seen: Record<string, number>;
  cost: CostSnapshot | null;
  /** Transcript usage counted since the last cost-state record */
  txPending: ModelVecs;
  proc: ProcRecon | null;
  /** When false, the next cost-state only primes the snapshot (no delta) */
  costPrimed: boolean;
  lastMainEffort: string | null;
  pending: PendingWrite[];
  lastActivityMs: number;
  closed: boolean;
  flushedAtMs: number | null;
}

export function statePath(cfg: AiJournalConfig, sessionId: string): string {
  return path.join(stateDir(cfg), `${sessionId}.json`);
}

function lockPath(cfg: AiJournalConfig, sessionId: string): string {
  return path.join(stateDir(cfg), `${sessionId}.lock`);
}

export function newState(sessionId: string, transcriptPath: string): ClaudeState {
  return {
    v: 1,
    harness: 'claude-code',
    sessionId,
    transcriptPath,
    files: {},
    open: null,
    seg: 0,
    project: null,
    cwd: null,
    hv: null,
    title: null,
    titleSource: null,
    firstPrompt: null,
    seen: {},
    cost: null,
    txPending: {},
    proc: null,
    costPrimed: true,
    lastMainEffort: null,
    pending: [],
    lastActivityMs: 0,
    closed: false,
    flushedAtMs: null,
  };
}

export function loadState(cfg: AiJournalConfig, sessionId: string): ClaudeState | null {
  const st = readJson<ClaudeState>(statePath(cfg, sessionId));
  return st && st.harness === 'claude-code' ? st : null;
}

export function saveState(cfg: AiJournalConfig, st: ClaudeState): void {
  writeJsonAtomic(statePath(cfg, st.sessionId), st);
}

// ---------------------------------------------------------------------------
// Transcript files
// ---------------------------------------------------------------------------

/** Main transcript plus every subagent transcript (recursively). */
export function transcriptFiles(transcriptPath: string, sessionId: string): string[] {
  const files = [transcriptPath];
  const subDir = path.join(path.dirname(transcriptPath), sessionId, 'subagents');
  const walk = (dir: string) => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith('.jsonl')) files.push(p);
    }
  };
  walk(subDir);
  return files;
}

const CHUNK = 32 * 1024 * 1024;

/** Read complete lines appended since `offset`. Returns lines + new offset. */
export function readNewLines(file: string, offset: number): { lines: string[]; offset: number } {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return { lines: [], offset };
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size <= offset) return { lines: [], offset: size < offset ? size : offset };
    const lines: string[] = [];
    let pos = offset;
    let carry: Buffer = Buffer.alloc(0);
    while (pos < size) {
      const len = Math.min(CHUNK, size - pos);
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, pos);
      if (n <= 0) break;
      pos += n;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      const lastNl = data.lastIndexOf(0x0a);
      if (lastNl < 0) {
        carry = data;
        continue;
      }
      const text = data.subarray(0, lastNl).toString('utf8');
      for (const l of text.split('\n')) if (l) lines.push(l);
      carry = data.subarray(lastNl + 1);
    }
    // Incomplete trailing line stays unread until it is terminated.
    return { lines, offset: pos - carry.length };
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// Record -> event extraction
// ---------------------------------------------------------------------------

interface ToolUse {
  name: string;
  input: any;
}

type Ev =
  | {
      k: 'asst';
      ts: number;
      order: number;
      main: boolean;
      reqId: string | null;
      model: string;
      tokens: TokenBreakdown | null;
      effort: string;
      speed: string;
      agent: string;
      webSearches: number;
      tools: ToolUse[];
    }
  | { k: 'prompt'; ts: number; order: number; text: string }
  | { k: 'turn'; ts: number; order: number; ms: number }
  | { k: 'cost'; ts: number; order: number; snap: CostSnapshot; usage: ModelVecs }
  | { k: 'title'; ts: number; order: number; title: string; source: 'ai' | 'custom' };

export function usageToBreakdown(u: any): TokenBreakdown | null {
  if (!u || typeof u !== 'object') return null;
  const t = emptyBreakdown();
  t.fresh = Number(u.input_tokens) || 0;
  t.cacheRead = Number(u.cache_read_input_tokens) || 0;
  const cc = Number(u.cache_creation_input_tokens) || 0;
  const e5 = Number(u.cache_creation?.ephemeral_5m_input_tokens) || 0;
  const e1 = Number(u.cache_creation?.ephemeral_1h_input_tokens) || 0;
  if (u.cache_creation && typeof u.cache_creation === 'object') {
    t.cw5m = e5;
    t.cw1h = e1;
    const rest = cc - e5 - e1;
    if (rest > 0) t.cw5m += rest; // unattributed writes default to 5m TTL
  } else {
    t.cw5m = cc;
  }
  // output_tokens INCLUDES thinking; split so the parent account sums right.
  const out = Number(u.output_tokens) || 0;
  const thinking = Math.min(out, Number(u.output_tokens_details?.thinking_tokens) || 0);
  t.thinking = thinking;
  t.text = out - thinking;
  const total = t.fresh + t.cacheRead + t.cw5m + t.cw1h + out;
  return total > 0 ? t : null;
}

const INJECTED_PREFIXES = [
  '<task-notification',
  '<system-reminder',
  '<local-command-',
  '<bash-stdout',
  '<bash-stderr',
  '<command-message',
  'Caveat:',
];

function userText(content: any): { text: string; hasToolResult: boolean } {
  if (typeof content === 'string') return { text: content, hasToolResult: false };
  if (!Array.isArray(content)) return { text: '', hasToolResult: false };
  let text = '';
  let hasToolResult = false;
  for (const b of content) {
    if (b?.type === 'tool_result') hasToolResult = true;
    else if (b?.type === 'text' && typeof b.text === 'string') text += (text ? ' ' : '') + b.text;
  }
  return { text, hasToolResult };
}

/** Real human prompt? (excludes meta, tool results, injected notifications) */
export function isHumanPrompt(rec: any): boolean {
  if (rec?.type !== 'user') return false;
  if (rec.isMeta || rec.isCompactSummary || rec.isSidechain || rec.isVisibleInTranscriptOnly) return false;
  if (rec.origin && typeof rec.origin === 'object') return rec.origin.kind === 'human';
  const { text, hasToolResult } = userText(rec.message?.content);
  if (hasToolResult || !text.trim()) return false;
  const t = text.trimStart();
  return !INJECTED_PREFIXES.some((p) => t.startsWith(p));
}

export function emptyVec(): UsageVec {
  return { fresh: 0, cacheRead: 0, cw5m: 0, cw1h: 0, cwTotal: 0, text: 0, thinking: 0, web: 0 };
}

function costStateUsage(mu: any): ModelVecs {
  const out: ModelVecs = {};
  for (const [model, u] of Object.entries<any>(mu ?? {})) {
    const v = emptyVec();
    v.fresh = Number(u.inputTokens) || 0;
    v.cacheRead = Number(u.cacheReadInputTokens) || 0;
    v.cw5m = Number(u.cacheCreationEphemeral5mInputTokens) || 0;
    v.cw1h = Number(u.cacheCreationEphemeral1hInputTokens) || 0;
    // Older versions omit the 5m/1h split; keep the total separately.
    v.cwTotal = Math.max(Number(u.cacheCreationInputTokens) || 0, v.cw5m + v.cw1h);
    const out_ = Number(u.outputTokens) || 0; // includes thinking
    v.thinking = Math.min(out_, Number(u.thinkingTokens) || 0);
    v.text = out_ - v.thinking;
    v.web = Number(u.webSearchRequests) || 0;
    out[model] = v;
  }
  return out;
}

function addVec(m: ModelVecs, model: string, t: TokenBreakdown, web: number): void {
  const v = (m[model] ??= emptyVec());
  v.fresh += t.fresh;
  v.cacheRead += t.cacheRead;
  v.cw5m += t.cw5m;
  v.cw1h += t.cw1h;
  v.cwTotal += t.cw5m + t.cw1h + t.cw;
  v.text += t.text;
  v.thinking += t.thinking;
  v.web += web;
}

const VEC_KEYS = ['fresh', 'cacheRead', 'cw5m', 'cw1h', 'cwTotal', 'text', 'thinking', 'web'] as const;
/** Keys reconciled independently (cache writes are reconciled as a pool). */
const SIMPLE_KEYS = ['fresh', 'cacheRead', 'text', 'thinking', 'web'] as const;

/** Subagent type from `<agent>.meta.json` next to a subagent transcript. */
function subagentType(file: string): string | undefined {
  try {
    const meta = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
    return typeof meta.agentType === 'string' ? meta.agentType : undefined;
  } catch {
    return undefined;
  }
}

function parseTs(rec: any, cursor: FileCursor): number {
  const t = typeof rec?.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
  if (Number.isFinite(t)) {
    cursor.lastTs = t;
    return t;
  }
  return cursor.lastTs;
}

interface ExtractCtx {
  main: boolean;
  cursor: FileCursor;
  effortById: Map<string, string>;
  order: { n: number };
  st: ClaudeState;
}

function extract(rec: any, ctx: ExtractCtx, out: Ev[]): void {
  const ts = parseTs(rec, ctx.cursor);
  const order = ctx.order.n++;
  if (ctx.main) {
    if (typeof rec.cwd === 'string' && !ctx.st.cwd) ctx.st.cwd = rec.cwd;
    if (typeof rec.version === 'string') ctx.st.hv = rec.version;
  }
  switch (rec.type) {
    case 'api-request': {
      const eff = rec.params?.output_config?.effort;
      if (typeof eff === 'string') {
        if (rec.id) ctx.effortById.set(rec.id, eff);
        ctx.cursor.lastEffort = eff;
      }
      return;
    }
    case 'assistant': {
      const msg = rec.message ?? {};
      const model = String(msg.model ?? '');
      if (!model || model === '<synthetic>') return;
      const tools: ToolUse[] = [];
      if (Array.isArray(msg.content)) {
        for (const b of msg.content) {
          if ((b?.type === 'tool_use' || b?.type === 'server_tool_use') && b.name) {
            tools.push({ name: String(b.name), input: b.input ?? {} });
          }
        }
      }
      const effort =
        (typeof rec.effort === 'string' && rec.effort) ||
        (rec.requestRef && ctx.effortById.get(rec.requestRef)) ||
        ctx.cursor.lastEffort ||
        'none';
      out.push({
        k: 'asst',
        ts,
        order,
        main: ctx.main && !rec.isSidechain,
        reqId: rec.requestId ?? null,
        model,
        tokens: usageToBreakdown(msg.usage),
        effort,
        speed: msg.usage?.speed === 'fast' ? 'fast' : 'standard',
        agent: ctx.main && !rec.isSidechain ? 'main' : agentName(ctx.cursor.agent || rec.attributionAgent),
        webSearches: Number(msg.usage?.server_tool_use?.web_search_requests) || 0,
        tools,
      });
      return;
    }
    case 'user': {
      if (!ctx.main || !isHumanPrompt(rec)) return;
      out.push({ k: 'prompt', ts, order, text: userText(rec.message?.content).text });
      return;
    }
    case 'system': {
      if (ctx.main && rec.subtype === 'turn_duration' && Number(rec.durationMs) > 0) {
        out.push({ k: 'turn', ts, order, ms: Number(rec.durationMs) });
      }
      return;
    }
    case 'cost-state': {
      if (!ctx.main) return;
      out.push({
        k: 'cost',
        ts,
        order,
        snap: {
          startTime: typeof rec.startTime === 'number' ? rec.startTime : null,
          api: Number(rec.totalAPIDuration) || 0,
          tool: Number(rec.totalToolDuration) || 0,
          added: Number(rec.totalLinesAdded) || 0,
          removed: Number(rec.totalLinesRemoved) || 0,
        },
        usage: costStateUsage(rec.modelUsage),
      });
      return;
    }
    case 'ai-title':
      if (ctx.main && rec.aiTitle) out.push({ k: 'title', ts, order, title: String(rec.aiTitle), source: 'ai' });
      return;
    case 'custom-title':
      if (ctx.main && rec.customTitle) out.push({ k: 'title', ts, order, title: String(rec.customTitle), source: 'custom' });
      return;
  }
}

// ---------------------------------------------------------------------------
// Segmentation
// ---------------------------------------------------------------------------

/** Render the open segment into `pending` and close it. */
/** Optional per-state observer of closed segments (used by verify). */
export const segmentSinks = new WeakMap<ClaudeState, (seg: Segment) => void>();

export function queueFlush(cfg: AiJournalConfig, st: ClaudeState): void {
  const seg = st.open;
  st.open = null;
  if (!seg || isEmpty(seg)) return;
  segmentSinks.get(st)?.(seg);
  st.seg += 1;
  const text = renderTransaction(cfg, seg, {
    harness: 'claude-code',
    title: sessionTitle(st),
    project: st.project ?? 'unknown',
    hv: st.hv ?? 'unknown',
    session: st.sessionId,
    seg: st.seg,
  });
  st.pending.push({ file: monthFileName(seg.date), marker: segMarker(st.sessionId, st.seg), text });
}

export function sessionTitle(st: ClaudeState): string {
  if (st.title) return st.title;
  if (st.firstPrompt) return sanitizeDescription(st.firstPrompt, 60);
  return '(untitled)';
}

/**
 * Segment for an event at `ts`. `mainEffort` is set only for new main-thread
 * requests; those are the only events that can change a segment's effort.
 * Later dates always start a new segment; late (earlier-dated) events land in
 * the open one.
 */
function route(cfg: AiJournalConfig, st: ClaudeState, ts: number, mainEffort?: string): Segment {
  const date = localDate(ts);
  const o = st.open;
  const inherit = () => mainEffort ?? o?.effort ?? st.lastMainEffort ?? 'none';
  if (!o) {
    st.open = newSegment(date, inherit(), mainEffort === undefined, ts);
  } else if (date > o.date) {
    const eff = inherit();
    queueFlush(cfg, st);
    st.open = newSegment(date, eff, mainEffort === undefined, ts);
  } else if (mainEffort !== undefined && o.provisional) {
    o.effort = mainEffort;
    o.provisional = false;
  } else if (mainEffort !== undefined && mainEffort !== o.effort) {
    // Prompts typed since the last main request belong to the new effort.
    const carry = o.promptsSinceMain;
    if (carry) {
      o.counts['ai:prompts'] = (o.counts['ai:prompts'] ?? 0) - carry;
      if (o.counts['ai:prompts'] <= 0) delete o.counts['ai:prompts'];
    }
    queueFlush(cfg, st);
    st.open = newSegment(o.date, mainEffort, false, ts);
    if (carry) {
      addCount(st.open, 'ai:prompts', carry);
      st.open.promptsSinceMain = carry;
    }
  }
  if (mainEffort !== undefined) st.lastMainEffort = mainEffort;
  return st.open!;
}

/**
 * Post cost-state usage that the transcripts never showed (side queries) as
 * `src:side` postings. Cumulative per process, so transcript lines that land
 * after a cost-state reduce later side amounts instead of double counting.
 */
function reconcile(cfg: AiJournalConfig, st: ClaudeState, ev: Extract<Ev, { k: 'cost' }>): void {
  st.txPending ??= {};
  const startTime = ev.snap.startTime;
  if (!st.proc || st.proc.startTime !== startTime) st.proc = { startTime, tx: {}, posted: {} };
  const proc = st.proc;
  for (const [model, v] of Object.entries(st.txPending)) {
    const t = (proc.tx[model] ??= emptyVec());
    for (const k of VEC_KEYS) t[k] += v[k];
  }
  st.txPending = {};
  let seg: Segment | null = null;
  for (const [model, cs] of Object.entries(ev.usage)) {
    const tx = proc.tx[model] ?? emptyVec();
    const posted = (proc.posted[model] ??= emptyVec());
    const side = emptyVec();
    let any = false;
    for (const k of SIMPLE_KEYS) {
      const d = cs[k] - tx[k] - posted[k];
      if (d > 0) {
        side[k] = d;
        posted[k] += d;
        any = true;
      }
    }
    // Cache writes: reconcile the total, then attribute the side amount to
    // 1h as far as cost-state's explicit 1h figure allows, rest to 5m.
    const dTot = cs.cwTotal - tx.cwTotal - posted.cwTotal;
    if (dTot > 0) {
      const d1h = Math.max(0, Math.min(dTot, cs.cw1h - tx.cw1h - posted.cw1h));
      side.cw1h = d1h;
      side.cw5m = dTot - d1h;
      posted.cwTotal += dTot;
      posted.cw1h += d1h;
      posted.cw5m += dTot - d1h;
      any = true;
    }
    // Resumed from EOF (state lost): history is already journaled; just prime.
    if (!any || !st.costPrimed) continue;
    seg ??= route(cfg, st, ev.ts);
    const tb = emptyBreakdown();
    tb.fresh = side.fresh;
    tb.cacheRead = side.cacheRead;
    tb.cw5m = side.cw5m;
    tb.cw1h = side.cw1h;
    tb.text = side.text;
    tb.thinking = side.thinking;
    addRequest(seg, cfg, {
      provider: 'anthropic',
      model,
      effort: seg.effort,
      speed: 'standard',
      tokens: tb,
      date: localDate(ev.ts),
      main: false,
      src: 'side',
      countRequest: false,
      tier: false,
      webSearches: side.web,
    });
  }
}

function applyEvent(cfg: AiJournalConfig, st: ClaudeState, ev: Ev): void {
  if (ev.ts > st.lastActivityMs) st.lastActivityMs = ev.ts;
  switch (ev.k) {
    case 'asst': {
      let counted = false;
      if (ev.tokens) {
        if (!ev.reqId) counted = true;
        else if (!(ev.reqId in st.seen)) {
          counted = true;
          st.seen[ev.reqId] = ev.ts;
        }
      }
      if (!counted && ev.tools.length === 0) return;
      const seg = route(cfg, st, ev.ts, counted && ev.main ? ev.effort : undefined);
      touch(seg, ev.ts);
      if (counted) {
        addRequest(seg, cfg, {
          provider: 'anthropic',
          model: ev.model,
          effort: ev.effort,
          speed: ev.speed,
          agent: ev.agent,
          webSearches: ev.webSearches,
          tokens: ev.tokens!,
          date: localDate(ev.ts),
          main: ev.main,
        });
        addVec(st.txPending, ev.model, ev.tokens!, ev.webSearches);
        if (ev.main) seg.promptsSinceMain = 0;
      }
      for (const t of ev.tools) {
        addCount(seg, toolAccount(t.name));
        if (t.name === 'Agent' || t.name === 'Task') addCount(seg, agentAccount(t.input?.subagent_type));
        if (t.name === 'Skill' && t.input?.skill) addCount(seg, skillAccount(String(t.input.skill)));
      }
      return;
    }
    case 'prompt': {
      const seg = route(cfg, st, ev.ts);
      touch(seg, ev.ts);
      addCount(seg, 'ai:prompts');
      seg.promptsSinceMain += 1;
      if (!st.firstPrompt && ev.text.trim()) st.firstPrompt = ev.text.slice(0, 500);
      return;
    }
    case 'turn': {
      const seg = route(cfg, st, ev.ts);
      seg.timeMs.active += ev.ms;
      return;
    }
    case 'cost': {
      const cur = ev.snap;
      const prev = st.cost;
      st.cost = cur;
      reconcile(cfg, st, ev);
      if (!st.costPrimed) {
        st.costPrimed = true;
        return;
      }
      const reset = !prev || (cur.startTime !== null && prev.startTime !== null && cur.startTime !== prev.startTime);
      const d = (k: keyof Omit<CostSnapshot, 'startTime'>) =>
        reset || !prev ? cur[k] : cur[k] < prev[k] ? cur[k] : cur[k] - prev[k];
      const api = d('api');
      const tool = d('tool');
      const added = d('added');
      const removed = d('removed');
      if (!api && !tool && !added && !removed) return;
      const seg = route(cfg, st, ev.ts);
      seg.timeMs.api += api;
      seg.timeMs.tool += tool;
      seg.lines.added += added;
      seg.lines.removed += removed;
      return;
    }
    case 'title': {
      if (ev.source === 'custom' || st.titleSource !== 'custom') {
        st.title = ev.title;
        st.titleSource = ev.source;
      }
      return;
    }
  }
}

const SEEN_WINDOW_MS = 24 * 3600 * 1000;

/** Ingest all new bytes from the main and subagent transcripts. */
export function ingest(cfg: AiJournalConfig, st: ClaudeState): void {
  const events: Ev[] = [];
  const order = { n: 0 };
  for (const file of transcriptFiles(st.transcriptPath, st.sessionId)) {
    const cursor = (st.files[file] ??= { offset: 0, lastTs: 0 });
    const { lines, offset } = readNewLines(file, cursor.offset);
    const main = file === st.transcriptPath;
    if (!main && cursor.agent === undefined) cursor.agent = subagentType(file) ?? '';
    const ctx: ExtractCtx = { main, cursor, effortById: new Map(), order, st };
    for (const line of lines) {
      if (line.charCodeAt(0) !== 123 /* { */) continue;
      let rec: any;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      extract(rec, ctx, events);
    }
    cursor.offset = offset;
  }
  if (!st.project && st.cwd) st.project = projectFromCwd(st.cwd);
  events.sort((a, b) => a.ts - b.ts || a.order - b.order);
  for (const ev of events) applyEvent(cfg, st, ev);

  // Keep seen requestIds for a rolling window behind the newest activity.
  const cutoff = st.lastActivityMs - SEEN_WINDOW_MS;
  for (const [id, t] of Object.entries(st.seen)) if (t < cutoff) delete st.seen[id];
}

// ---------------------------------------------------------------------------
// Session processing (shared by hooks, sweep and backfill)
// ---------------------------------------------------------------------------

export interface ProcessOptions {
  /** Flush (close) the open segment after ingesting */
  flush: boolean;
  /** Lock wait; hooks keep this short */
  lockTimeoutMs?: number;
  /** Precomputed session->max seg map from the journals (backfill) */
  known?: Map<string, number>;
  /** Do not create state for sessions already in the journals; skip them */
  skipKnown?: boolean;
  now?: number;
}

export type ProcessResult = 'ok' | 'locked' | 'skipped-known' | 'missing';

/**
 * Fresh state for a session. If the journals already contain the session
 * (state lost/pruned), start at EOF so nothing is written twice.
 */
function initState(cfg: AiJournalConfig, sessionId: string, transcriptPath: string, known?: Map<string, number>) {
  const st = newState(sessionId, transcriptPath);
  const prior = (known ?? sessionsInJournals(cfg)).get(sessionId);
  if (prior) {
    st.seg = prior;
    st.costPrimed = false;
    for (const f of transcriptFiles(transcriptPath, sessionId)) {
      try {
        st.files[f] = { offset: fs.statSync(f).size, lastTs: 0 };
      } catch {}
    }
  }
  return { st, prior: prior ?? 0 };
}

export function writePending(cfg: AiJournalConfig, st: ClaudeState, verify: boolean): void {
  if (st.pending.length === 0) return;
  const done = new Set(appendPending(cfg, st.pending, verify).map((p) => p.marker));
  st.pending = st.pending.filter((p) => !done.has(p.marker));
}

export function processSession(
  cfg: AiJournalConfig,
  sessionId: string,
  transcriptPath: string | null,
  opts: ProcessOptions,
): ProcessResult {
  const res = withLock(lockPath(cfg, sessionId), opts.lockTimeoutMs ?? 3000, (): ProcessResult => {
    let st = loadState(cfg, sessionId);
    if (!st) {
      if (!transcriptPath || !fs.existsSync(transcriptPath)) return 'missing';
      const init = initState(cfg, sessionId, transcriptPath, opts.known);
      if (init.prior && opts.skipKnown) {
        saveState(cfg, init.st);
        return 'skipped-known';
      }
      st = init.st;
    }
    if (transcriptPath && transcriptPath !== st.transcriptPath && fs.existsSync(transcriptPath)) {
      st.transcriptPath = transcriptPath;
    }
    // Recovery: transactions rendered by a run that may have crashed.
    if (st.pending.length) {
      writePending(cfg, st, true);
      saveState(cfg, st);
    }
    ingest(cfg, st);
    if (st.open || opts.flush) st.closed = false;
    if (opts.flush) queueFlush(cfg, st);
    saveState(cfg, st); // offsets + pending become durable BEFORE appending
    writePending(cfg, st, false);
    if (opts.flush && !st.open && st.pending.length === 0) {
      st.closed = true;
      st.flushedAtMs = opts.now ?? Date.now();
    }
    saveState(cfg, st);
    return 'ok';
  });
  return res ?? 'locked';
}

// ---------------------------------------------------------------------------
// Sweep (SessionStart / maintenance) and backfill
// ---------------------------------------------------------------------------

export function listStateIds(cfg: AiJournalConfig): string[] {
  try {
    return fs
      .readdirSync(stateDir(cfg))
      .filter((f) => f.endsWith('.json') && f !== 'opencode.json')
      .map((f) => f.slice(0, -5));
  } catch {
    return [];
  }
}

/**
 * Flush other sessions that went idle (> idleHours) or whose open segment is
 * from a previous day; recover pending writes; prune old state.
 */
export function sweep(cfg: AiJournalConfig, exceptSessionId?: string, now = Date.now()): { flushed: number; pruned: number } {
  let flushed = 0;
  let pruned = 0;
  const today = localDate(now);
  for (const id of listStateIds(cfg)) {
    if (id === exceptSessionId) continue;
    try {
      const st = loadState(cfg, id);
      if (!st) continue;
      if (st.closed && !st.open && st.pending.length === 0) {
        if (st.flushedAtMs && now - st.flushedAtMs > cfg.pruneDays * 86400_000) {
          fs.rmSync(statePath(cfg, id), { force: true });
          pruned++;
        }
        continue;
      }
      const idle = now - st.lastActivityMs > cfg.idleHours * 3600_000;
      const stale = st.open ? st.open.date < today : false;
      if (idle || stale || st.pending.length) {
        processSession(cfg, id, st.transcriptPath, { flush: idle || stale, lockTimeoutMs: 1000, now });
        flushed++;
      }
    } catch (e) {
      logError(cfg, `sweep ${id}`, e);
    }
  }
  return { flushed, pruned };
}

export interface BackfillReport {
  sessions: number;
  processed: number;
  skippedKnown: number;
  leftOpen: number;
  locked: number;
  errors: number;
}

export function listMainTranscripts(cfg: AiJournalConfig): { id: string; file: string; mtimeMs: number }[] {
  const out: { id: string; file: string; mtimeMs: number }[] = [];
  let projects: string[] = [];
  try {
    projects = fs.readdirSync(cfg.claudeProjectsDir);
  } catch {
    return out;
  }
  for (const p of projects) {
    const dir = path.join(cfg.claudeProjectsDir, p);
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of entries) {
      if (!f.endsWith('.jsonl')) continue;
      const file = path.join(dir, f);
      try {
        out.push({ id: f.slice(0, -6), file, mtimeMs: fs.statSync(file).mtimeMs });
      } catch {}
    }
  }
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

export function backfill(cfg: AiJournalConfig, now = Date.now(), log: (s: string) => void = () => {}): BackfillReport {
  const known = sessionsInJournals(cfg);
  const rep: BackfillReport = { sessions: 0, processed: 0, skippedKnown: 0, leftOpen: 0, locked: 0, errors: 0 };
  for (const t of listMainTranscripts(cfg)) {
    rep.sessions++;
    try {
      // Sessions touched within the last hour may still be live: ingest but
      // leave the open segment for the hooks to continue.
      const recent = now - t.mtimeMs < 3600_000;
      const r = processSession(cfg, t.id, t.file, { flush: !recent, known, skipKnown: true, lockTimeoutMs: 5000, now });
      if (r === 'ok') {
        rep.processed++;
        if (recent) rep.leftOpen++;
      } else if (r === 'skipped-known') rep.skippedKnown++;
      else if (r === 'locked') rep.locked++;
    } catch (e) {
      rep.errors++;
      logError(cfg, `backfill ${t.id}`, e);
      log(`error: ${t.id}: ${e}`);
    }
  }
  return rep;
}
