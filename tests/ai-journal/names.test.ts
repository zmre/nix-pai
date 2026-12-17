import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  agentAccount,
  projectFromCwd,
  sanitizeDescription,
  sanitizeSegment,
  skillAccount,
  toolAccount,
} from '../../claude/hooks/lib/ai-journal/names';
import { normalizeModel, priceFor } from '../../claude/hooks/lib/ai-journal/pricing';
import { tmpDir } from './helpers';

describe('account naming', () => {
  test('tools are lowercase; MCP tools are split by server', () => {
    expect(toolAccount('Bash')).toBe('ai:tools:bash');
    expect(toolAccount('WebFetch')).toBe('ai:tools:webfetch');
    expect(toolAccount('mcp__laya__laya_decide')).toBe('ai:tools:mcp:laya:laya-decide');
    expect(toolAccount('mcp__claude_ai_Gmail__search_threads')).toBe('ai:tools:mcp:claude-ai-gmail:search-threads');
  });

  test('skills use the part after the last colon', () => {
    expect(skillAccount('claude:unslop')).toBe('ai:skills:unslop');
    expect(skillAccount('ironcore-rust-language')).toBe('ai:skills:ironcore-rust-language');
    expect(skillAccount('a:b:Code Review')).toBe('ai:skills:code-review');
  });

  test('agents: lowercase, namespace dropped, default general-purpose', () => {
    expect(agentAccount('Explore')).toBe('ai:agents:explore');
    expect(agentAccount('claude:engineer')).toBe('ai:agents:engineer');
    expect(agentAccount(undefined)).toBe('ai:agents:general-purpose');
    expect(agentAccount('')).toBe('ai:agents:general-purpose');
  });

  test('segments: whitespace, colon, semicolon, brackets become dashes', () => {
    expect(sanitizeSegment('Qwen3:30B a3b')).toBe('qwen3-30b-a3b');
    expect(sanitizeSegment('x;y(z)')).toBe('x-y-z');
    expect(sanitizeDescription('a;b\nc')).toBe('a b c');
  });

  test('model normalization for pricing', () => {
    expect(normalizeModel('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5');
    expect(normalizeModel('claude-opus-5-5[1m]')).toBe('claude-opus-5-5');
    expect(normalizeModel('anthropic/claude-sonnet-5-5')).toBe('claude-sonnet-5-5');
    expect(priceFor('claude-opus-5-5', '2026-12-15')?.input).toBe(4);
    expect(priceFor('nope', '2026-12-15')).toBeNull();
  });
});

describe('project detection', () => {
  const root = tmpDir('aj-proj-');

  test('plain git repo: toplevel basename (from a subdir too)', () => {
    const repo = path.join(root, 'plain-repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
    expect(projectFromCwd(repo)).toBe('plain-repo');
    expect(projectFromCwd(path.join(repo, 'src', 'deep'))).toBe('plain-repo');
  });

  test('linked worktree (bare layout): parent directory basename', () => {
    const proj = path.join(root, 'mbr-markdown-browser');
    const wt = path.join(proj, '2026-12-15-csv-tsv-handling');
    const main = path.join(proj, 'main');
    for (const [dir, name] of [
      [wt, '2026-12-15-csv-tsv-handling'],
      [main, 'main'],
    ]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${proj}/.bare/worktrees/${name}\n`);
    }
    expect(projectFromCwd(wt)).toBe('mbr-markdown-browser');
    expect(projectFromCwd(main)).toBe('mbr-markdown-browser');
  });

  test('submodule .git file is not a worktree', () => {
    const sub = path.join(root, 'outer', 'vendored-lib');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, '.git'), 'gitdir: ../.git/modules/vendored-lib\n');
    expect(projectFromCwd(sub)).toBe('vendored-lib');
  });

  test('removed worktree: dated basename -> parent', () => {
    expect(projectFromCwd('/Users/x/src/sideprojects/mbr-markdown-browser/2026-12-15-csv-tsv-handling')).toBe(
      'mbr-markdown-browser',
    );
    expect(projectFromCwd('/Users/x/src/ledgeline/2026-11-14-simplefin/src/lib')).toBe('ledgeline');
    expect(projectFromCwd('/Users/x/src/gone-project')).toBe('gone-project');
  });
});
