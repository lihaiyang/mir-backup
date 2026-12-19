import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BackupService } from '../shared/backup-service.js';
import { ENVIRONMENT_FILE, resolveBackupDataDir } from '../shared/paths.js';

let active = null;

function wrap(fn) {
  return async (...args) => {
    try {
      const data = await fn(...args);
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  };
}

export async function activate(ctx) {
  const home = ctx?.paths?.home || homedir();
  const userData = ctx?.paths?.userData || '';
  const dataDir = resolveBackupDataDir({ env: process.env, home, userData });
  const service = new BackupService({ home, userData, dataDir });
  await service.ensureDirs();

  // Bridge the roots to the stdio MCP server (which only receives MIR_BACKUP_DATA_DIR).
  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(dataDir, ENVIRONMENT_FILE),
      `${JSON.stringify({ home, userData, updatedAt: new Date().toISOString() }, null, 2)}\n`,
      { mode: 0o600 }
    );
  } catch (err) {
    ctx.logger?.warn?.('mir-backup: failed to write environment.json', err?.message || err);
  }

  active = { service, ctx, dataDir, home, userData };

  ctx.ipc.registerHandler('backup:status', wrap(async () => service.status()));

  ctx.ipc.registerHandler(
    'backup:create',
    wrap(async (params = {}) => {
      const res = await service.createBackup({
        passphrase: params.passphrase,
        encrypt: params.encrypt
      });
      return {
        name: res.name,
        file: res.file,
        size: res.size,
        encrypted: res.encrypted,
        createdAt: res.createdAt,
        files: res.files,
        entries: res.entries,
        pruned: res.pruned,
        push: res.push || null
      };
    })
  );

  ctx.ipc.registerHandler('backup:list', wrap(async () => ({ backups: await service.listBackups() })));

  ctx.ipc.registerHandler(
    'backup:plan',
    wrap(async (params = {}) => service.planRestore({ file: params.file, passphrase: params.passphrase }))
  );

  ctx.ipc.registerHandler(
    'backup:restore',
    wrap(async (params = {}) => service.restore({ file: params.file, passphrase: params.passphrase, confirm: params.confirm }))
  );

  ctx.ipc.registerHandler('backup:settings:get', wrap(async () => service.loadSettings()));

  ctx.ipc.registerHandler(
    'backup:settings:set',
    wrap(async (patch = {}) => service.saveSettings(patch))
  );

  ctx.ipc.registerHandler(
    'backup:push',
    wrap(async (params = {}) => service.pushBackup(params.file, { remoteUrl: params.remoteUrl, branch: params.branch }))
  );

  ctx.ipc.registerHandler(
    'backup:reveal',
    wrap(async () => {
      ctx.shell?.showItemInFolder?.(service.backupsDir);
      return { backupsDir: service.backupsDir };
    })
  );

  ctx.logger?.info?.(`mir-backup main plugin activated (data at ${dataDir})`);
}

export async function deactivate() {
  active = null;
}
