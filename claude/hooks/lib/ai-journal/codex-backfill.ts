import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { codexTokens, type CodexState, type CodexUsage } from './codex';
import { stateDir, type AiJournalConfig } from './config';
import {
  appendPending, ensureJournalDir, monthFileName, monthFiles, readJson,
  segMarker, withLock, writeJsonAtomic, type PendingWrite,
} from './journal';
import { localDate, projectFromCwd, toolAccount } from './names';
import { addCount, addRequest, isEmpty, newSegment, renderTransaction, touch, type Segment } from './segment';

interface Event {
  ms: number;
  account?: string;
  usage?: CodexUsage;
  model?: string;
  exact?: boolean;
}

interface Turn {
  id: string;
  effort: string;
  events: Event[];
  closed: boolean;
}

function* rollouts(dir: string): Generator<string> {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* rollouts(file);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield file;
  }
}

// Keep only accounting fields. In particular, role=user messages include
// injected instructions, so count explicit human events only.
async function parseRollout(file: string) {
  const turns = new Map<string, Turn>();
  const seen = new Set<string>();
  let id = '', provider = 'openai', version = 'unknown', cwd = '', agent = '';
  let model = 'unknown', current = 'legacy', lastMs = 0, malformed = 0;
  let prior: (CodexUsage & { total_tokens: number }) | undefined;
  const turn = (key = current) => {
    if (!turns.has(key)) turns.set(key, { id: key, effort: 'none', events: [], closed: false });
    return turns.get(key)!;
  };
  const lines = createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { malformed++; continue; }
    const p = row?.payload;
    if (!p) continue;
    if (row.type === 'session_meta') {
      if (id && id !== p.id) throw new Error('multiple session ids');
      id = p.id;
      provider = p.model_provider || provider;
      version = p.cli_version || version;
      cwd = p.cwd || '';
      const child = p.source?.subagent;
      if (child) agent = typeof child === 'string' ? child : 'subagent';
      continue;
    }
    const ms = Date.parse(row.timestamp);
    if (!Number.isFinite(ms)) continue;
    lastMs = Math.max(lastMs, ms);
    if (row.type === 'turn_context' || (row.type === 'event_msg' && p.type === 'task_started')) {
      if (p.turn_id) current = p.turn_id;
      if (row.type === 'turn_context') {
        model = p.model || model;
        turn().effort = p.effort || 'none';
      }
      continue;
    }
    const t = turn(p.turn_id || current);
    if (row.type === 'token_usage_record' && p.usage) {
      if (p.response_id && seen.has(p.response_id)) continue;
      if (p.response_id) seen.add(p.response_id);
      t.events.push({ ms, usage: p.usage, model: p.model || model, exact: true });
    } else if (row.type === 'response_item' && ['function_call', 'custom_tool_call', 'web_search_call'].includes(p.type)) {
      if (p.call_id && seen.has(p.call_id)) continue;
      if (p.call_id) seen.add(p.call_id);
      t.events.push({ ms, account: toolAccount(p.name || p.type) });
    } else if (row.type === 'event_msg') {
      if (p.type === 'task_complete' || p.type === 'turn_aborted') t.closed = true;
      if (p.type === 'user_message' || (p.type === 'item_completed' && p.item?.type === 'UserMessage')) {
        if (!agent) t.events.push({ ms, account: 'ai:prompts', exact: p.type === 'item_completed' });
      }
      if (p.type === 'token_count' && p.info) {
        // Rate-limit refreshes repeat last_token_usage. Only a change in
        // cumulative usage identifies a new request on older clients.
        const cumulative = p.info.total_token_usage;
        let usage = p.info.last_token_usage;
        if (Number.isFinite(cumulative?.total_tokens)) {
          if (cumulative.total_tokens === prior?.total_tokens) continue;
          if (!usage && cumulative.total_tokens > (prior?.total_tokens ?? 0)) {
            const delta = (key: keyof CodexUsage) => (cumulative[key] ?? 0) - (prior?.[key] ?? 0);
            usage = {
              input_tokens: delta('input_tokens'), cached_input_tokens: delta('cached_input_tokens'),
              cache_write_input_tokens: delta('cache_write_input_tokens'), output_tokens: delta('output_tokens'),
              reasoning_output_tokens: delta('reasoning_output_tokens'),
            };
          }
          prior = cumulative;
        }
        if (usage && (usage.input_tokens || usage.output_tokens)) t.events.push({ ms, usage, model });
      }
    }
  }
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('invalid session id');
  return { session: 'codex-' + id, provider, version, project: projectFromCwd(cwd), agent, turns, current, lastMs, malformed };
}

type Rollout = Awaited<ReturnType<typeof parseRollout>>;

