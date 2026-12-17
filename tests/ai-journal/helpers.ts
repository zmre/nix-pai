/**
 * Fixture builders for ai-journal tests. Record shapes mirror real Claude
 * Code transcript records (field names/nesting), with synthetic content.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type AiJournalConfig, loadConfig } from '../../claude/hooks/lib/ai-journal/config';

export function tmpDir(prefix = 'aj-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function testConfig(dir = tmpDir()): AiJournalConfig {
  return loadConfig({ dir: path.join(dir, 'journals'), claudeProjectsDir: path.join(dir, 'projects') });
}

export interface UsageOpts {
  input?: number;
  cacheRead?: number;
  cw5m?: number;
  cw1h?: number;
  /** cache_creation_input_tokens without the ephemeral breakdown */
  ccNoSplit?: number;
  output?: number;
  thinking?: number;
  speed?: 'standard' | 'fast';
  webSearches?: number;
}

export function usage(u: UsageOpts) {
  const base: any = {
    input_tokens: u.input ?? 0,
    cache_creation_input_tokens: u.ccNoSplit ?? (u.cw5m ?? 0) + (u.cw1h ?? 0),
    cache_read_input_tokens: u.cacheRead ?? 0,
    output_tokens: u.output ?? 0,
    output_tokens_details: { thinking_tokens: u.thinking ?? 0 },
    server_tool_use: { web_search_requests: u.webSearches ?? 0, web_fetch_requests: 0 },
    service_tier: 'standard',
    speed: u.speed ?? 'standard',
  };
  if (u.ccNoSplit === undefined) {
    base.cache_creation = { ephemeral_1h_input_tokens: u.cw1h ?? 0, ephemeral_5m_input_tokens: u.cw5m ?? 0 };
  }
  return base;
}

export interface AsstOpts {
  ts: string;
  reqId: string;
  model?: string;
  usage: UsageOpts;
  /** content blocks: tool_use names (+ optional input) or 'text'/'thinking' */
  blocks?: Array<string | { name: string; input?: any }>;
  sidechain?: boolean;
  effort?: string;
  attributionAgent?: string;
  cwd?: string;
  version?: string;
}

/** One assistant API response -> one record PER content block (usage repeated). */
export function assistant(o: AsstOpts, session = 'sess-1'): any[] {
  const blocks = o.blocks && o.blocks.length ? o.blocks : ['text'];
  return blocks.map((b, i) => ({
    type: 'assistant',
    sessionId: session,
    timestamp: o.ts,
    version: o.version ?? '2.1.340',
    cwd: o.cwd ?? '/nonexistent/proj',
    isSidechain: o.sidechain ?? false,
    requestId: o.reqId,
    requestRef: `ref-${o.reqId}`,
    effort: o.effort ?? 'medium',
    attributionAgent: o.attributionAgent,
    apiBlockIndex: i,
    message: {
      model: o.model ?? 'claude-opus-5-5',
      role: 'assistant',
      content: [
        typeof b === 'string'
          ? b === 'thinking'
            ? { type: 'thinking', thinking: '' }
            : { type: 'text', text: 'ok' }
          : { type: 'tool_use', id: `toolu_${o.reqId}_${i}`, name: b.name, input: b.input ?? {} },
      ],
      usage: usage(o.usage),
    },
  }));
}

export function humanPrompt(ts: string, text = 'do the thing', session = 'sess-1') {
  return {
    type: 'user',
    sessionId: session,
    timestamp: ts,
    origin: { kind: 'human' },
    promptId: 'p',
    message: { role: 'user', content: text },
  };
}

export function toolResult(ts: string, session = 'sess-1') {
  return {
    type: 'user',
    sessionId: session,
    timestamp: ts,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'out' }] },
    toolUseResult: { stdout: 'out' },
  };
}

