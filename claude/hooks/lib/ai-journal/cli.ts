/**
 * ai-journal command dispatcher (shared by the hook entry point and the
 * `ai-journal` CLI binary; both are the same compiled file).
 *
 *   ai-journal hook <Stop|SessionEnd|SessionStart|Codex>   (reads hook JSON on stdin)
 *   ai-journal maintenance [--except <sessionId>]    sweep idle sessions + opencode sync
 *   ai-journal backfill                              ingest all Claude transcripts
 *   ai-journal backfill-codex                        ingest saved Codex rollouts
 *   ai-journal sync-opencode                         write closed opencode groups
 *   ai-journal verify [--days N] [--threshold PCT]   compare cost vs Claude Code costUSD
 *
 * Global: --dir <path> (or AI_JOURNAL_DIR) to write somewhere else.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readStdin } from '../stdin';
import { backfill, processSession, sweep } from './claude';
import { backfillCodex } from './codex-backfill';
import { codexHook } from './codex';
import { type AiJournalConfig, loadConfig } from './config';
import { ensureJournalDir, logError, monthFiles } from './journal';
import { syncOpencode } from './opencode';
import { formatVerify, verify } from './verify';

interface Args {
  cmd: string;
  rest: string[];
  flags: Record<string, string>;
}

function parseArgs(argv: string[]): Args {
  const flags: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[a.slice(2)] = argv[++i];
      else flags[a.slice(2)] = 'true';
    } else rest.push(a);
  }
  return { cmd: rest.shift() ?? 'help', rest, flags };
}

const USAGE = `usage: ai-journal <command> [options]

commands:
  backfill                     ingest every Claude Code transcript (safe to re-run)
  backfill-codex               import Codex sessions and archives from CODEX_HOME
  sync-opencode                write closed opencode (session, day) groups
  verify [--days 30] [--threshold 1]
                               compare computed cost with Claude Code's costUSD
  maintenance [--except ID]    flush idle sessions, prune state, sync opencode
  hook <Stop|SessionEnd|SessionStart|Codex>
                               Claude Code or Codex hook entry (JSON on stdin)
  status                       show journal location and sizes

options:
  --dir PATH                   journal directory (default ~/.claude/journals,
                               or $AI_JOURNAL_DIR)
`;

/** Spawn `maintenance` fully detached so SessionStart never waits on it. */
function spawnDetached(args: string[]): void {
  const script = process.argv[1];
  if (!script) return;
  const child = spawn(process.execPath, [script, ...args], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();
}

async function runHook(cfg: AiJournalConfig, event: string): Promise<void> {
  const raw = await readStdin(2000);
  let input: any = {};
  try {
    input = raw ? JSON.parse(raw) : {};
  } catch {}
  const sessionId: string | undefined = input.session_id;
  const transcript: string | undefined = input.transcript_path;
  switch (event) {
    case 'Codex':
      return codexHook(cfg, input);
    case 'Stop':
      if (sessionId && transcript) processSession(cfg, sessionId, transcript, { flush: false, lockTimeoutMs: 1500 });
      return;
    case 'SessionEnd':
      if (sessionId && transcript) processSession(cfg, sessionId, transcript, { flush: true, lockTimeoutMs: 3000 });
      return;
    case 'SessionStart': {
      const extra = sessionId ? ['--except', sessionId] : [];
      const dirArgs = ['--dir', cfg.dir];
      spawnDetached(['maintenance', ...dirArgs, ...extra]);
      return;
    }
  }
}

export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const cfg = loadConfig(args.flags.dir ? { dir: args.flags.dir } : {});

  if (args.cmd === 'hook') {
    // Hooks must never fail or block Claude.
    try {
      ensureJournalDir(cfg);
      await runHook(cfg, args.rest[0] ?? '');
    } catch (e) {
      logError(cfg, `hook ${args.rest[0]}`, e);
    }
    return 0;
  }

  switch (args.cmd) {
    case 'maintenance': {
      try {
        ensureJournalDir(cfg);
        sweep(cfg, args.flags.except);
      } catch (e) {
        logError(cfg, 'maintenance sweep', e);
      }
      try {
        await syncOpencode(cfg);
      } catch (e) {
        logError(cfg, 'maintenance sync-opencode', e);
      }
      return 0;
    }
    case 'backfill': {
      ensureJournalDir(cfg);
      const t0 = Date.now();
      const rep = backfill(cfg, Date.now(), (s) => console.error(s));
      console.log(
        `backfill: ${rep.sessions} sessions, ${rep.processed} processed (${rep.leftOpen} left open: active <1h), ` +
          `${rep.skippedKnown} already in journals, ${rep.locked} locked, ${rep.errors} errors in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
      );
      console.log(`journal: ${path.join(cfg.dir, 'ai.journal')}`);
      return rep.errors ? 1 : 0;
    }
    case 'backfill-codex': {
      const r = await backfillCodex(cfg);
      console.log(`backfill-codex: ${r.files} files, ${r.imported} imported, ${r.transactions} transactions, ` +
        `${r.known} already recorded, ${r.deferred} deferred, ${r.empty} empty, ${r.malformed} malformed lines, ${r.errors} errors`);
      return r.errors || r.malformed ? 1 : 0;
    }
    case 'sync-opencode': {
      ensureJournalDir(cfg);
      const rep = await syncOpencode(cfg);
      console.log(
        rep.skipped
          ? `sync-opencode: skipped (${rep.skipped})`
          : `sync-opencode: ${rep.written} transactions written from ${rep.roots} sessions, ${rep.openGroups} open groups deferred`,
      );
      return 0;
    }
    case 'verify': {
      const days = Number(args.flags.days ?? 30);
      const threshold = Number(args.flags.threshold ?? 1);
      console.log(formatVerify(verify(cfg, days), threshold));
      return 0;
    }
    case 'status': {
      console.log(`dir: ${cfg.dir}`);
      for (const f of monthFiles(cfg)) console.log(`  ${path.basename(f)}  ${fs.statSync(f).size} bytes`);
      return 0;
    }
    default:
      console.log(USAGE);
      return args.cmd === 'help' || args.cmd === '--help' ? 0 : 2;
  }
}
