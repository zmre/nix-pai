/**
 * AI usage journal configuration.
 *
 * Precedence (highest first):
 *   1. Explicit overrides passed by the CLI (--dir)
 *   2. Environment: AI_JOURNAL_DIR, AI_JOURNAL_CONFIG (path to a JSON file)
 *   3. Build-time JSON generated from `pai.aiJournal` (@paiBasePath@ is
 *      substituted by the Nix build; unsubstituted in tests/dev)
 *   4. Built-in defaults
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface PerMTokRates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface AiJournalConfig {
  /** Journal directory (month files + ai.journal + .state/) */
  dir: string;
  /** Providers treated as local: priced at $0 plus an ai-equivalent:<provider>:<model> posting */
  localProviders: string[];
  /** Flat per-MTok reference rates for ai-equivalent:* postings */
  equivalentRates: PerMTokRates;
  /** Optional context-window overrides keyed by model id (or provider:model) */
  contextWindows: Record<string, number>;
  /** Idle threshold after which an open segment is considered closed */
  idleHours: number;
  /** Prune state for sessions flushed more than this many days ago */
  pruneDays: number;
  /** Root of Claude Code transcripts */
  claudeProjectsDir: string;
  /** opencode SQLite database */
  opencodeDb: string;
}

const BUILD_CONFIG_PATH = '@paiBasePath@/claude/ai-journal.json';

export const DEFAULT_CONFIG: AiJournalConfig = {
  dir: '~/.claude/journals',
  localProviders: ['avalon', 'localhost', 'ollama', 'lmstudio'],
  // claude-sonnet-5-5 list rates (cache write = 1.25x input)
  equivalentRates: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  contextWindows: {},
  idleHours: 6,
  pruneDays: 45,
  claudeProjectsDir: '~/.claude/projects',
  opencodeDb: '~/.local/share/opencode/opencode.db',
};

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function readJson(file: string): Partial<AiJournalConfig> {
  try {
    if (!file || file.startsWith('@')) return {};
    if (!fs.existsSync(file)) return {};
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

export function loadConfig(overrides: Partial<AiJournalConfig> = {}): AiJournalConfig {
  const fromBuild = readJson(BUILD_CONFIG_PATH);
  const fromEnvFile = readJson(process.env.AI_JOURNAL_CONFIG ?? '');
  const env: Partial<AiJournalConfig> = {};
  if (process.env.AI_JOURNAL_DIR) env.dir = process.env.AI_JOURNAL_DIR;
  if (process.env.AI_JOURNAL_CLAUDE_PROJECTS) env.claudeProjectsDir = process.env.AI_JOURNAL_CLAUDE_PROJECTS;
  if (process.env.AI_JOURNAL_OPENCODE_DB) env.opencodeDb = process.env.AI_JOURNAL_OPENCODE_DB;

  const merged: AiJournalConfig = {
    ...DEFAULT_CONFIG,
    ...fromBuild,
    ...fromEnvFile,
    ...env,
    ...overrides,
  };
  merged.equivalentRates = { ...DEFAULT_CONFIG.equivalentRates, ...(merged.equivalentRates ?? {}) };
  merged.contextWindows = merged.contextWindows ?? {};
  merged.localProviders = (merged.localProviders ?? []).map((p) => p.toLowerCase());
  merged.dir = expandHome(merged.dir);
  merged.claudeProjectsDir = expandHome(merged.claudeProjectsDir);
  merged.opencodeDb = expandHome(merged.opencodeDb);
  return merged;
}

export function stateDir(cfg: AiJournalConfig): string {
  return path.join(cfg.dir, '.state');
}
