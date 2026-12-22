#!/usr/bin/env node
/**
 * AI usage journal: hook entry point and `ai-journal` CLI.
 *
 * Records Claude Code, Codex and opencode usage as hledger plain-text accounting
 * (tokens, list-price cost, tools, skills, agents, time, lines, context).
 * Enabled via `pai.aiJournal.enable`; see lib/ai-journal/ for the logic.
 *
 * Hook usage (settings.json):  ai-journal.js hook Stop|SessionEnd|SessionStart|Codex
 * CLI usage:                   ai-journal backfill | backfill-codex | sync-opencode | verify
 */
import { main } from './lib/ai-journal/cli';

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    // Hooks always exit 0; CLI errors are reported.
    process.exit(process.argv[2] === 'hook' ? 0 : 1);
  },
);
