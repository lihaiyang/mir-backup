/**
 * Path resolution shared by the main process, the MCP server and the tests.
 *
 * All backup roots are derived from `ctx.paths.home` / `ctx.paths.userData` — nothing is
 * hardcoded to a `mir` profile directory, because a dev build lives in `mir-dev`.
 * The only fixed directory name is `~/.mir` (MIR's home-side state dir, per spec).
 */

import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

export const ENVIRONMENT_FILE = 'environment.json';

export function expandHome(targetPath, home = homedir()) {
  const raw = String(targetPath ?? '').trim();
  if (!raw) return '';
  if (raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(home, raw.slice(2));
  return raw;
}

/**
 * Where backups / settings / restore-baks live.
 *
 * MIR expands `${pluginDataDir}` to `<userData>/plugin-data/<pluginId>` for the MCP server,
 * so the main process uses exactly the same directory (derived from `ctx.paths.userData`).
 */
export function resolveBackupDataDir({ env = process.env, home = homedir(), userData = '' } = {}) {
  const explicit = expandHome(env?.MIR_BACKUP_DATA_DIR, home);
  if (explicit) return resolve(explicit);
  if (userData) return join(userData, 'plugin-data', 'mir-backup');
  return join(home, '.mir', 'mir-backup');
}

/**
 * MIR passes `${pluginDataDir}` = `<userData>/plugin-data/<pluginId>` to the MCP server.
 * Derive `<userData>` back from it when no explicit root is available.
 */
export function deriveUserDataFromDataDir(dataDir) {
  const dir = resolve(String(dataDir || '.'));
  if (basename(dirname(dir)) === 'plugin-data') return dirname(dirname(dir));
  return '';
}

function readEnvironmentFile(dataDir) {
  if (!dataDir) return null;
  const file = join(dataDir, ENVIRONMENT_FILE);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the two backup roots.
 *
 * Explicit args win, then env overrides, then the environment.json the main process writes
 * into the data dir (the bridge for the stdio MCP server), then derivation from the
 * plugin data dir, and finally `homedir()`.
 */
export function resolveRoots({ home, userData, env = process.env, dataDir } = {}) {
  const resolvedDataDir = dataDir ? resolve(dataDir) : resolveBackupDataDir({ env, home, userData });
  const resolvedHome = home ? resolve(home) : expandHome(env?.MIR_BACKUP_HOME, homedir()) || homedir();

  let resolvedUserData = '';
  if (userData) resolvedUserData = resolve(userData);
  if (!resolvedUserData) {
    const fromEnv = expandHome(env?.MIR_BACKUP_USER_DATA, resolvedHome);
    if (fromEnv) resolvedUserData = resolve(fromEnv);
  }
  if (!resolvedUserData) {
    const fromFile = readEnvironmentFile(resolvedDataDir);
    if (fromFile?.userData) resolvedUserData = resolve(String(fromFile.userData));
  }
  if (!resolvedUserData) {
    const derived = deriveUserDataFromDataDir(resolvedDataDir);
    if (derived) resolvedUserData = derived;
  }

  return { home: resolvedHome, userData: resolvedUserData, dataDir: resolvedDataDir };
}

export function backupsDirOf(dataDir) {
  return join(dataDir, 'backups');
}

export function restoreBakDirOf(dataDir) {
  return join(dataDir, '.restore-bak');
}

export function settingsFileOf(dataDir) {
  return join(dataDir, 'settings.json');
}
