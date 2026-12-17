process.env.TZ = 'UTC';

import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  type ClaudeState,
  isHumanPrompt,
  loadState,
  processSession,
  saveState,
  sweep,
  usageToBreakdown,
} from '../../claude/hooks/lib/ai-journal/claude';
import { segMarker } from '../../claude/hooks/lib/ai-journal/journal';
import {
  aiTitle,
  append,
  apiRequest,
  assistant,
  costState,
  hledger,
  hledgerAvailable,
  humanPrompt,
  metaReminder,
  qty,
  readJournal,
  sessionFiles,
  subagentFile,
  taskNotification,
  testConfig,
  toolResult,
  turnDuration,
  txnCount,
} from './helpers';

const stop = (cfg: any, sf: any) => processSession(cfg, sf.sessionId, sf.main, { flush: false });
const end = (cfg: any, sf: any) => processSession(cfg, sf.sessionId, sf.main, { flush: true });

describe('usage parsing', () => {
  test('thinking is split out of output_tokens', () => {
    const t = usageToBreakdown({ input_tokens: 1, output_tokens: 389, output_tokens_details: { thinking_tokens: 97 } })!;
    expect(t.thinking).toBe(97);
    expect(t.text).toBe(292);
    expect(t.text + t.thinking).toBe(389);
  });

  test('cache writes split into 5m/1h; unsplit writes default to 5m', () => {
    const split = usageToBreakdown({
      input_tokens: 2,
      cache_creation_input_tokens: 300,
      cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
    })!;
    expect(split.cw5m).toBe(100);
    expect(split.cw1h).toBe(200);
    const unsplit = usageToBreakdown({ input_tokens: 2, cache_creation_input_tokens: 300 })!;
    expect(unsplit.cw5m).toBe(300);
    expect(unsplit.cw1h).toBe(0);
  });

  test('all-zero usage is not a request', () => {
    expect(usageToBreakdown({ input_tokens: 0, output_tokens: 0 })).toBeNull();
  });
});

describe('prompt detection', () => {
  test('only real human prompts count', () => {
    expect(isHumanPrompt(humanPrompt('2026-12-15T10:00:00Z'))).toBe(true);
    expect(isHumanPrompt(toolResult('2026-12-15T10:00:00Z'))).toBe(false);
    expect(isHumanPrompt(taskNotification('2026-12-15T10:00:00Z'))).toBe(false);
    expect(isHumanPrompt(metaReminder('2026-12-15T10:00:00Z'))).toBe(false);
    // Legacy records without `origin` fall back to content heuristics.
    expect(isHumanPrompt({ type: 'user', message: { content: 'hello' } })).toBe(true);
    expect(isHumanPrompt({ type: 'user', message: { content: '<task-notification>x' } })).toBe(false);
    expect(isHumanPrompt({ type: 'user', isCompactSummary: true, message: { content: 'This session is...' } })).toBe(false);
  });
});

