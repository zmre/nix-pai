import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { codexHook } from '../../claude/hooks/lib/ai-journal/codex';
import { backfillCodex } from '../../claude/hooks/lib/ai-journal/codex-backfill';
import { ensureJournalDir, monthFiles } from '../../claude/hooks/lib/ai-journal/journal';
import { qty, testConfig, tmpDir, txnCount } from './helpers';

function fixture() {
  const cfg = testConfig();
  ensureJournalDir(cfg);
  const base = {
    session_id: 'session-1', turn_id: 'turn-1', cwd: '/nonexistent/project',
    model: 'gpt-6.3-astra', transcript_path: path.join(cfg.dir, 'rollout.jsonl'),
  };
  const send = (hook_event_name: string, extra = {}) =>
    codexHook(cfg, { ...base, hook_event_name, ...extra });
  const journal = () => monthFiles(cfg).map(f => fs.readFileSync(f, 'utf8')).join('');
  return { cfg, base, send, journal };
}

test('Codex accounts for disjoint token types once and keeps content private', () => {
  const { base, send, journal } = fixture();
  fs.writeFileSync(base.transcript_path, [
    { type: 'session_meta', payload: { model_provider: 'openai', cli_version: '0.179.0' } },
    { type: 'turn_context', payload: { turn_id: base.turn_id, effort: 'high' } },
  ].map(r => JSON.stringify(r)).join('\n'));
  send('UserPromptSubmit', { prompt: 'PRIVATE' });
  send('PostModelRequest', { status: 'failed', token_usage: null });
  for (let i = 0; i < 2; i++) {
    send('PostModelRequest', { response_id: 'r1', token_usage: {
      input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 10,
      output_tokens: 30, reasoning_output_tokens: 10,
    } });
    send('PostToolUse', { tool_use_id: 'a', tool_name: 'Bash', tool_input: { command: 'PRIVATE' } });
  }
  send('SubagentStart', { agent_id: 'a1', agent_type: 'reviewer' });
  send('Stop');
  send('SessionEnd');
  const text = journal().replace(/ +/g, ' ');
  expect(text).not.toContain('PRIVATE');
  expect(text.match(/harness:codex/g)).toHaveLength(1);
  for (const part of ['hv:0.179.0', 'effort:high', 'ai:prompts) 1 PROMPT', 'ai:api-requests) 1 REQ',
    'ai:tools:bash) 1 CALL', 'ai:agents:reviewer) 1 RUN', 'ai:context:peak) 100 CTX',
    'input:fresh) 50 TOK @@ $0.000400', 'input:cache-read) 40 TOK @@ $0.000016',
    'input:cache-write) 10 TOK @@ $0.000100', 'output:text) 20 TOK @@ $0.000800',
    'output:thinking) 10 TOK @@ $0.000400']) expect(text).toContain(part);
});

test('Codex tiers each request, handles missing transcripts, interrupts and resumes', () => {
  const { send, journal } = fixture();
  for (const n of [272000, 272001]) send('PostModelRequest', { token_usage: { input_tokens: n } });
  send('Interrupt');
  send('PostModelRequest', { turn_id: 'turn-2', model: 'unknown-model', token_usage: { output_tokens: 4 } });
  send('SessionEnd');
  expect(journal()).toContain('544001 TOK @@ $6.528016');
  expect(journal()).toContain('seg:2,');
  expect(journal()).toContain('unpriced:unknown-model');
});


function rollout(archive = false) {
  const home = tmpDir();
  const dir = path.join(home, archive ? 'archived_sessions' : 'sessions/2026/12/21');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout.jsonl');
  const now = Date.parse('2026-12-21T15:00:00Z');
  function record(type: string, payload: object) {
    fs.appendFileSync(file, JSON.stringify({ timestamp: new Date(now).toISOString(), type, payload }) + '\n');
  }
  record('session_meta', { id: 'session-1', model_provider: 'openai', cli_version: '0.179.0' });
  return { ...fixture(), home, file, now, record };
}

test('backfill prefers request records, ignores duplicate snapshots and resumes live numbering', async () => {
  const { cfg, home, record, journal, send } = rollout();
  record('turn_context', { model: 'gpt-6.2-sol', turn_id: 'turn-1' });
  record('event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: 'PRIVATE' } });
  record('event_msg', { type: 'user_message', message: 'PRIVATE' });
  const usage = { input_tokens: 100, cached_input_tokens: 40, output_tokens: 30 };
  for (let i = 0; i < 2; i++) {
    record('token_usage_record', { model: 'gpt-6.3-astra', usage, response_id: 'r1', turn_id: 'turn-1' });
    record('event_msg', { type: 'token_count', info: { last_token_usage: usage, total_token_usage: { total_tokens: 130 } } });
  }
  record('event_msg', { type: 'task_complete', turn_id: 'turn-1' });
  expect((await backfillCodex(cfg, home)).transactions).toBe(1);
  expect(qty(journal(), 'ai:prompts')).toBe(1);
  expect(qty(journal(), 'ai:api-requests')).toBe(1);
  expect(qty(journal(), 'ai:openai:gpt-6.3-astra:input:fresh')).toBe(60);
  expect(journal()).not.toContain('PRIVATE');
  expect((await backfillCodex(cfg, home)).transactions).toBe(0);
  send('UserPromptSubmit', { turn_id: 'turn-2' });
  send('Stop');
  expect(journal()).toContain('seg:2, turn:turn-2');
});

test('archived legacy rollouts deduplicate usage refreshes and recover cumulative deltas', async () => {
  const { cfg, home, record, journal } = rollout(true);
  record('turn_context', { model: 'gpt-5.2-codex' });
  for (const n of [100, 100, 150]) {
    record('event_msg', { type: 'token_count', info: {
      total_token_usage: { input_tokens: n, total_tokens: n },
      last_token_usage: n === 100 ? { input_tokens: 100 } : null,
    } });
  }
  expect((await backfillCodex(cfg, home)).transactions).toBe(1);
  expect(qty(journal(), 'ai:api-requests')).toBe(2);
  expect(qty(journal(), 'ai:openai:gpt-5.2-codex:input:fresh')).toBe(150);
});

test('backfill skips live turns and defers unfinished turns, then recovers counts without tokens', async () => {
  const { cfg, home, record, journal, now, base } = rollout();
  record('turn_context', { turn_id: base.turn_id });
  record('event_msg', { type: 'user_message' });
  record('event_msg', { type: 'task_complete' });
  for (const hook_event_name of ['UserPromptSubmit', 'Stop']) codexHook(cfg, { ...base, hook_event_name }, now);
  record('event_msg', { type: 'task_started', turn_id: 'second' });
  record('response_item', { type: 'message', role: 'user', content: 'instructions' });
  record('response_item', { type: 'function_call', name: 'shell', arguments: 'PRIVATE' });
  expect((await backfillCodex(cfg, home, now)).deferred).toBe(1);
  expect(txnCount(journal())).toBe(1);
  record('event_msg', { type: 'task_complete' });
  expect((await backfillCodex(cfg, home, now)).transactions).toBe(1);
  expect(qty(journal(), 'ai:tools:shell')).toBe(1);
  expect(journal().match(/ai:prompts/g)).toHaveLength(1);
  expect(journal()).not.toContain('PRIVATE');
  expect(journal()).not.toContain(' TOK');
});
