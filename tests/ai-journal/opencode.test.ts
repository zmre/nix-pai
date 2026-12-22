process.env.TZ = 'UTC';

import { describe, expect, test } from 'bun:test';
import { type OcData, type OcMessage, groupRoot, ocBreakdown, syncOpencode } from '../../claude/hooks/lib/ai-journal/opencode';
import { hledger, hledgerAvailable, qty, readJournal, testConfig, txnCount } from './helpers';

const T = (iso: string) => Date.parse(iso);

function msg(p: Partial<OcMessage> & { id: string; sessionId: string; created: number }): OcMessage {
  return {
    role: 'assistant',
    completed: p.created + 10_000,
    provider: 'avalon',
    model: 'qwen38-flash-next-ud-q4',
    variant: null,
    agent: 'build',
    tokens: { input: 100, output: 50, reasoning: 0, cacheRead: 1000, cacheWrite: 0, total: null },
    tools: [],
    human: false,
    ...p,
  };
}

function user(id: string, sessionId: string, created: number, human = true): OcMessage {
  return msg({ id, sessionId, created, role: 'user', completed: null, provider: '', model: '', human, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: null } });
}

const sessions: OcData['sessions'] = [
  { id: 'ses_root', parentId: null, directory: '/nonexistent/src/myproj', title: 'Fix the; build', version: '1.18.4', updatedMs: 0 },
  { id: 'ses_child', parentId: 'ses_root', directory: '/nonexistent/src/myproj', title: 'explore', version: '1.18.4', updatedMs: 0 },
];

describe('opencode tokens', () => {
  test('1.2.x: output included reasoning (total = in+out+cache)', () => {
    const b = ocBreakdown({ input: 10211, output: 160, reasoning: 41, cacheRead: 0, cacheWrite: 0, total: 10371 });
    expect(b.thinking).toBe(41);
    expect(b.text).toBe(119);
  });
  test('>=1.14 and v2: reasoning separate', () => {
    expect(ocBreakdown({ input: 10, output: 160, reasoning: 41, cacheRead: 0, cacheWrite: 0, total: 211 }).text).toBe(160);
    expect(ocBreakdown({ input: 10, output: 160, reasoning: 41, cacheRead: 0, cacheWrite: 0, total: null }).text).toBe(160);
  });
});