describe('claude ingest', () => {
  test('usage is counted once per requestId; tool_use blocks counted per record', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    append(sf.main, [
      humanPrompt('2026-12-15T10:00:00Z'),
      // zero-usage record first (seen in real data), then the real one
      {
        ...assistant({ ts: '2026-12-15T10:00:01Z', reqId: 'r1', usage: {} })[0],
      },
      assistant({
        ts: '2026-12-15T10:00:02Z',
        reqId: 'r1',
        usage: { input: 10, cacheRead: 1000, output: 50, thinking: 20 },
        blocks: ['thinking', { name: 'Read' }, { name: 'Bash' }, { name: 'Bash' }],
      }),
      toolResult('2026-12-15T10:00:03Z'),
      taskNotification('2026-12-15T10:00:04Z'),
      metaReminder('2026-12-15T10:00:05Z'),
    ]);
    stop(cfg, sf);
    end(cfg, sf);
    const j = readJournal(cfg);
    expect(txnCount(j)).toBe(1);
    expect(qty(j, 'ai:anthropic:claude-opus-5-5:input:fresh')).toBe(10);
    expect(qty(j, 'ai:anthropic:claude-opus-5-5:input:cache-read')).toBe(1000);
    expect(qty(j, 'ai:anthropic:claude-opus-5-5:output:text')).toBe(30);
    expect(qty(j, 'ai:anthropic:claude-opus-5-5:output:thinking')).toBe(20);
    expect(qty(j, 'ai:api-requests')).toBe(1);
    expect(qty(j, 'ai:prompts')).toBe(1);
    expect(qty(j, 'ai:tools:bash')).toBe(2);
    expect(qty(j, 'ai:tools:read')).toBe(1);
  });

  test('cost is per request: thinking at output rate, 5m=1.25x, 1h=2x input', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    append(sf.main, [
      assistant({
        ts: '2026-12-15T10:00:00Z',
        reqId: 'r1',
        usage: { input: 1_000_000, cw5m: 1_000_000, cw1h: 1_000_000, cacheRead: 1_000_000, output: 2_000_000, thinking: 1_000_000 },
      }),
    ]);
    end(cfg, sf);
    const j = readJournal(cfg);
    expect(j).toContain('(ai:anthropic:claude-opus-5-5:input:fresh)');
    expect(j).toMatch(/input:fresh\)\s+1000000 TOK @@ \$4\.000000/);
    expect(j).toMatch(/input:cache-read\)\s+1000000 TOK @@ \$0\.200000/);
    expect(j).toMatch(/cache-write:5m\)\s+1000000 TOK @@ \$5\.000000/);
    expect(j).toMatch(/cache-write:1h\)\s+1000000 TOK @@ \$8\.000000/);
    expect(j).toMatch(/output:text\)\s+1000000 TOK @@ \$20\.000000/);
    expect(j).toMatch(/output:thinking\)\s+1000000 TOK @@ \$20\.000000/);
  });

  test('day boundary starts a new segment; prompts and turn time follow their day', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    append(sf.main, [
      humanPrompt('2026-12-15T23:58:00Z'),
      assistant({ ts: '2026-12-15T23:59:00Z', reqId: 'r1', usage: { input: 5, output: 5 } }),
      turnDuration('2026-12-15T23:59:30Z', 60_000),
      humanPrompt('2026-12-16T00:01:00Z'),
      assistant({ ts: '2026-12-16T00:02:00Z', reqId: 'r2', usage: { input: 7, output: 7 } }),
      turnDuration('2026-12-16T00:02:30Z', 120_000),
    ]);
    stop(cfg, sf);
    const mid = readJournal(cfg);
    expect(txnCount(mid)).toBe(1); // day 1 closed by the later-dated record
    expect(mid).toContain('2026-12-15 claude-code');
    end(cfg, sf);
    const j = readJournal(cfg);
    expect(txnCount(j)).toBe(2);
    const [d1, d2] = j.split(/\n(?=\d{4}-)/);
    expect(d1).toContain('seg:1');
    expect(qty(d1, 'ai:anthropic:claude-opus-5-5:input:fresh')).toBe(5);
    expect(qty(d1, 'ai:time:active')).toBe(1);
    expect(d2).toContain('2026-12-16 claude-code');
    expect(d2).toContain('seg:2');
    expect(qty(d2, 'ai:prompts')).toBe(1);
    expect(qty(d2, 'ai:time:active')).toBe(2);
  });

  test('main-thread effort change splits; the prompt that preceded it moves along', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    append(sf.main, [
      humanPrompt('2026-12-15T10:00:00Z'),
      assistant({ ts: '2026-12-15T10:00:10Z', reqId: 'r1', usage: { input: 1, output: 1 }, effort: 'medium' }),
      humanPrompt('2026-12-15T10:05:00Z'),
      apiRequest('2026-12-15T10:05:01Z', 'high'),
      assistant({ ts: '2026-12-15T10:05:10Z', reqId: 'r2', usage: { input: 2, output: 2 }, effort: 'high' }),
      assistant({ ts: '2026-12-15T10:05:20Z', reqId: 'r3', usage: { input: 3, output: 3 }, effort: 'high' }),
    ]);
    end(cfg, sf);
    const j = readJournal(cfg);
    expect(txnCount(j)).toBe(2);
    const [a, b] = j.split(/\n(?=\d{4}-)/);
    expect(a).toContain('effort:medium');
    expect(qty(a, 'ai:prompts')).toBe(1);
    expect(b).toContain('effort:high');
    expect(qty(b, 'ai:prompts')).toBe(1);
    expect(qty(b, 'ai:api-requests')).toBe(2);
  });

  test('subagent effort/speed differences never split; they become posting tags', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    append(sf.main, [
      humanPrompt('2026-12-15T10:00:00Z'),
      assistant({
        ts: '2026-12-15T10:00:10Z',
        reqId: 'm1',
        usage: { input: 10, output: 100 },
        blocks: [{ name: 'Agent', input: { subagent_type: 'Explore' } }],
      }),
      assistant({ ts: '2026-12-15T10:02:00Z', reqId: 'm2', usage: { input: 10, output: 100, speed: 'fast' } }),
    ]);
    const sub = subagentFile(sf, 'a1', 'Explore');
    append(sub, [
      assistant({ ts: '2026-12-15T10:00:20Z', reqId: 's1', usage: { input: 5, output: 40 }, sidechain: true, effort: 'low' }),
      assistant({ ts: '2026-12-15T10:00:30Z', reqId: 's2', usage: { input: 5, output: 60 }, sidechain: true, effort: 'low' }),
    ]);
    end(cfg, sf);
    const j = readJournal(cfg);
    expect(txnCount(j)).toBe(1);
    expect(j).toContain('effort:medium');
    // main, standard speed: no posting tag
    expect(j).toMatch(/\(ai:anthropic:claude-opus-5-5:output:text\)\s+100 TOK @@ \$0\.002000\n/);
    // main, fast: 2x price, speed tag
    expect(j).toMatch(/output:text\)\s+100 TOK @@ \$0\.004000\s+; speed:fast/);
    // subagent with different effort: agent + effort tags, summed
    expect(j).toMatch(/output:text\)\s+100 TOK @@ \$0\.002000\s+; agent:explore, effort:low/);
    expect(qty(j, 'ai:agents:explore')).toBe(1);
    expect(qty(j, 'ai:api-requests')).toBe(4);
  });

  test('main plus two subagent types: token postings split by agent', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    append(sf.main, [
      humanPrompt('2026-12-15T10:00:00Z'),
      assistant({
        ts: '2026-12-15T10:00:10Z',
        reqId: 'm1',
        usage: { input: 100, cacheRead: 5000, output: 300, thinking: 100 },
        blocks: [{ name: 'Agent', input: { subagent_type: 'Explore' } }, { name: 'Agent', input: { subagent_type: 'claude:engineer' } }],
      }),
    ]);
    append(subagentFile(sf, 'e1', 'Explore'), [
      assistant({ ts: '2026-12-15T10:00:20Z', reqId: 'e1', usage: { input: 50, cacheRead: 2000, output: 80 }, sidechain: true, blocks: [{ name: 'Grep' }] }),
    ]);
    append(subagentFile(sf, 'g1', 'claude:engineer'), [
      assistant({ ts: '2026-12-15T10:00:30Z', reqId: 'g1', usage: { input: 70, cacheRead: 3000, output: 90 }, sidechain: true, effort: 'high', blocks: [{ name: 'Edit' }] }),
    ]);
    // A subagent file without meta.json falls back to attributionAgent.
    append(subagentFile(sf, 'x1'), [
      assistant({ ts: '2026-12-15T10:00:40Z', reqId: 'x1', usage: { input: 1, output: 1 }, sidechain: true, attributionAgent: 'Plan' }),
    ]);
    end(cfg, sf);
    const j = readJournal(cfg);
    expect(j).toMatch(/input:fresh\)\s+100 TOK @@ \$0\.000400\n/);
    expect(j).toMatch(/input:fresh\)\s+50 TOK @@ \$0\.000200\s+; agent:explore\n/);
    expect(j).toMatch(/input:fresh\)\s+70 TOK @@ \$0\.000280\s+; agent:engineer, effort:high\n/);
    expect(j).toMatch(/input:fresh\)\s+1 TOK @@ \$0\.000004\s+; agent:plan\n/);
    expect(qty(j, 'ai:agents:explore')).toBe(1);
    expect(qty(j, 'ai:agents:engineer')).toBe(1);
    expect(qty(j, 'ai:tools:agent')).toBe(2);
    expect(qty(j, 'ai:tools:grep')).toBe(1);
    expect(qty(j, 'ai:context:peak')).toBe(5100); // main thread only
    if (hledgerAvailable()) {
      hledger(cfg, 'check');
      const low = hledger(cfg, 'bal', 'ai:anthropic', 'tag:agent=explore', '-N');
      expect(low).toContain('50 TOK');
      expect(low).toContain('2,000 TOK');
    }
    console.log(`\n--- sample (main + 2 subagent types) ---\n${j}`);
  });

  test('haiku 5.5 long-context tier is applied per request, not on totals', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    append(sf.main, [
      // two requests of 60K prompt each: 120K total but each below 100K
      assistant({ ts: '2026-12-15T10:00:00Z', reqId: 'h1', model: 'claude-haiku-5-5', usage: { input: 60_000, output: 1000 } }),
      assistant({ ts: '2026-12-15T10:00:01Z', reqId: 'h2', model: 'claude-haiku-5-5', usage: { input: 60_000, output: 1000 } }),
      // one 200K request: long-context rates
      assistant({ ts: '2026-12-15T10:00:02Z', reqId: 'h3', model: 'claude-haiku-5-5', usage: { input: 200_000, output: 1000 } }),
    ]);
    end(cfg, sf);
    const j = readJournal(cfg);
    // 120000 * 0.10/M + 200000 * 0.50/M = 0.012 + 0.1
    expect(j).toMatch(/claude-haiku-5-5:input:fresh\)\s+320000 TOK @@ \$0\.112000/);
    // 2000 * 0.50/M + 1000 * 2.50/M
    expect(j).toMatch(/claude-haiku-5-5:output:text\)\s+3000 TOK @@ \$0\.003500/);
  });

  test('unknown models are unpriced and tagged', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    append(sf.main, [assistant({ ts: '2026-12-15T10:00:00Z', reqId: 'u1', model: 'claude-mystery-9', usage: { input: 5, output: 5 } })]);
    end(cfg, sf);
    const j = readJournal(cfg);
    expect(j).toContain('unpriced:claude-mystery-9');
    expect(j).toMatch(/claude-mystery-9:input:fresh\)\s+5 TOK\n/);
  });

  test('cost-state deltas: api/tool time and lines; reset on new process', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    append(sf.main, [
      assistant({ ts: '2026-12-15T10:00:00Z', reqId: 'r1', usage: { input: 1, output: 1 } }),
      costState({ startTime: 1, api: 60_000, tool: 30_000, added: 10, removed: 2 }),
      assistant({ ts: '2026-12-15T10:10:00Z', reqId: 'r2', usage: { input: 1, output: 1 } }),
      costState({ startTime: 1, api: 120_000, tool: 60_000, added: 15, removed: 2 }),
      // resumed in a new process: counters restart
      assistant({ ts: '2026-12-15T11:00:00Z', reqId: 'r3', usage: { input: 1, output: 1 } }),
      costState({ startTime: 2, api: 6_000, tool: 0, added: 1, removed: 1 }),
    ]);
    end(cfg, sf);
    const j = readJournal(cfg);
    expect(qty(j, 'ai:time:api')).toBe(2.1);
    expect(qty(j, 'ai:time:tool')).toBe(1);
    expect(qty(j, 'ai:code:lines:added')).toBe(16);
    expect(qty(j, 'ai:code:lines:removed')).toBe(3);
  });

  test('side usage only known from cost-state is posted once with src:side', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    const mu = (input: number, out: number, web = 0) => ({
      'claude-opus-5-5': { inputTokens: input, outputTokens: out, thinkingTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: web, costUSD: 0 },
    });
    append(sf.main, [
      assistant({ ts: '2026-12-15T10:00:00Z', reqId: 'r1', usage: { input: 100, output: 10 } }),
      // cost-state saw 40 extra input tokens and 3 web searches (side queries)
      costState({ startTime: 1, modelUsage: mu(140, 10, 3) }),
    ]);
    stop(cfg, sf);
    // Same cumulative totals again after a new transcript request covers them.
    append(sf.main, [
      assistant({ ts: '2026-12-15T10:05:00Z', reqId: 'r2', usage: { input: 50, output: 5 } }),
      costState({ startTime: 1, modelUsage: mu(190, 15, 3) }),
    ]);
    end(cfg, sf);
    const j = readJournal(cfg);
    expect(j).toMatch(/input:fresh\)\s+150 TOK @@ \$0\.000600\n/);
    expect(j).toMatch(/input:fresh\)\s+40 TOK @@ \$0\.000160\s+; src:side/);
    expect(j).toMatch(/claude-opus-5-5:web-search\)\s+3 SEARCH @@ \$0\.030000\s+; src:side/);
    expect(qty(j, 'ai:api-requests')).toBe(2); // side usage adds no requests
  });

  test('title: latest ai-title wins, else first prompt', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    append(sf.main, [
      humanPrompt('2026-12-15T10:00:00Z', 'please fix the; weird\nbug in the parser and then also do a lot of other things after'),
      assistant({ ts: '2026-12-15T10:00:01Z', reqId: 'r1', usage: { input: 1, output: 1 } }),
    ]);
    end(cfg, sf);
    let j = readJournal(cfg);
    // newlines and `;` stripped, truncated to ~60 chars
    expect(j).toContain('claude-code | please fix the weird bug in the parser and then also do a l…  ;');
    const cfg2 = testConfig();
    const sf2 = sessionFiles(cfg2);
    append(sf2.main, [
      humanPrompt('2026-12-15T10:00:00Z', 'x'),
      aiTitle('First title'),
      assistant({ ts: '2026-12-15T10:00:01Z', reqId: 'r1', usage: { input: 1, output: 1 } }),
      aiTitle('Better title'),
    ]);
    end(cfg2, sf2);
    j = readJournal(cfg2);
    expect(j).toContain('claude-code | Better title  ;');
  });
});

