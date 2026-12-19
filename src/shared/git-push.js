/**
 * Optional git push of backup files to the user's OWN PRIVATE repository.
 *
 * - Authentication is delegated to the system git credential helper: this plugin NEVER
 *   stores a token. If a credential-looking URL or a token field shows up, we refuse and
 *   tell the user to configure git credentials instead.
 * - All git calls go through `execFile` (no shell), so nothing can be injected through
 *   arguments; the file name is validated to be a plain backup file name.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';

const DEFAULT_TIMEOUT_MS = 60_000;

export const GIT_IDENTITY = Object.freeze({ name: 'mir-backup', email: 'mir-backup@localhost' });

export class GitPushError extends Error {}

function defaultRunner(cmd, args, options = {}) {
  return new Promise((resolvePromise) => {
    execFile(
      cmd,
      args,
      { cwd: options.cwd, timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolvePromise({
          code: error?.code ?? 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: error ? error.message : ''
        });
      }
    );
  });
}

const CREDENTIAL_PATTERNS = [
  // scheme://user:pass@host  (any embedded credentials)
  /^https?:\/\/[^/@\s]+:[^/@\s]+@/i,
  // scheme://token@host
  /^https?:\/\/[^/@\s]*@/i,
  // common personal access token prefixes
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bx-access-token:/i
];

/** Validate the remote URL. Refuses embedded credentials and anything that is not a git URL. */
export function validateRemoteUrl(url) {
  const raw = String(url ?? '').trim();
  if (!raw) return '';
  if (raw.startsWith('-')) throw new GitPushError('远端仓库地址不能以 "-" 开头');
  if (/\s/.test(raw)) throw new GitPushError('远端仓库地址不能包含空白字符');
  for (const re of CREDENTIAL_PATTERNS) {
    if (re.test(raw)) {
      throw new GitPushError(
        '远端地址里带有账号/令牌，插件不保存也不使用 token：请改用系统 git 凭据管理器（git credential helper）保存凭据后，这里只填干净的仓库地址。'
      );
    }
  }
  const ok = /^(https?:\/\/[^\s]+|ssh:\/\/[^\s]+|git@[^\s:]+:[^\s]+|file:\/\/\/[^\s]+)$/i.test(raw);
  if (!ok) {
    throw new GitPushError('远端仓库地址格式不支持（支持 https://、ssh://、git@host:path、file:///）');
  }
  return raw;
}

export function validateBranch(branch) {
  const raw = String(branch ?? '').trim() || 'main';
  if (!/^[A-Za-z0-9._\/-]{1,100}$/.test(raw) || raw.startsWith('-') || raw.includes('..')) {
    throw new GitPushError('分支名不合法（仅允许字母、数字、. _ / -，且不能以 "-" 开头或包含 ".."）');
  }
  return raw;
}

/** Reject a settings payload that carries a token field. */
export function assertNoTokenField(settings) {
  if (settings && typeof settings === 'object' && settings.token != null && String(settings.token).trim() !== '') {
    throw new GitPushError(
      '插件不保存 token：请改用系统 git 凭据管理器（git credential helper）保存凭据，这里只填远端仓库地址。'
    );
  }
}

function assertBackupFileName(name) {
  const clean = String(name ?? '').trim();
  if (!/^mir-backup-[A-Za-z0-9._-]+\.tar\.gz$/.test(clean)) {
    throw new GitPushError(`非法的备份文件名：${name}`);
  }
  return clean;
}

async function run(runner, cmd, args, options) {
  const res = await runner(cmd, args, options);
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout || res.error || '').trim();
    throw new GitPushError(`git ${args[0]} 失败：${detail || `exit ${res.code}`}`);
  }
  return res;
}

/**
 * Commit `file` inside `repoDir` (the backups directory) and push it to `remoteUrl`.
 * `runner` is injectable so tests never touch a real git binary.
 */
export async function pushBackupFile({ repoDir, file, remoteUrl, branch = 'main', runner = defaultRunner, message }) {
  const url = validateRemoteUrl(remoteUrl);
  if (!url) throw new GitPushError('未配置远端仓库地址');
  const cleanBranch = validateBranch(branch);
  const name = assertBackupFileName(basename(String(file ?? '')));
  if (!existsSync(repoDir)) throw new GitPushError(`备份目录不存在：${repoDir}`);
  const absFile = join(repoDir, name);

  const git = (args) => run(runner, 'git', args, { cwd: repoDir });

  if (!existsSync(join(repoDir, '.git'))) {
    await git(['init', '-b', 'main']);
    await git(['config', 'user.name', GIT_IDENTITY.name]);
    await git(['config', 'user.email', GIT_IDENTITY.email]);
  }

  // Point origin at the configured remote (add or update).
  const probe = await runner('git', ['remote', 'get-url', 'origin'], { cwd: repoDir });
  if (probe.code === 0) {
    if (String(probe.stdout).trim() !== url) await git(['remote', 'set-url', 'origin', url]);
  } else {
    await git(['remote', 'add', 'origin', url]);
  }

  await git(['add', '--', name]);
  const staged = await runner('git', ['diff', '--cached', '--name-only'], { cwd: repoDir });
  const hasChanges = staged.code === 0 && String(staged.stdout).trim().length > 0;
  let committed = false;
  if (hasChanges) {
    await git(['commit', '-m', message || `backup: ${name}`, '--no-verify']);
    committed = true;
  }

  await git(['push', 'origin', `HEAD:refs/heads/${cleanBranch}`]);
  return { pushed: true, committed, file: absFile, remoteUrl: url, branch: cleanBranch };
}
