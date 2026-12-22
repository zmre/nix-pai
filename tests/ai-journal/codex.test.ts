import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { codexHook } from '../../claude/hooks/lib/ai-journal/codex';
import { ensureJournalDir, monthFiles } from '../../claude/hooks/lib/ai-journal/journal';
import { testConfig } from './helpers';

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