describe('exactly-once', () => {
  test('repeated Stop calls never duplicate; SessionEnd flushes once', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    append(sf.main, [humanPrompt('2026-12-15T10:00:00Z'), assistant({ ts: '2026-12-15T10:00:01Z', reqId: 'r1', usage: { input: 1, output: 1 } })]);
    for (let i = 0; i < 5; i++) stop(cfg, sf);
    expect(txnCount(readJournal(cfg))).toBe(0);
    append(sf.main, [assistant({ ts: '2026-12-15T10:01:00Z', reqId: 'r2', usage: { input: 2, output: 2 } })]);
    stop(cfg, sf);
    stop(cfg, sf);
    end(cfg, sf);
    end(cfg, sf);
    const j = readJournal(cfg);
    expect(txnCount(j)).toBe(1);
    expect(qty(j, 'ai:anthropic:claude-opus-5-5:input:fresh')).toBe(3);
    // Resume after SessionEnd continues with seg:2
    append(sf.main, [assistant({ ts: '2026-12-15T12:00:00Z', reqId: 'r3', usage: { input: 4, output: 4 } })]);
    end(cfg, sf);
    const j2 = readJournal(cfg);
    expect(txnCount(j2)).toBe(2);
    expect(j2).toContain('seg:2');
  });

  test('partial trailing line is not consumed until complete', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    const rec = JSON.stringify(assistant({ ts: '2026-12-15T10:00:01Z', reqId: 'r1', usage: { input: 9, output: 1 } })[0]);
    fs.mkdirSync(path.dirname(sf.main), { recursive: true });
    fs.writeFileSync(sf.main, rec.slice(0, 40));
    stop(cfg, sf);
    fs.appendFileSync(sf.main, rec.slice(40) + '\n');
    end(cfg, sf);
    expect(qty(readJournal(cfg), 'ai:anthropic:claude-opus-5-5:input:fresh')).toBe(9);
  });

  test('crash after append but before state update: recovery does not duplicate', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    append(sf.main, [assistant({ ts: '2026-12-15T10:00:01Z', reqId: 'r1', usage: { input: 1, output: 1 } })]);
    end(cfg, sf);
    const once = readJournal(cfg);
    expect(txnCount(once)).toBe(1);
    // Simulate: state still lists the transaction as pending (crash before step 4).
    const st = loadState(cfg, sf.sessionId) as ClaudeState;
    const text = once.trim();
    st.pending = [{ file: '2026-12.journal', marker: segMarker(sf.sessionId, 1), text }];
    st.closed = false;
    saveState(cfg, st);
    stop(cfg, sf);
    end(cfg, sf);
    expect(txnCount(readJournal(cfg))).toBe(1);
  });

  test('crash after state save but before append: recovery writes it once', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    append(sf.main, [assistant({ ts: '2026-12-15T10:00:01Z', reqId: 'r1', usage: { input: 1, output: 1 } })]);
    end(cfg, sf);
    const text = readJournal(cfg).trim();
    // Wipe the journal (append never happened) and leave it pending in state.
    fs.writeFileSync(path.join(cfg.dir, '2026-12.journal'), '');
    const st = loadState(cfg, sf.sessionId) as ClaudeState;
    st.pending = [{ file: '2026-12.journal', marker: segMarker(sf.sessionId, 1), text }];
    saveState(cfg, st);
    stop(cfg, sf);
    stop(cfg, sf);
    expect(txnCount(readJournal(cfg))).toBe(1);
  });

  test('lost state for a session already in the journals: no rewrite of history', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    append(sf.main, [assistant({ ts: '2026-12-15T10:00:01Z', reqId: 'r1', usage: { input: 1, output: 1 } })]);
    end(cfg, sf);
    fs.rmSync(path.join(cfg.dir, '.state', `${sf.sessionId}.json`));
    append(sf.main, [assistant({ ts: '2026-12-15T11:00:00Z', reqId: 'r2', usage: { input: 2, output: 2 } })]);
    end(cfg, sf);
    const j = readJournal(cfg);
    expect(txnCount(j)).toBe(1); // r2 was already on disk when state was rebuilt
    append(sf.main, [assistant({ ts: '2026-12-15T12:00:00Z', reqId: 'r3', usage: { input: 3, output: 3 } })]);
    end(cfg, sf);
    const j2 = readJournal(cfg);
    expect(txnCount(j2)).toBe(2);
    expect(j2).toContain('seg:2');
  });

  test('SessionStart sweep flushes idle/previous-day sessions and prunes old state', () => {
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    append(sf.main, [assistant({ ts: '2026-12-15T10:00:00Z', reqId: 'r1', usage: { input: 1, output: 1 } })]);
    stop(cfg, sf);
    const t0 = Date.parse('2026-12-15T10:30:00Z');
    // Active 30 min ago, same day: left alone; the current session is skipped.
    expect(sweep(cfg, undefined, t0).flushed).toBe(0);
    expect(sweep(cfg, sf.sessionId, Date.parse('2026-12-16T09:00:00Z')).flushed).toBe(0);
    // Next day: flushed exactly once.
    expect(sweep(cfg, 'other', Date.parse('2026-12-16T09:00:00Z')).flushed).toBe(1);
    expect(sweep(cfg, 'other', Date.parse('2026-12-16T09:05:00Z')).flushed).toBe(0);
    expect(txnCount(readJournal(cfg))).toBe(1);
    // Pruned 45+ days after the flush.
    const flushedAt = (loadState(cfg, sf.sessionId) as ClaudeState).flushedAtMs!;
    expect(sweep(cfg, 'other', flushedAt + 46 * 86400_000).pruned).toBe(1);
    expect(loadState(cfg, sf.sessionId)).toBeNull();
  });

  test('generated journal passes hledger check', () => {
    if (!hledgerAvailable()) return;
    const cfg = testConfig();
    const sf = sessionFiles(cfg);
    append(sf.main, [
      humanPrompt('2026-12-15T10:00:00Z'),
      assistant({
        ts: '2026-12-15T10:00:01Z',
        reqId: 'r1',
        usage: { input: 1234, cacheRead: 1_234_567, cw5m: 100, cw1h: 200, output: 5000, thinking: 1000 },
        blocks: [{ name: 'mcp__laya__laya_decide' }, { name: 'Skill', input: { skill: 'claude:unslop' } }],
      }),
      turnDuration('2026-12-15T10:01:00Z', 90_000),
    ]);
    end(cfg, sf);
    hledger(cfg, 'check');
    const bal = hledger(cfg, 'bal', 'ai:anthropic', '-B', '-N');
    expect(bal).toContain('$');
    const tools = hledger(cfg, 'bal', 'ai:tools', 'ai:skills', '-N', '--flat');
    expect(tools).toContain('ai:tools:mcp:laya:laya-decide');
    expect(tools).toContain('ai:skills:unslop');
    // thousands separators must not be read as decimals
    expect(hledger(cfg, 'bal', 'cache-read', '-N')).toContain('1,234,567 TOK');
  });
});
