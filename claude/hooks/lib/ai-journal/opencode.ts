/**
 * opencode -> journal sync.
 *
 * opencode keeps sessions in SQLite with two schemas that can coexist:
 *   v1 (opencode 1.x): session / message / part
 *   v2 (opencode 2.x): session_v2 / session_message (tool calls inline in
 *                       data.content[]) / session_part
 * v1 rows were migrated into v2 with the same ids, so messages are unioned by
 * id (v1 preferred, since migrated copies add nothing).
 *
 * Token semantics:
 *   - v2 and opencode >= 1.14 store `output` as visible output, with
 *     `reasoning` separate.
 *   - opencode 1.2.x stored `output` INCLUDING reasoning; these records have
 *     tokens.total == input + output + cache.read + cache.write.
 *   We detect the second case per message so text + thinking == real output.
 *
 * Only CLOSED (root session, day) groups are written: day < today, or the
 * root session (including children) idle > idleHours. Child sessions created
 * by the task tool roll into their root.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AiJournalConfig } from './config';
import { stateDir } from './config';
import { type PendingWrite, appendPending, monthFileName, readJson, segMarker, sessionsInJournals, withLock, writeJsonAtomic } from './journal';
import { agentAccount, agentName, localDate, projectFromCwd, skillAccount, toolAccount } from './names';
import { type TokenBreakdown, emptyBreakdown } from './pricing';
import { type Segment, addCount, addRequest, isEmpty, newSegment, renderTransaction, touch } from './segment';

export interface OcSession {
  id: string;
  parentId: string | null;
  directory: string;
  title: string;
  version: string;
  updatedMs: number;
}

export interface OcTool {
  name: string;
  subagentType?: string | null;
  skill?: string | null;
  added: number;
  removed: number;
}

export interface OcMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  created: number;
  completed: number | null;
  provider: string;
  model: string;
  variant: string | null;
  /** opencode agent name (child sessions: the subagent type) */
  agent: string | null;
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; total: number | null };
  tools: OcTool[];
  /** user messages: true when it's a real human prompt */
  human: boolean;
}

export interface OcData {
  sessions: OcSession[];
  messages: OcMessage[];
}

// ---------------------------------------------------------------------------
// Token handling
// ---------------------------------------------------------------------------

export function ocBreakdown(t: OcMessage['tokens']): TokenBreakdown {
  const b = emptyBreakdown();
  b.fresh = t.input || 0;
  b.cacheRead = t.cacheRead || 0;
  b.cw = t.cacheWrite || 0;
  const reasoning = t.reasoning || 0;
  const output = t.output || 0;
  const includes =
    reasoning > 0 && t.total != null && t.total === (t.input || 0) + output + (t.cacheRead || 0) + (t.cacheWrite || 0);
  b.thinking = includes ? Math.min(reasoning, output) : reasoning;
  b.text = includes ? output - b.thinking : output;
  return b;
}

// ---------------------------------------------------------------------------
// DB loading
// ---------------------------------------------------------------------------

type Row = Record<string, any>;

interface Db {
  all(sql: string, ...params: any[]): Row[];
  hasTable(name: string): boolean;
  close(): void;
}

async function openDb(file: string): Promise<Db> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  const tables = new Set(
    (db.prepare("select name from sqlite_master where type='table'").all() as Row[]).map((r) => String(r.name)),
  );
  return {
    all: (sql, ...params) => db.prepare(sql).all(...params) as Row[],
    hasTable: (n) => tables.has(n),
    close: () => db.close(),
  };
}

const num = (v: any) => (v == null ? 0 : Number(v) || 0);

