/**
 * BackupService — the single implementation behind the panel UI, the main process and
 * the MCP server.
 *
 * Layout under `<dataDir>`:
 *   backups/mir-backup-<YYYY-MM-DD-HHmm>.tar.gz   the archives (newest kept: `keep`)
 *   backups/.git/                                 optional git repo used for pushing
 *   settings.json                                 non-secret settings (never a passphrase)
 *   .restore-bak/<timestamp>/...                  files overwritten by a restore
 *   environment.json                              { home, userData } bridge for the MCP server
 */

import { existsSync } from 'node:fs';
import { chmod, mkdir, open, readFile, readdir, rename, rm, stat, copyFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { open as openContainer, inspectContainer, seal } from './crypto.js';
import { pushBackupFile, validateRemoteUrl, validateBranch, assertNoTokenField } from './git-push.js';
import {
  BLACKLIST_DISPLAY,
  buildWhitelist,
  collectBackupEntries,
  resolveRestoreTarget
} from './policy.js';
import { backupsDirOf, restoreBakDirOf, settingsFileOf } from './paths.js';
import { packTarGz, unpackTarGz } from './tar.js';

export const BACKUP_FILE_RE = /^mir-backup-[A-Za-z0-9._-]+\.tar\.gz$/;
export const MANIFEST_NAME = 'manifest.json';

export const DEFAULT_SETTINGS = Object.freeze({
  encrypt: true,
  keep: 10,
  remoteUrl: '',
  branch: 'main',
  autoPush: false
});

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function stampOf(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

function stampSecondsOf(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `${stampOf(d)}-${pad2(d.getSeconds())}`;
}

async function writeFileAtomic(target, data, mode = 0o600) {
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  await writeFile(tmp, data, { mode });
  await chmod(tmp, mode);
  await rename(tmp, target);
}

async function moveFile(src, dest) {
  await mkdir(dirname(dest), { recursive: true });
  try {
    await rename(src, dest);
  } catch {
    await copyFile(src, dest);
    await unlink(src);
  }
}

function normalizeSettings(raw, current = DEFAULT_SETTINGS) {
  const base = { ...DEFAULT_SETTINGS, ...(current || {}) };
  if (!raw || typeof raw !== 'object') return { ...base };
  assertNoTokenField(raw);
  const next = { ...base };
  if ('encrypt' in raw) next.encrypt = Boolean(raw.encrypt);
  if ('autoPush' in raw) next.autoPush = Boolean(raw.autoPush);
  if ('keep' in raw) {
    const keep = Number(raw.keep);
    next.keep = Number.isFinite(keep) ? Math.min(200, Math.max(1, Math.floor(keep))) : base.keep;
  }
  if ('remoteUrl' in raw) next.remoteUrl = validateRemoteUrl(raw.remoteUrl);
  if ('branch' in raw) next.branch = validateBranch(raw.branch);
  // never persist secrets
  delete next.passphrase;
  delete next.token;
  return next;
}

export class BackupService {
  constructor({ home, userData, dataDir, now = () => new Date(), runner } = {}) {
    this.home = home;
    this.userData = userData || '';
    this.dataDir = dataDir;
    this.backupsDir = backupsDirOf(dataDir);
    this.settingsFile = settingsFileOf(dataDir);
    this.now = now;
    this.runner = runner;
  }

  whitelist() {
    return buildWhitelist({ home: this.home, userData: this.userData });
  }

  blacklistDisplay() {
    return [...BLACKLIST_DISPLAY];
  }

  async ensureDirs() {
    await mkdir(this.backupsDir, { recursive: true });
  }

  // ---------------------------------------------------------------- settings

  async loadSettings() {
    try {
      const text = await readFile(this.settingsFile, 'utf-8');
      return normalizeSettings(JSON.parse(text), DEFAULT_SETTINGS);
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  async saveSettings(patch = {}) {
    const current = await this.loadSettings();
    const next = normalizeSettings(patch, current);
    await writeFileAtomic(this.settingsFile, `${JSON.stringify(next, null, 2)}\n`, 0o600);
    return next;
  }

  // ---------------------------------------------------------------- collection

  collectEntries() {
    return collectBackupEntries({ home: this.home, userData: this.userData, whitelist: this.whitelist() });
  }

  // ---------------------------------------------------------------- backup

  async createBackup({ passphrase, encrypt, keep, push, remoteUrl, branch } = {}) {
    await this.ensureDirs();
    const settings = await this.loadSettings();
    const useEncrypt = encrypt === undefined ? settings.encrypt : Boolean(encrypt);
    const secret = typeof passphrase === 'string' ? passphrase : '';
    if (useEncrypt && !secret) {
      throw new Error('已开启加密但未提供口令：请输入备份口令，或关闭加密后再备份');
    }

    const now = this.now();
    const entries = this.collectEntries();
    const files = [];
    const manifestEntries = [];
    for (const entry of entries) {
      const data = await readFile(entry.abs);
      files.push({ name: entry.logical, data, mtimeMs: entry.mtimeMs });
      manifestEntries.push({ logical: entry.logical, size: data.length });
    }
    const manifest = {
      version: 1,
      generator: 'mir-backup',
      createdAt: now.toISOString(),
      encrypted: useEncrypt,
      entries: manifestEntries
    };
    files.push({ name: MANIFEST_NAME, data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'), mtimeMs: now.getTime() });

    const tarGz = packTarGz(files, { mtimeMs: now.getTime() });
    const container = await seal(tarGz, { passphrase: useEncrypt ? secret : '' });

    const name = await this.uniqueBackupName(stampOf(now));
    const file = join(this.backupsDir, name);
    await writeFileAtomic(file, container, 0o600);

    const keepCount = Number.isFinite(Number(keep)) ? Number(keep) : settings.keep;
    const pruned = await this.pruneRetention(keepCount);

    const result = {
      name,
      file,
      size: container.length,
      encrypted: useEncrypt,
      createdAt: now.toISOString(),
      files: manifestEntries.length,
      entries: manifestEntries,
      pruned
    };

    const wantPush = push === undefined ? Boolean(settings.autoPush && settings.remoteUrl) : Boolean(push);
    if (wantPush) {
      result.push = await this.pushBackup(name, { remoteUrl: remoteUrl || settings.remoteUrl, branch: branch || settings.branch });
    }

    return result;
  }

  async uniqueBackupName(stamp) {
    let candidate = `mir-backup-${stamp}.tar.gz`;
    let index = 2;
    while (existsSync(join(this.backupsDir, candidate))) {
      candidate = `mir-backup-${stamp}-${index}.tar.gz`;
      index += 1;
      if (index > 99) throw new Error('同一分钟内备份过多');
    }
    return candidate;
  }

  // ---------------------------------------------------------------- listing

  async listBackups() {
    await this.ensureDirs();
    const names = (await readdir(this.backupsDir)).filter((n) => BACKUP_FILE_RE.test(n));
    const items = [];
    for (const name of names) {
      const file = join(this.backupsDir, name);
      let info;
      try {
        info = await stat(file);
      } catch {
        continue;
      }
      const head = await this.readHead(file);
      const meta = inspectContainer(head);
      items.push({
        name,
        file,
        size: info.size,
        mtime: info.mtime.toISOString(),
        encrypted: meta.encrypted,
        valid: meta.valid
      });
    }
    items.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    return items;
  }

  async readHead(file) {
    const handle = await open(file, 'r');
    try {
      const buf = Buffer.alloc(1024);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  async status() {
    const settings = await this.loadSettings();
    const backups = await this.listBackups();
    const totalBytes = backups.reduce((sum, item) => sum + item.size, 0);
    return {
      dataDir: this.dataDir,
      backupsDir: this.backupsDir,
      count: backups.length,
      totalBytes,
      lastBackup: backups[0] || null,
      settings,
      whitelist: this.whitelist().map((entry) => entry.label),
      blacklist: this.blacklistDisplay()
    };
  }

  // ---------------------------------------------------------------- retention

  async pruneRetention(keep = DEFAULT_SETTINGS.keep) {
    const limit = Math.max(1, Math.floor(Number(keep) || DEFAULT_SETTINGS.keep));
    const backups = await this.listBackups();
    const removed = [];
    for (const item of backups.slice(limit)) {
      try {
        await rm(item.file, { force: true });
        removed.push(item.name);
      } catch {
        // ignore
      }
    }
    return removed;
  }

  // ---------------------------------------------------------------- restore

  async resolveBackupFile(name) {
    const base = String(name ?? '').split(/[\\/]/).pop() || '';
    if (!BACKUP_FILE_RE.test(base)) throw new Error(`非法的备份文件名：${name}`);
    const file = join(this.backupsDir, base);
    if (!existsSync(file)) throw new Error(`备份文件不存在：${base}`);
    return { base, file };
  }

  async readArchive(name, { passphrase } = {}) {
    const { base, file } = await this.resolveBackupFile(name);
    const raw = await readFile(file);
    const meta = inspectContainer(raw);
    if (!meta.valid) throw new Error(`备份文件已损坏：${meta.error || base}`);
    const tarGz = await openContainer(raw, { passphrase });
    const files = unpackTarGz(tarGz);
    const manifestFile = files.find((f) => f.name === MANIFEST_NAME);
    let manifest = null;
    if (manifestFile) {
      try {
        manifest = JSON.parse(manifestFile.data.toString('utf8'));
      } catch {
        manifest = null;
      }
    }
    return { name: base, encrypted: meta.encrypted, manifest, files: files.filter((f) => f.name !== MANIFEST_NAME) };
  }

  /** Build the restore manifest: which files would be overwritten, and where. */
  async planRestore({ file, passphrase } = {}) {
    const archive = await this.readArchive(file, { passphrase });
    const whitelist = this.whitelist();
    const entries = [];
    for (const item of archive.files) {
      const target = resolveRestoreTarget(item.name, { home: this.home, userData: this.userData, whitelist });
      entries.push({
        logical: target.logical,
        target: target.target,
        rel: target.rel,
        path: target.abs,
        size: item.size,
        exists: existsSync(target.abs)
      });
    }
    return {
      name: archive.name,
      encrypted: archive.encrypted,
      createdAt: archive.manifest?.createdAt || '',
      total: entries.length,
      overwriteCount: entries.filter((e) => e.exists).length,
      entries
    };
  }

  /** Restore an archive. Requires an explicit `confirm: true` (二次确认). */
  async restore({ file, passphrase, confirm } = {}) {
    if (confirm !== true) {
      const plan = await this.planRestore({ file, passphrase });
      return { restored: false, needsConfirm: true, plan };
    }
    const plan = await this.planRestore({ file, passphrase });
    const archive = await this.readArchive(file, { passphrase });
    const byLogical = new Map(archive.files.map((f) => [f.name, f]));
    const whitelist = this.whitelist();
    const stamp = stampSecondsOf(this.now());
    const bakDir = join(restoreBakDirOf(this.dataDir), stamp);

    const restored = [];
    const moved = [];
    // Validate every entry before touching the filesystem.
    const targets = plan.entries.map((entry) => ({
      entry,
      target: resolveRestoreTarget(entry.logical, { home: this.home, userData: this.userData, whitelist }),
      data: byLogical.get(entry.logical)?.data
    }));
    for (const item of targets) {
      if (!item.data) throw new Error(`归档内容缺失：${item.entry.logical}`);
    }

    for (const item of targets) {
      if (existsSync(item.target.abs)) {
        const safeRel = item.entry.logical.split('/').join('/');
        const dest = join(bakDir, ...safeRel.split('/'));
        await moveFile(item.target.abs, dest);
        moved.push({ logical: item.entry.logical, backup: dest });
      }
    }
    for (const item of targets) {
      await writeFileAtomic(item.target.abs, item.data, 0o600);
      restored.push({ logical: item.entry.logical, path: item.target.abs, size: item.data.length });
    }

    return {
      restored: true,
      needsConfirm: false,
      name: plan.name,
      count: restored.length,
      overwritten: moved.length,
      backupDir: moved.length ? bakDir : '',
      entries: restored
    };
  }

  // ---------------------------------------------------------------- push

  async pushBackup(name, { remoteUrl, branch } = {}) {
    const { base } = await this.resolveBackupFile(name);
    const settings = await this.loadSettings();
    return await pushBackupFile({
      repoDir: this.backupsDir,
      file: base,
      remoteUrl: remoteUrl || settings.remoteUrl,
      branch: branch || settings.branch,
      runner: this.runner
    });
  }
}
