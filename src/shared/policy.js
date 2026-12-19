/**
 * Backup policy: what is INCLUDED (whitelist) and what is NEVER included (blacklist).
 *
 * The whitelist is declarative and derived from `{ home, userData }` so a dev build
 * (`mir-dev`) and a release build back up their own userData. The blacklist is hardcoded
 * here on purpose — it is a safety net that must not be configurable.
 */

import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

export const TARGET_HOME = 'home';
export const TARGET_USER_DATA = 'userData';

/** Logical roots used inside the archive (no absolute paths leak into the manifest). */
export const LOGICAL_ROOT_HOME = 'home';
export const LOGICAL_ROOT_USER_DATA = 'userData';

/**
 * Whitelist entries. `rel` is posix-ish and relative to its root.
 * - kind: 'file' | 'dir'
 * - match: optional RegExp applied to the file's relative path inside `rel`
 */
export function buildWhitelist({ home, userData }) {
  return [
    {
      target: TARGET_HOME,
      rel: '.mir/assistant-memory.md',
      kind: 'file',
      label: '~/.mir/assistant-memory.md'
    },
    {
      target: TARGET_HOME,
      rel: '.mir/assistant-memory-archive',
      kind: 'dir',
      match: /\.md$/i,
      label: '~/.mir/assistant-memory-archive/**/*.md'
    },
    {
      target: TARGET_HOME,
      rel: '.mir/project-memory',
      kind: 'dir',
      match: /\.md$/i,
      label: '~/.mir/project-memory/**/*.md'
    },
    {
      target: TARGET_HOME,
      rel: '.mir/mir-note/notes',
      kind: 'dir',
      match: /\.md$/i,
      label: '~/.mir/mir-note/notes/**/*.md'
    },
    {
      target: TARGET_HOME,
      rel: '.mir/skills',
      kind: 'dir',
      match: null,
      label: '~/.mir/skills/**'
    },
    {
      target: TARGET_USER_DATA,
      rel: 'assistant-tasks/tasks.json',
      kind: 'file',
      label: '<userData>/assistant-tasks/tasks.json'
    },
    {
      target: TARGET_USER_DATA,
      rel: 'assistant-schedules/schedules.json',
      kind: 'file',
      label: '<userData>/assistant-schedules/schedules.json'
    }
  ].map((entry) => ({ ...entry, root: entry.target === TARGET_HOME ? home : userData }));
}

/**
 * HARDCODED blacklist — never backup, never restore. Do not make this configurable.
 * Patterns are matched against the path relative to its root, using posix separators.
 */
export const BLACKLIST_PATTERNS = Object.freeze([
  'ingress.json',
  'ingress.token',
  'accounts.json',
  '*.token',
  'plugin-data',
  'mir-state.json',
  '*.key',
  'node_modules',
  // extra conservative guards (secrets that may sit next to allowed files)
  '.env',
  '.env.*',
  '*.pem',
  'id_rsa*',
  'id_ed25519*',
  '*secret*',
  '*credential*'
].map((p) => p));

/** Display form of the hardcoded blacklist, shown read-only in the UI and README. */
export const BLACKLIST_DISPLAY = Object.freeze([
  '**/ingress.json',
  '**/ingress.token',
  '**/accounts.json',
  '**/*.token',
  '**/plugin-data/**',
  '**/mir-state.json',
  '**/*.key',
  '**/node_modules/**',
  '**/.env',
  '**/.env.*',
  '**/*.pem',
  '**/id_rsa*',
  '**/id_ed25519*',
  '**/*secret*',
  '**/*credential*'
]);

/** Convert a blacklist pattern to an anchored RegExp over posix paths. */
export function globToRegExp(pattern) {
  const norm = String(pattern).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const dirOnly = norm.endsWith('/');
  const body = norm.replace(/\/+$/, '');
  const parts = body.split('/');
  let re = '';
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const last = i === parts.length - 1;
    if (part === '**') {
      re += last ? '.*' : '(?:.*/)?';
      continue;
    }
    let seg = '';
    for (const ch of part) {
      if (ch === '*') seg += '[^/]*';
      else if (ch === '?') seg += '[^/]';
      else seg += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    re += seg + (last ? '' : '/');
  }
  return new RegExp(`^${re}${dirOnly ? '/.*' : ''}$`, 'i');
}

const BLACKLIST_REGEXPS = BLACKLIST_PATTERNS.map((p) => globToRegExp(p));

export function toPosix(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

/** True when the (relative, posix) path — or any of its parent segments — is blacklisted. */
export function isBlacklisted(relPath) {
  const norm = toPosix(relPath).replace(/\/+$/, '');
  if (!norm) return false;
  const segments = norm.split('/');
  // 1) every single segment, so `a/plugin-data/b/c.md` is caught by the `plugin-data` rule
  // 2) every trailing sub-path, so multi-segment patterns would also match
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const trailing = segments.slice(i).join('/');
    for (const re of BLACKLIST_REGEXPS) {
      if (re.test(segment) || re.test(trailing)) return true;
    }
  }
  return false;
}

