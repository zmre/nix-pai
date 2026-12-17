/**
 * Journal files, locking and crash-safe appends.
 *
 * Layout:
 *   <dir>/ai.journal          declarations + `include 20*.journal`
 *   <dir>/YYYY-MM.journal     transactions for that month
 *   <dir>/.state/             per-session state, locks, errors.log
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AiJournalConfig } from './config';
import { stateDir } from './config';
import { journalHeader } from './segment';

// ---------------------------------------------------------------------------
// Logging (never throws)
// ---------------------------------------------------------------------------

export function logError(cfg: AiJournalConfig, where: string, err: unknown): void {
  try {
    fs.mkdirSync(stateDir(cfg), { recursive: true });
    const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    fs.appendFileSync(
      path.join(stateDir(cfg), 'errors.log'),
      `${new Date().toISOString()} [${where}] ${msg.trim()}\n`,
    );
  } catch {
    /* nothing left to do */
  }
}

export function logWarn(cfg: AiJournalConfig, msg: string): void {
  logError(cfg, 'warn', msg);
}

// ---------------------------------------------------------------------------
// Locks: O_EXCL lockfiles with stale detection
// ---------------------------------------------------------------------------

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Acquire `lockPath`, run `fn`, release. Returns undefined if the lock could
 * not be acquired within `timeoutMs` (the caller should treat that as "someone
 * else is doing the work").
 */
export function withLock<T>(lockPath: string, timeoutMs: number, fn: () => T, staleMs = 60_000): T | undefined {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let fd: number | null = null;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, String(process.pid));
      break;
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue; // vanished between open and stat: retry immediately
      }
      if (Date.now() >= deadline) return undefined;
      sleepMs(25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd!);
    } catch {}
    try {
      fs.unlinkSync(lockPath);
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// Journal files
// ---------------------------------------------------------------------------

export function monthFileName(date: string): string {
  return `${date.slice(0, 7)}.journal`;
}

export function ensureJournalDir(cfg: AiJournalConfig): void {
  fs.mkdirSync(stateDir(cfg), { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(cfg.dir, 0o700);
  } catch {}
  const main = path.join(cfg.dir, 'ai.journal');
  if (!fs.existsSync(main)) {
    // 'wx' so a concurrent creator can't be clobbered.
    try {
      fs.writeFileSync(main, journalHeader(), { flag: 'wx', mode: 0o600 });
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
    }
  }
}

export interface PendingWrite {
  /** Month file name, e.g. 2026-12.journal */
  file: string;
  /** Marker that uniquely identifies the transaction, e.g. `session:<id>, seg:3,` */
  marker: string;
  text: string;
}

export function segMarker(session: string, seg: number): string {
  return `session:${session}, seg:${seg},`;
}

function fileContains(file: string, needle: string): boolean {
  try {
    return fs.readFileSync(file, 'utf8').includes(needle);
  } catch {
    return false;
  }
}

/**
 * Append pending transactions under the global journal lock, one write each.
 * When `verify` is set (recovery after a possible crash), skip any whose
 * marker is already in the file. Returns the writes that are now durable.
 */
export function appendPending(cfg: AiJournalConfig, pending: PendingWrite[], verify: boolean): PendingWrite[] {
  if (pending.length === 0) return [];
  ensureJournalDir(cfg);
  const done = withLock(path.join(stateDir(cfg), 'journal.lock'), 10_000, () => {
    const out: PendingWrite[] = [];
    for (const p of pending) {
      const file = path.join(cfg.dir, p.file);
      if (verify && fileContains(file, p.marker)) {
        out.push(p);
        continue;
      }
      let prefix = '';
      try {
        const st = fs.statSync(file);
        if (st.size > 0) prefix = '\n';
      } catch {}
      fs.appendFileSync(file, `${prefix}${p.text}\n`, { mode: 0o600 });
      out.push(p);
    }
    return out;
  });
  return done ?? [];
}

/** All month files, sorted. */
export function monthFiles(cfg: AiJournalConfig): string[] {
  try {
    return fs
      .readdirSync(cfg.dir)
      .filter((f) => /^\d{4}-\d{2}\.journal$/.test(f))
      .sort()
      .map((f) => path.join(cfg.dir, f));
  } catch {
    return [];
  }
}

/**
 * Highest `seg:` number written for each session id found in the journals.
 * Used to avoid re-writing sessions whose state was lost or pruned.
 */
export function sessionsInJournals(cfg: AiJournalConfig): Map<string, number> {
  const re = /session:([^,\s]+), seg:(\d+)/g;
  const out = new Map<string, number>();
  for (const f of monthFiles(cfg)) {
    let text = '';
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    for (const m of text.matchAll(re)) {
      const n = Number(m[2]);
      if (n > (out.get(m[1]) ?? 0)) out.set(m[1], n);
    }
  }
  return out;
}

/** Atomic JSON write (temp file + rename). */
export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}