describe('opencode grouping', () => {
  test('children roll into the root; split by local day; agent tags for child', () => {
    const cfg = testConfig();
    const msgs = [
      user('u1', 'ses_root', T('2026-11-20T10:00:00Z')),
      msg({
        id: 'a1',
        sessionId: 'ses_root',
        created: T('2026-11-20T10:00:01Z'),
        tools: [
          { name: 'task', subagentType: 'explore', added: 0, removed: 0 },
          { name: 'edit', added: 7, removed: 2 },
          { name: 'skill', skill: 'ironcore-rust-language', added: 0, removed: 0 },
        ],
      }),
      msg({ id: 'c1', sessionId: 'ses_child', agent: 'explore', created: T('2026-11-20T10:00:05Z'), tools: [{ name: 'read', added: 0, removed: 0 }] }),
      user('syn', 'ses_root', T('2026-11-20T10:00:30Z'), false),
      user('u2', 'ses_root', T('2026-11-21T09:00:00Z')),
      msg({ id: 'a2', sessionId: 'ses_root', created: T('2026-11-21T09:00:01Z') }),
    ];
    const groups = groupRoot(cfg, 'ses_root', msgs);
    expect(groups.length).toBe(2);
    const [g1, g2] = groups;
    expect(g1.seg.date).toBe('2026-11-20');
    expect(g1.seg.counts['ai:prompts']).toBe(1);
    expect(g1.seg.counts['ai:api-requests']).toBe(2);
    expect(g1.seg.counts['ai:agents:explore']).toBe(1);
    expect(g1.seg.counts['ai:skills:ironcore-rust-language']).toBe(1);
    expect(g1.seg.counts['ai:tools:read']).toBe(1);
    expect(g1.seg.lines).toEqual({ added: 7, removed: 2 });
    expect(g1.seg.ctxPeak).toBe(1100); // root messages only
    expect(Object.values(g1.seg.tokens).some((t) => t.agent === 'explore')).toBe(true);
    expect(g2.seg.date).toBe('2026-11-21');
  });

  test('variant change on the root splits; child variant does not', () => {
    const cfg = testConfig();
    const groups = groupRoot(cfg, 'ses_root', [
      msg({ id: 'a1', sessionId: 'ses_root', created: T('2026-11-20T10:00:00Z'), variant: 'high' }),
      msg({ id: 'c1', sessionId: 'ses_child', created: T('2026-11-20T10:00:05Z'), variant: 'low' }),
      msg({ id: 'a2', sessionId: 'ses_root', created: T('2026-11-20T10:01:00Z'), variant: 'high' }),
      msg({ id: 'a3', sessionId: 'ses_root', created: T('2026-11-20T10:02:00Z'), variant: 'max' }),
    ]);
    expect(groups.map((g) => g.seg.effort)).toEqual(['high', 'max']);
  });

  test('sync writes closed groups only, once; local providers get $0 + equivalent posting', async () => {
    const cfg = testConfig();
    const data: OcData = {
      sessions,
      messages: [
        user('u1', 'ses_root', T('2026-11-20T10:00:00Z')),
        msg({ id: 'a1', sessionId: 'ses_root', created: T('2026-11-20T10:00:01Z') }),
        msg({ id: 'c1', sessionId: 'ses_child', agent: 'explore', created: T('2026-11-20T10:00:05Z'), provider: 'anthropic', model: 'claude-sonnet-5-5', tokens: { input: 1000, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: null } }),
        user('u2', 'ses_root', T('2026-11-21T09:00:00Z')),
        msg({ id: 'a2', sessionId: 'ses_root', created: T('2026-11-21T09:00:01Z') }),
      ],
    };
    // "now" is 1h after the last message on 11-21: day 1 closed, day 2 open.
    const now = T('2026-11-21T10:00:00Z');
    let rep = await syncOpencode(cfg, now, data);
    expect(rep.written).toBe(1);
    expect(rep.openGroups).toBe(1);
    let j = readJournal(cfg);
    expect(txnCount(j)).toBe(1);
    expect(j).toContain('2026-11-20 opencode | Fix the build  ; project:myproj, harness:opencode, hv:1.18.4, session:ses_root, seg:1, effort:default');
    expect(j).toMatch(/\(ai:avalon:qwen38-flash-next-ud-q4:input:fresh\)\s+100 TOK @@ \$0\.000000/);
    expect(j).toMatch(/\(ai:anthropic:claude-sonnet-5-5:input:fresh\)\s+1000 TOK @@ \$0\.002000\s+; agent:explore/);
    // equivalent at sonnet-5-5 rates: 100*2 + 1000*0.1 + 50*10 per M
    expect(j).toMatch(/\(ai-equivalent:avalon:qwen38-flash-next-ud-q4\)\s+\$0\.000800/);
    // Re-running is a no-op.
    rep = await syncOpencode(cfg, now, data);
    expect(rep.written).toBe(0);
    // 7h later the session is idle: day 2 is written.
    rep = await syncOpencode(cfg, T('2026-11-21T16:00:00Z'), data);
    expect(rep.written).toBe(1);
    j = readJournal(cfg);
    expect(txnCount(j)).toBe(2);
    expect(j).toContain('seg:2');
    expect(qty(j, 'ai:prompts')).toBe(1);
    if (hledgerAvailable()) {
      hledger(cfg, 'check');
      expect(hledger(cfg, 'bal', 'ai-equivalent', '-N', '--commodity-style=$1.000000')).toContain('$0.001600');
      // the anchored query excludes the equivalent root
      expect(hledger(cfg, 'bal', '^ai:', '-B', '-N', '--depth', '1')).not.toContain('equivalent');
    }
    console.log(`\n--- sample opencode ---\n${j}`);
  });
});