/** Alias kept for readability in callers/tests: does this relative path match the hardcoded blacklist? */
export function blacklistMatches(relPath) {
  return isBlacklisted(relPath);
}

/** True when `rel` (relative to its root) falls under a whitelist entry for that root. */
export function isWhitelistedRel(target, rel, whitelist) {
  const norm = toPosix(rel);
  for (const entry of whitelist) {
    if (entry.target !== target) continue;
    if (entry.kind === 'file') {
      if (norm === entry.rel) return true;
    } else if (norm === entry.rel || norm.startsWith(`${entry.rel}/`)) {
      const inside = norm === entry.rel ? '' : norm.slice(entry.rel.length + 1);
      if (!inside) return false;
      if (!entry.match || entry.match.test(inside)) return true;
    }
  }
  return false;
}

function walkFiles(rootDir, baseDir, match, out) {
  let stat;
  try {
    stat = lstatSync(rootDir);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    let names;
    try {
      names = readdirSync(rootDir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      walkFiles(join(rootDir, name), baseDir, match, out);
    }
    return;
  }
  if (!stat.isFile()) return;
  const relInDir = toPosix(relative(baseDir, rootDir));
  if (match && !match.test(relInDir)) return;
  out.push({ abs: rootDir, relInDir, size: stat.size, mtimeMs: stat.mtimeMs });
}

/**
 * Collect the files that will go into a backup.
 * Returns deterministic, sorted entries with a logical archive path (no absolute paths).
 */
export function collectBackupEntries({ home, userData, whitelist } = {}) {
  const list = whitelist || buildWhitelist({ home, userData });
  const entries = [];
  const seen = new Set();

  for (const entry of list) {
    if (!entry.root) continue;
    const abs = join(entry.root, ...entry.rel.split('/'));
    if (!existsSync(abs)) continue;

    if (entry.kind === 'file') {
      let stat;
      try {
        stat = lstatSync(abs);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      if (isBlacklisted(entry.rel)) continue;
      const logical = `${entry.target === TARGET_HOME ? LOGICAL_ROOT_HOME : LOGICAL_ROOT_USER_DATA}/${entry.rel}`;
      if (seen.has(logical)) continue;
      seen.add(logical);
      entries.push({ logical, target: entry.target, rel: entry.rel, abs, size: stat.size, mtimeMs: stat.mtimeMs });
      continue;
    }

    const found = [];
    walkFiles(abs, abs, entry.match, found);
    for (const file of found) {
      const rel = `${entry.rel}/${file.relInDir}`;
      if (isBlacklisted(rel)) continue;
      if (!isWhitelistedRel(entry.target, rel, list)) continue;
      const logical = `${entry.target === TARGET_HOME ? LOGICAL_ROOT_HOME : LOGICAL_ROOT_USER_DATA}/${rel}`;
      if (seen.has(logical)) continue;
      seen.add(logical);
      entries.push({
        logical,
        target: entry.target,
        rel,
        abs: file.abs,
        size: file.size,
        mtimeMs: file.mtimeMs
      });
    }
  }

  entries.sort((a, b) => (a.logical < b.logical ? -1 : a.logical > b.logical ? 1 : 0));
  return entries;
}

/**
 * Validate a logical archive path for restore and map it back onto a root.
 * Rejects traversal, non-whitelisted paths and blacklisted paths.
 */
export function resolveRestoreTarget(logical, { home, userData, whitelist } = {}) {
  const norm = toPosix(String(logical ?? '')).replace(/^\/+/, '');
  if (!norm || norm.includes('\0')) throw new Error(`非法的归档路径：${logical}`);
  const parts = norm.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) {
    throw new Error(`非法的归档路径（含越权片段）：${logical}`);
  }
  const rootName = parts.shift();
  let target;
  let root;
  if (rootName === LOGICAL_ROOT_HOME) {
    target = TARGET_HOME;
    root = home;
  } else if (rootName === LOGICAL_ROOT_USER_DATA) {
    target = TARGET_USER_DATA;
    root = userData;
  } else {
    throw new Error(`未知的归档根：${logical}`);
  }
  const rel = parts.join('/');
  if (!root) throw new Error(`无法确定恢复根目录（${rootName} 未配置）`);
  const list = whitelist || buildWhitelist({ home, userData });
  if (isBlacklisted(rel)) throw new Error(`拒绝恢复黑名单文件：${logical}`);
  if (!isWhitelistedRel(target, rel, list)) throw new Error(`拒绝恢复白名单之外的文件：${logical}`);
  const abs = join(root, ...rel.split('/'));
  return { logical: `${rootName}/${rel}`, target, rel, abs };
}