export function taskNotification(ts: string, session = 'sess-1') {
  return {
    type: 'user',
    sessionId: session,
    timestamp: ts,
    origin: { kind: 'task-notification', producer: 'session-task' },
    message: { role: 'user', content: '<task-notification>done</task-notification>' },
  };
}

export function metaReminder(ts: string, session = 'sess-1') {
  return {
    type: 'user',
    sessionId: session,
    timestamp: ts,
    isMeta: true,
    message: { role: 'user', content: '<system-reminder>x</system-reminder>' },
  };
}

export function turnDuration(ts: string, ms: number, session = 'sess-1') {
  return { type: 'system', subtype: 'turn_duration', durationMs: ms, timestamp: ts, sessionId: session, isSidechain: false };
}

export function aiTitle(title: string, session = 'sess-1') {
  return { type: 'ai-title', aiTitle: title, sessionId: session };
}

export function costState(o: {
  startTime: number;
  api?: number;
  tool?: number;
  added?: number;
  removed?: number;
  modelUsage?: Record<string, any>;
  session?: string;
}) {
  return {
    type: 'cost-state',
    sessionId: o.session ?? 'sess-1',
    totalCostUSD: 0,
    totalAPIDuration: o.api ?? 0,
    totalToolDuration: o.tool ?? 0,
    totalLinesAdded: o.added ?? 0,
    totalLinesRemoved: o.removed ?? 0,
    startTime: o.startTime,
    modelUsage: o.modelUsage ?? {},
  };
}

export function apiRequest(ts: string, effort: string, session = 'sess-1') {
  return {
    type: 'api-request',
    sessionId: session,
    id: `api-${ts}`,
    timestamp: ts,
    querySource: 'repl_main_thread',
    params: { model: 'claude-opus-5-5', output_config: { effort } },
  };
}

export interface SessionFiles {
  main: string;
  subDir: string;
  sessionId: string;
}

export function sessionFiles(cfg: AiJournalConfig, sessionId = 'sess-1', project = '-tmp-proj'): SessionFiles {
  const dir = path.join(cfg.claudeProjectsDir, project);
  fs.mkdirSync(dir, { recursive: true });
  return { main: path.join(dir, `${sessionId}.jsonl`), subDir: path.join(dir, sessionId, 'subagents'), sessionId };
}

export function append(file: string, records: any[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, records.flat().map((r) => JSON.stringify(r)).join('\n') + '\n');
}

export function subagentFile(sf: SessionFiles, agentId: string, agentType?: string): string {
  fs.mkdirSync(sf.subDir, { recursive: true });
  if (agentType) {
    fs.writeFileSync(path.join(sf.subDir, `agent-${agentId}.meta.json`), JSON.stringify({ agentType, isBuiltIn: true }));
  }
  return path.join(sf.subDir, `agent-${agentId}.jsonl`);
}

export function readJournal(cfg: AiJournalConfig): string {
  let out = '';
  for (const f of fs.readdirSync(cfg.dir).filter((f) => /^\d{4}-\d{2}\.journal$/.test(f)).sort()) {
    out += fs.readFileSync(path.join(cfg.dir, f), 'utf8');
  }
  return out;
}

export function txnCount(text: string): number {
  return (text.match(/^\d{4}-\d{2}-\d{2} /gm) ?? []).length;
}

/** Find a posting line's quantity for an account (first match). */
export function qty(text: string, account: string, extra = ''): number | null {
  const esc = account.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\(${esc}\\)\\s+([0-9.]+) [A-Z]+[^\\n]*${extra}`, 'm');
  const m = re.exec(text);
  return m ? Number(m[1]) : null;
}

export function hledgerAvailable(): boolean {
  try {
    require('node:child_process').execFileSync('hledger', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function hledger(cfg: AiJournalConfig, ...args: string[]): string {
  return require('node:child_process').execFileSync('hledger', ['-f', path.join(cfg.dir, 'ai.journal'), ...args], {
    encoding: 'utf8',
  });
}
