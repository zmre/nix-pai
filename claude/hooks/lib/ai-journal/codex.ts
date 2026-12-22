import fs from 'node:fs';
import path from 'node:path';
import { type AiJournalConfig, stateDir } from './config';
import { appendPending, monthFileName, readJson, segMarker, withLock, writeJsonAtomic } from './journal';
import { agentAccount, localDate, projectFromCwd, toolAccount } from './names';
import { emptyBreakdown } from './pricing';
import { addCount, addRequest, isEmpty, newSegment, renderTransaction, touch, type Segment } from './segment';

export interface CodexState {
  next: number;
  provider: string;
  version: string;
  segment?: Segment;
  turn?: string;
  seen: string[];
}

// Hook payloads omit the provider, CLI version and reasoning effort. Inspect
// bounded slices only for metadata. Never ingest transcript token counts:
// they repeat PostModelRequest usage, sometimes in multiple event formats.
function metadata(file?: string, turn?: string) {
  let provider, version, effort;
  if (file) {
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        const buf = Buffer.alloc(Math.min(size, 256 * 1024));
        for (const start of new Set([0, size - buf.length])) {
          const n = fs.readSync(fd, buf, 0, buf.length, start);
          for (const line of buf.toString('utf8', 0, n).split('\n')) {
            if (!line.includes('"session_meta"') && !line.includes('"turn_context"')) continue;
            try {
              const { type, payload } = JSON.parse(line);
              if (type === 'session_meta') {
                provider = payload.model_provider;
                version = payload.cli_version;
              } else if (type === 'turn_context' && payload.turn_id === turn) {
                effort = payload.effort;
              }
            } catch {} // partial line
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {} // ephemeral or not yet flushed
  }
  return { provider, version, effort };
}

const count = (n: number) => Number.isSafeInteger(n) && n > 0 ? n : 0;

export interface CodexUsage {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
}

export function codexTokens(u: CodexUsage) {
  const tokens = emptyBreakdown();
  tokens.cacheRead = Math.min(count(u.input_tokens), count(u.cached_input_tokens));
  tokens.cw = Math.min(count(u.input_tokens) - tokens.cacheRead, count(u.cache_write_input_tokens));
  tokens.fresh = count(u.input_tokens) - tokens.cacheRead - tokens.cw;
  tokens.thinking = Math.min(count(u.output_tokens), count(u.reasoning_output_tokens));
  tokens.text = count(u.output_tokens) - tokens.thinking;
  return tokens;
}

export function codexHook(cfg: AiJournalConfig, input: any, now = Date.now()): void {
  const { session_id: id, hook_event_name: event, turn_id: turn } = input;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return;
  const session = `codex-${id}`;
  const file = path.join(stateDir(cfg), 'codex', session);
  const done = withLock(file + '.lock', 2000, () => {
    const state: CodexState = readJson<CodexState>(file) ?? { next: 1, provider: 'openai', version: 'unknown', seen: [] };
    function flush() {
      const seg = state.segment;
      if (!seg || isEmpty(seg)) return;
      const project = projectFromCwd(input.cwd);
      const text = renderTransaction(cfg, seg, {
        harness: 'codex', title: project, project, hv: state.version, session, seg: state.next, turn: state.turn,
      });
      const writes = [{ file: monthFileName(seg.date), marker: segMarker(session, state.next), text }];
      if (!appendPending(cfg, writes, true).length) throw new Error('Codex journal write timed out');
      state.next++;
      delete state.segment;
      writeJsonAtomic(file, state);
    }
    if (['Stop', 'Interrupt', 'SessionEnd'].includes(event)) {
      flush();
      return true;
    }
    if (!['UserPromptSubmit', 'PostToolUse', 'PostModelRequest', 'SubagentStart'].includes(event)) return true;
    if (event === 'PostModelRequest' && !input.token_usage) return true;

    const date = localDate(now);
    const child = !!input.agent_id;
    if (!child && turn && turn !== state.turn) {
      flush();
      state.turn = turn;
      state.seen = [];
    }
    const key = event === 'PostModelRequest' ? input.response_id || input.request_id
      : event === 'PostToolUse' ? input.tool_use_id
      : event === 'SubagentStart' ? input.agent_id : undefined;
    if (key && state.seen.includes(event + key)) return true;
    if (state.segment && state.segment.date !== date) flush();
    if (key) state.seen.push(event + key);
    const seg = state.segment ??= newSegment(date, 'none', true, now);
    seg.timeMs.active += Math.min(300_000, Math.max(0, now - seg.endMs));
    touch(seg, now);
    if (event === 'UserPromptSubmit') addCount(seg, 'ai:prompts');
    if (event === 'PostToolUse') addCount(seg, toolAccount(input.tool_name));
    if (event === 'SubagentStart') addCount(seg, agentAccount(input.agent_type));
    if (event === 'PostModelRequest') {
      if (seg.provisional && !child) {
        const meta = metadata(input.transcript_path, turn);
        state.provider = meta.provider || state.provider;
        state.version = meta.version || state.version;
        seg.effort = meta.effort || 'none';
        seg.provisional = false;
      }
      const tokens = codexTokens(input.token_usage);
      addRequest(seg, cfg, {
        provider: state.provider, model: input.model || 'unknown', tokens, date,
        effort: seg.effort, speed: 'standard', main: !child,
        agent: child ? input.agent_type || 'subagent' : 'main',
      });
    }
    writeJsonAtomic(file, state);
    return true;
  });
  if (!done) throw new Error('Codex session lock timed out');
}
