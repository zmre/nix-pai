/**
 * AI usage journal plugin for opencode.
 *
 * On `session.idle` (end of each turn) and `session.deleted`, spawns
 * `ai-journal sync-opencode` fully detached so opencode never waits on it.
 * The sync itself only writes CLOSED (session, day) groups, so running it
 * often is safe and idempotent. Calls are debounced per process.
 *
 * Installed into $out/opencode/plugins/ when `pai.aiJournal.enable = true`.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const AI_JOURNAL = '@paiBasePath@/bin/ai-journal';
const DEBOUNCE_MS = 60_000;

let lastRun = 0;

function syncDetached() {
  const now = Date.now();
  if (now - lastRun < DEBOUNCE_MS) return;
  lastRun = now;
  try {
    if (!fs.existsSync(AI_JOURNAL)) return;
    const child = spawn(AI_JOURNAL, ['sync-opencode'], {
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Never interfere with opencode.
  }
}

export const AiJournalPlugin = async () => ({
  event: async ({ event }) => {
    if (event?.type === 'session.idle' || event?.type === 'session.deleted') syncDetached();
  },
});
