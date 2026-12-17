/**
 * Account-name, tag and project-name helpers.
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * Sanitize one hledger account segment: lowercase, and replace whitespace,
 * `:` and `;` (plus brackets/parens, which would break virtual-posting
 * syntax) with `-`.
 */
export function sanitizeSegment(s: string): string {
  const out = String(s ?? '')
    .toLowerCase()
    .replace(/[\s:;()[\]]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return out || 'unknown';
}

/** Tag values must not contain `,` (tag separator) or newlines. */
export function sanitizeTagValue(s: string): string {
  return String(s ?? '')
    .replace(/[\r\n,;]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Transaction description: no newlines, no `;` (comment start). */
export function sanitizeDescription(s: string, max = 0): string {
  let out = String(s ?? '')
    .replace(/[\r\n\t;|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (max > 0 && out.length > max) out = out.slice(0, max - 1).trimEnd() + '…';
  return out;
}

/**
 * Tool name -> account. MCP tools (`mcp__<server>__<tool>`) become
 * `ai:tools:mcp:<server>:<tool>` with underscores turned into dashes.
 */
export function toolAccount(name: string): string {
  const n = String(name ?? '');
  if (n.startsWith('mcp__')) {
    const rest = n.slice(5);
    const idx = rest.indexOf('__');
    const server = idx >= 0 ? rest.slice(0, idx) : rest;
    const tool = idx >= 0 ? rest.slice(idx + 2) : 'unknown';
    const clean = (s: string) => sanitizeSegment(s.replace(/_+/g, '-'));
    return `ai:tools:mcp:${clean(server)}:${clean(tool)}`;
  }
  return `ai:tools:${sanitizeSegment(n)}`;
}

/** `claude:unslop` -> `ai:skills:unslop` */
export function skillAccount(skill: string): string {
  const s = String(skill ?? '');
  const last = s.includes(':') ? s.slice(s.lastIndexOf(':') + 1) : s;
  return `ai:skills:${sanitizeSegment(last)}`;
}

/**
 * Normalized subagent type: lowercase, namespace dropped like skills
 * (`claude:engineer` -> `engineer`); missing -> `general-purpose`.
 */
export function agentName(subagentType: string | undefined | null): string {
  const t = subagentType && String(subagentType).trim() ? String(subagentType).trim() : 'general-purpose';
  const last = t.includes(':') ? t.slice(t.lastIndexOf(':') + 1) : t;
  return sanitizeSegment(last || 'general-purpose');
}

export function agentAccount(subagentType: string | undefined | null): string {
  return `ai:agents:${agentName(subagentType)}`;
}

/** Local calendar date (YYYY-MM-DD) for an epoch-ms timestamp. */
export function localDate(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

const DATED_WORKTREE = /^\d{4}-\d{2}-\d{2}-/;

/** Is `top` a linked git worktree (its `.git` is a file pointing at …/worktrees/…)? */
function isWorktree(top: string): boolean {
  try {
    const gitPath = path.join(top, '.git');
    const st = fs.statSync(gitPath);
    if (!st.isFile()) return false;
    const content = fs.readFileSync(gitPath, 'utf8');
    // Submodules also use a .git file, but point into .git/modules/.
    return /[\\/]worktrees[\\/]/.test(content);
  } catch {
    return false;
  }
}

/** Walk up from `dir` to the nearest directory containing `.git`. */
function gitToplevel(dir: string): string | null {
  let cur = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/**
 * Project name for a working directory:
 *   - existing path: git toplevel basename, or the parent's basename when the
 *     toplevel is a linked worktree
 *   - missing path (removed worktree): a basename like `2026-12-15-foo` is
 *     treated as a worktree -> parent basename; otherwise basename
 */
export function projectFromCwd(cwd: string | undefined | null): string {
  if (!cwd) return 'unknown';
  const abs = path.resolve(cwd);
  if (fs.existsSync(abs)) {
    const top = gitToplevel(abs);
    if (top) {
      if (isWorktree(top)) return sanitizeTagValue(path.basename(path.dirname(top)));
      return sanitizeTagValue(path.basename(top));
    }
    return sanitizeTagValue(path.basename(abs)) || 'unknown';
  }
  // Path is gone. A dated component (possibly with subdirs below it) marks a
  // removed worktree; the project is the directory that contained it.
  const parts = abs.split(path.sep).filter(Boolean);
  for (let i = parts.length - 1; i > 0; i--) {
    if (DATED_WORKTREE.test(parts[i])) return sanitizeTagValue(parts[i - 1]);
  }
  return sanitizeTagValue(path.basename(abs)) || 'unknown';
}