function segments(cfg: AiJournalConfig, r: Rollout, t: Turn) {
  const exactUsage = t.events.some(e => e.usage && e.exact);
  const exactPrompt = t.events.some(e => e.account === 'ai:prompts' && e.exact);
  const out: Segment[] = [];
  let seg: Segment | undefined;
  for (const e of t.events) {
    if (!e.exact && ((e.usage && exactUsage) || (e.account === 'ai:prompts' && exactPrompt))) continue;
    const date = localDate(e.ms);
    if (!seg || seg.date !== date) {
      seg = newSegment(date, t.effort, false, e.ms);
      out.push(seg);
    }
    seg.timeMs.active += Math.min(300_000, Math.max(0, e.ms - seg.endMs));
    touch(seg, e.ms);
    if (e.account) addCount(seg, e.account);
    if (e.usage) addRequest(seg, cfg, {
      provider: r.provider, model: e.model || 'unknown', effort: t.effort, speed: 'standard',
      tokens: codexTokens(e.usage), date, main: !r.agent, agent: r.agent || 'main',
    });
  }
  return out.filter(s => !isEmpty(s));
}

export async function backfillCodex(cfg: AiJournalConfig, home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), now = Date.now()) {
  ensureJournalDir(cfg);
  const report = { files: 0, imported: 0, transactions: 0, known: 0, deferred: 0, empty: 0, malformed: 0, errors: 0 };
  // Journal headers survive lost state and crashes between append and checkpoint.
  // Older hook entries lack turn ids, so conservatively skip those sessions.
  const index = new Map<string, { max: number; keys: Set<string> }>();
  for (const file of monthFiles(cfg)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const match = /^(\d{4}-\d\d-\d\d) codex .*harness:codex, .*session:(codex-[\w-]+), seg:(\d+), (?:turn:([\w-]+), )?/.exec(line);
      if (!match) continue;
      const [, date, session, seg, turn] = match;
      const entry = index.get(session) ?? { max: 0, keys: new Set<string>() };
      entry.max = Math.max(entry.max, Number(seg));
      entry.keys.add(turn ? date + '/' + turn : '*');
      index.set(session, entry);
    }
  }
  for (const root of ['sessions', 'archived_sessions']) {
    for (const file of rollouts(path.join(home, root))) {
      report.files++;
      try {
        const r = await parseRollout(file);
        report.malformed += r.malformed;
        // Do not permanently mark a partially parsed turn as imported.
        if (r.malformed) { report.deferred++; continue; }
        const { session, provider, version, project } = r;
        const stateFile = path.join(stateDir(cfg), 'codex', session);
        const done = withLock(stateFile + '.lock', 2000, () => {
          const entry = index.get(session) ?? { max: 0, keys: new Set<string>() };
          const state: CodexState = readJson<CodexState>(stateFile) ?? { next: 1, provider, version, seen: [] };
          if (entry.keys.has('*')) { report.known++; return true; }
          // An active writer may have advanced since we indexed the journal.
          if (state.segment || state.next > entry.max + 1) { report.deferred++; return true; }
          // Repair the live writer's sequence after a lost checkpoint.
          if (state.next <= entry.max) {
            state.next = entry.max + 1;
            writeJsonAtomic(stateFile, state);
          }
          const pending: PendingWrite[] = [];
          const keys = new Set(entry.keys);
          for (const t of r.turns.values()) {
            if (!t.events.length) continue;
            if (!/^[\w-]+$/.test(t.id)) throw new Error('invalid turn id');
            if (!t.closed && t.id === r.current && now - r.lastMs < 3600000) {
              report.deferred++;
              continue;
            }
            for (const seg of segments(cfg, r, t)) {
              const key = seg.date + '/' + t.id;
              if (keys.has(key)) { report.known++; continue; }
              const n = state.next++;
              const text = renderTransaction(cfg, seg, {
                harness: 'codex', title: project, project, hv: version, session, seg: n, turn: t.id,
              });
              pending.push({ file: monthFileName(seg.date), marker: segMarker(session, n), text });
              keys.add(key);
            }
          }
          if (!pending.length) {
            if (![...r.turns.values()].some(t => t.events.length)) report.empty++;
            return true;
          }
          if (appendPending(cfg, pending, true).length !== pending.length) throw new Error('journal lock timeout');
          entry.keys = keys;
          entry.max = state.next - 1;
          index.set(session, entry);
          writeJsonAtomic(stateFile, state);
          report.imported++;
          report.transactions += pending.length;
          return true;
        });
        if (!done) report.deferred++;
      } catch (err) {
        report.errors++;
        console.error(`Codex backfill failed for ${path.basename(file)}: ${err instanceof Error ? err.message : 'invalid rollout'}`);
      }
    }
  }
  return report;
}