/** Load sessions and messages created after `sinceMs`. */
export async function loadOpencode(file: string, sinceMs: number): Promise<OcData> {
  const db = await openDb(file);
  try {
    const sessions = new Map<string, OcSession>();
    const addSessions = (table: string) => {
      if (!db.hasTable(table)) return;
      for (const r of db.all(`select id, parent_id, directory, title, version, time_updated from ${table}`)) {
        const prev = sessions.get(r.id);
        if (prev && prev.updatedMs >= num(r.time_updated)) continue;
        sessions.set(r.id, {
          id: r.id,
          parentId: r.parent_id ?? null,
          directory: r.directory ?? '',
          title: r.title ?? '',
          version: r.version ?? '',
          updatedMs: num(r.time_updated),
        });
      }
    };
    addSessions('session');
    addSessions('session_v2');

    const messages = new Map<string, OcMessage>();

    // ---- v1 ----
    if (db.hasTable('message')) {
      const tools = new Map<string, OcTool[]>();
      const humanText = new Set<string>();
      if (db.hasTable('part')) {
        const parts = db.all(
          `select p.message_id mid,
                  json_extract(p.data,'$.type') t,
                  json_extract(p.data,'$.tool') tool,
                  json_extract(p.data,'$.synthetic') syn,
                  json_extract(p.data,'$.state.input.subagent_type') sub,
                  json_extract(p.data,'$.state.input.name') skill,
                  json_extract(p.data,'$.state.metadata.filediff.additions') adds,
                  json_extract(p.data,'$.state.metadata.filediff.deletions') dels,
                  case when json_extract(p.data,'$.tool')='write'
                        and coalesce(json_extract(p.data,'$.state.metadata.exists'),1)=0
                       then length(json_extract(p.data,'$.state.input.content'))
                          - length(replace(json_extract(p.data,'$.state.input.content'), char(10), '')) + 1
                       else 0 end wlines
             from part p join message m on m.id = p.message_id
            where m.time_created > ? and json_extract(p.data,'$.type') in ('tool','text')`,
          sinceMs,
        );
        for (const p of parts) {
          if (p.t === 'tool' && p.tool) {
            const list = tools.get(p.mid) ?? [];
            list.push({
              name: String(p.tool),
              subagentType: p.sub ?? null,
              skill: p.skill ?? null,
              added: num(p.adds) + num(p.wlines),
              removed: num(p.dels),
            });
            tools.set(p.mid, list);
          } else if (p.t === 'text' && !p.syn) {
            humanText.add(p.mid);
          }
        }
      }
      for (const r of db.all('select id, session_id, time_created, data from message where time_created > ?', sinceMs)) {
        let d: any;
        try {
          d = JSON.parse(r.data);
        } catch {
          continue;
        }
        const role = d.role === 'assistant' ? 'assistant' : d.role === 'user' ? 'user' : null;
        if (!role) continue;
        const tk = d.tokens ?? {};
        messages.set(r.id, {
          id: r.id,
          sessionId: r.session_id,
          role,
          created: num(d.time?.created ?? r.time_created),
          completed: d.time?.completed != null ? num(d.time.completed) : null,
          provider: String(d.providerID ?? d.model?.providerID ?? ''),
          model: String(d.modelID ?? d.model?.modelID ?? ''),
          variant: d.variant ?? d.model?.variant ?? null,
          agent: d.agent ?? d.mode ?? null,
          tokens: {
            input: num(tk.input),
            output: num(tk.output),
            reasoning: num(tk.reasoning),
            cacheRead: num(tk.cache?.read),
            cacheWrite: num(tk.cache?.write),
            total: tk.total != null ? num(tk.total) : null,
          },
          tools: tools.get(r.id) ?? [],
          human: role === 'user' && humanText.has(r.id),
        });
      }
    }

    // ---- v2 ----
    if (db.hasTable('session_message')) {
      const tools = new Map<string, OcTool[]>();
      const toolRows = db.all(
        `select m.id mid,
                json_extract(c.value,'$.name') name,
                json_extract(c.value,'$.state.input.subagent_type') sub,
                json_extract(c.value,'$.state.input.name') skill,
                json_extract(c.value,'$.state.metadata.filediff.additions') adds,
                json_extract(c.value,'$.state.metadata.filediff.deletions') dels,
                case when json_extract(c.value,'$.name')='write'
                      and coalesce(json_extract(c.value,'$.state.metadata.exists'),1)=0
                     then length(json_extract(c.value,'$.state.input.content'))
                        - length(replace(json_extract(c.value,'$.state.input.content'), char(10), '')) + 1
                     else 0 end wlines
           from session_message m, json_each(m.data,'$.content') c
          where m.type='assistant' and m.time_created > ? and json_extract(c.value,'$.type')='tool'`,
        sinceMs,
      );
      for (const t of toolRows) {
        if (!t.name) continue;
        const list = tools.get(t.mid) ?? [];
        list.push({
          name: String(t.name),
          subagentType: t.sub ?? null,
          skill: t.skill ?? null,
          added: num(t.adds) + num(t.wlines),
          removed: num(t.dels),
        });
        tools.set(t.mid, list);
      }
      const rows = db.all(
        `select id, session_id, type, time_created,
                json_extract(data,'$.time.completed') completed,
                json_extract(data,'$.model.providerID') provider,
                json_extract(data,'$.model.id') model,
                json_extract(data,'$.model.variant') variant,
                json_extract(data,'$.agent') agent,
                json_extract(data,'$.tokens.input') ti,
                json_extract(data,'$.tokens.output') tout,
                json_extract(data,'$.tokens.reasoning') tr,
                json_extract(data,'$.tokens.cache.read') tcr,
                json_extract(data,'$.tokens.cache.write') tcw,
                json_extract(data,'$.tokens.total') ttot
           from session_message
          where type in ('assistant','user') and time_created > ?`,
        sinceMs,
      );
      for (const r of rows) {
        if (messages.has(r.id)) continue; // migrated v1 copy
        const role = r.type === 'assistant' ? 'assistant' : 'user';
        messages.set(r.id, {
          id: r.id,
          sessionId: r.session_id,
          role,
          created: num(r.time_created),
          completed: r.completed != null ? num(r.completed) : null,
          provider: String(r.provider ?? ''),
          model: String(r.model ?? ''),
          variant: r.variant ?? null,
          agent: r.agent ?? null,
          tokens: {
            input: num(r.ti),
            output: num(r.tout),
            reasoning: num(r.tr),
            cacheRead: num(r.tcr),
            cacheWrite: num(r.tcw),
            total: r.ttot != null ? num(r.ttot) : null,
          },
          tools: tools.get(r.id) ?? [],
          human: role === 'user',
        });
      }
    }

    return {
      sessions: [...sessions.values()],
      messages: [...messages.values()].sort((a, b) => a.created - b.created || a.id.localeCompare(b.id)),
    };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Grouping
// ---------------------------------------------------------------------------

export interface OcGroup {
  root: string;
  seg: Segment;
  maxCreated: number;
}

export function rootOf(sessions: Map<string, OcSession>, id: string): string {
  let cur = id;
  const seen = new Set<string>();
  for (;;) {
    const s = sessions.get(cur);
    if (!s?.parentId || seen.has(cur) || !sessions.has(s.parentId)) return cur;
    seen.add(cur);
    cur = s.parentId;
  }
}

function effortOf(m: OcMessage): string {
  return m.variant ? String(m.variant) : 'default';
}

/** Union length of [start, end] intervals. */
function unionMs(intervals: [number, number][]): number {
  const iv = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let cs = -1;
  let ce = -1;
  for (const [a, b] of iv) {
    if (a > ce) {
      if (ce > cs) total += ce - cs;
      cs = a;
      ce = b;
    } else if (b > ce) ce = b;
  }
  if (ce > cs) total += ce - cs;
  return total;
}

/**
 * Build segments for one root session from its messages (root + children),
 * sorted by creation time. Split on later local date and on main-thread
 * effort (variant) change, same as Claude.
 */
export function groupRoot(
  cfg: AiJournalConfig,
  rootId: string,
  msgs: OcMessage[],
  childAgent: Map<string, string> = new Map(),
): OcGroup[] {
  const groups: OcGroup[] = [];
  const intervals = new Map<OcGroup, [number, number][]>();
  let cur: OcGroup | null = null;
  let lastMainEffort: string | null = null;
  let provisional = true;

  const start = (date: string, effort: string, prov: boolean, ms: number) => {
    cur = { root: rootId, seg: newSegment(date, effort, prov, ms), maxCreated: ms };
    groups.push(cur);
    intervals.set(cur, []);
    provisional = prov;
  };

  for (const m of msgs) {
    const date = localDate(m.created);
    const isMain = m.sessionId === rootId;
    const mainEffort = isMain && m.role === 'assistant' ? effortOf(m) : undefined;
    if (!cur) start(date, mainEffort ?? lastMainEffort ?? 'default', mainEffort === undefined, m.created);
    else if (date > cur.seg.date) start(date, mainEffort ?? cur.seg.effort, mainEffort === undefined, m.created);
    else if (mainEffort !== undefined && provisional) {
      cur.seg.effort = mainEffort;
      cur.seg.provisional = false;
      provisional = false;
    } else if (mainEffort !== undefined && mainEffort !== cur.seg.effort) {
      start(cur.seg.date, mainEffort, false, m.created);
    }
    if (mainEffort !== undefined) lastMainEffort = mainEffort;
    const g: OcGroup = cur!;
    if (mainEffort !== undefined && g.seg.provisional) {
      g.seg.effort = mainEffort;
      g.seg.provisional = false;
      provisional = false;
    }
    touch(g.seg, m.created);
    if (m.created > g.maxCreated) g.maxCreated = m.created;

    if (m.role === 'user') {
      if (isMain && m.human) addCount(g.seg, 'ai:prompts');
      continue;
    }
    const tb = ocBreakdown(m.tokens);
    const anyTokens = Object.values(tb).some((v) => v > 0);
    if (anyTokens && m.model) {
      addRequest(g.seg, cfg, {
        provider: m.provider || 'unknown',
        model: m.model,
        effort: effortOf(m),
        speed: 'standard',
        agent: isMain ? 'main' : agentName(m.agent ?? childAgent.get(m.sessionId)),
        tokens: tb,
        date,
        main: isMain,
      });
    }
    if (m.completed && m.completed > m.created) {
      g.seg.timeMs.api += m.completed - m.created;
      intervals.get(g)!.push([m.created, m.completed]);
    }
    for (const t of m.tools) {
      addCount(g.seg, toolAccount(t.name));
      if (t.name === 'task') addCount(g.seg, agentAccount(t.subagentType));
      if (t.name === 'skill' && t.skill) addCount(g.seg, skillAccount(t.skill));
      g.seg.lines.added += t.added;
      g.seg.lines.removed += t.removed;
    }
  }
  for (const g of groups) g.seg.timeMs.active = unionMs(intervals.get(g)!);
  return groups.filter((g) => !isEmpty(g.seg));
}

// ---------------------------------------------------------------------------
// Sync with watermark state
// ---------------------------------------------------------------------------

export interface OpencodeState {
  v: 1;
  harness: 'opencode';
  /** Query lower bound: earliest unwritten message (or newest seen) */
  scanFromMs: number;
  sessions: Record<string, { seg: number; lastIncludedMs: number }>;
  pending: PendingWrite[];
}

function ocStatePath(cfg: AiJournalConfig): string {
  return path.join(stateDir(cfg), 'opencode.json');
}

export interface SyncReport {
  written: number;
  openGroups: number;
  roots: number;
  skipped?: string;
}

export async function syncOpencode(cfg: AiJournalConfig, now = Date.now(), data?: OcData): Promise<SyncReport> {
  if (!data && !fs.existsSync(cfg.opencodeDb)) return { written: 0, openGroups: 0, roots: 0, skipped: 'no opencode db' };
  fs.mkdirSync(stateDir(cfg), { recursive: true });

  // Load state outside the lock only to pick the query bound; re-read inside.
  const pre = readJson<OpencodeState>(ocStatePath(cfg));
  const loaded = data ?? (await loadOpencode(cfg.opencodeDb, pre?.scanFromMs ?? 0));

  const res = withLock(path.join(stateDir(cfg), 'opencode.lock'), 5000, (): SyncReport => {
    let st = readJson<OpencodeState>(ocStatePath(cfg));
    if (!st) {
      // First run: never rewrite sessions that already exist in the journals.
      st = { v: 1, harness: 'opencode', scanFromMs: 0, sessions: {}, pending: [] };
      for (const [id, seg] of sessionsInJournals(cfg)) {
        if (id.startsWith('ses_')) st.sessions[id] = { seg, lastIncludedMs: now };
      }
    }
    if (st.pending.length) {
      const done = new Set(appendPending(cfg, st.pending, true).map((p) => p.marker));
      st.pending = st.pending.filter((p) => !done.has(p.marker));
      writeJsonAtomic(ocStatePath(cfg), st);
    }

    const sessions = new Map(loaded.sessions.map((s) => [s.id, s]));
    const byRoot = new Map<string, OcMessage[]>();
    for (const m of loaded.messages) {
      const root = rootOf(sessions, m.sessionId);
      const wm = st.sessions[root]?.lastIncludedMs ?? 0;
      if (m.created <= wm) continue;
      const list = byRoot.get(root) ?? [];
      list.push(m);
      byRoot.set(root, list);
    }

    const today = localDate(now);
    let written = 0;
    let openGroups = 0;
    let scanFrom = Number.POSITIVE_INFINITY;
    let newest = st.scanFromMs;
    for (const m of loaded.messages) if (m.created > newest) newest = m.created;

    for (const [root, msgs] of byRoot) {
      const rs = sessions.get(root);
      const lastActivity = Math.max(...msgs.map((m) => m.completed ?? m.created));
      const idle = now - lastActivity > cfg.idleHours * 3600_000;
      const groups = groupRoot(cfg, root, msgs);
      const sst = (st.sessions[root] ??= { seg: 0, lastIncludedMs: 0 });
      for (let i = 0; i < groups.length; i++) {
        const g = groups[i];
        const isLast = i === groups.length - 1;
        const closed = !isLast || g.seg.date < today || idle;
        if (!closed) {
          openGroups++;
          // Everything from this group on stays unwritten; rescan from here.
          scanFrom = Math.min(scanFrom, g.seg.startMs - 1);
          break;
        }
        sst.seg += 1;
        const text = renderTransaction(cfg, g.seg, {
          harness: 'opencode',
          title: rs?.title || '(untitled)',
          project: projectFromCwd(rs?.directory),
          hv: rs?.version || 'unknown',
          session: root,
          seg: sst.seg,
        });
        st.pending.push({ file: monthFileName(g.seg.date), marker: segMarker(root, sst.seg), text });
        sst.lastIncludedMs = Math.max(sst.lastIncludedMs, g.maxCreated);
        written++;
      }
    }
    // Children/roots whose earliest unwritten message predates the open group.
    st.scanFromMs = Number.isFinite(scanFrom) ? Math.min(scanFrom, newest) : newest;

    writeJsonAtomic(ocStatePath(cfg), st);
    const done = new Set(appendPending(cfg, st.pending, false).map((p) => p.marker));
    st.pending = st.pending.filter((p) => !done.has(p.marker));
    writeJsonAtomic(ocStatePath(cfg), st);
    return { written, openGroups, roots: byRoot.size };
  });
  return res ?? { written: 0, openGroups: 0, roots: 0, skipped: 'locked' };
}
