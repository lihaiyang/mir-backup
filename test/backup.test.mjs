import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  resolveBackupDataDir,
  resolveRoots,
  deriveUserDataFromDataDir,
  backupsDirOf
} from '../src/shared/paths.js';
import {
  BLACKLIST_DISPLAY,
  BLACKLIST_PATTERNS,
  blacklistMatches,
  buildWhitelist,
  collectBackupEntries,
  isBlacklisted,
  resolveRestoreTarget
} from '../src/shared/policy.js';
import { packTar, unpackTar, packTarGz, unpackTarGz } from '../src/shared/tar.js';
import { MAGIC, inspectContainer, open as openContainer, parseContainer, seal } from '../src/shared/crypto.js';
import { BackupService, DEFAULT_SETTINGS, MANIFEST_NAME, stampOf } from '../src/shared/backup-service.js';
import {
  GitPushError,
  assertNoTokenField,
  pushBackupFile,
  validateBranch,
  validateRemoteUrl
} from '../src/shared/git-push.js';

// ---------------------------------------------------------------- helpers

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'mir-backup-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function put(root, rel, content) {
  const abs = join(root, ...rel.split('/'));
  await mkdir(join(abs, '..'), { recursive: true });
  await writeFile(abs, content);
  return abs;
}

/** Build a fake MIR home + userData tree containing allowed AND forbidden files. */
async function makeFakeTree(dir) {
  const home = join(dir, 'home');
  const userData = join(dir, 'userData');
  const dataDir = join(userData, 'plugin-data', 'mir-backup');

  await put(home, '.mir/assistant-memory.md', '# memory\nsecret-ish but whitelisted\n');
  await put(home, '.mir/assistant-memory-archive/topic-a.md', '# archive a\n');
  await put(home, '.mir/project-memory/proj.md', '# project memory\n');
  await put(home, '.mir/mir-note/notes/2026-12-19-a1b2.md', '---\nid: 2026-12-19-a1b2\n---\nnote body\n');
  await put(home, '.mir/skills/demo/SKILL.md', '---\nname: demo\n---\nskill\n');
  await put(userData, 'assistant-tasks/tasks.json', '{"tasks":[]}\n');
  await put(userData, 'assistant-schedules/schedules.json', '{"schedules":[]}\n');

  // --- must NEVER be backed up ---
  await put(home, '.mir/ingress.json', '{"token":"x"}');
  await put(home, '.mir/ingress.token', 'raw-token');
  await put(home, '.mir/assistant-memory-archive/accounts.json', '[{"password":"p"}]');
  await put(home, '.mir/assistant-memory-archive/nested/accounts.json', '[{"password":"p"}]');
  await put(home, '.mir/assistant-memory-archive/sub/leak.token', 'tok');
  await put(home, '.mir/assistant-memory-archive/plugin-data/x/a.md', '# plugin data');
  await put(home, '.mir/assistant-memory-archive/node_modules/pkg/readme.md', '# node_modules');
  await put(home, '.mir/assistant-memory-archive/mir-state.json', '{"state":1}');
  await put(home, '.mir/assistant-memory-archive/private.key', 'KEY');
  await put(home, '.mir/assistant-memory-archive/.env', 'SECRET=1');
  await put(home, '.mir/skills/demo/accounts.json', '[]');
  await put(home, '.mir/mir-note/.meta/index.json', '{"notes":[]}');
  await put(userData, 'accounts.json', '[]');
  await put(userData, 'plugin-data/other-plugin/accounts.json', '[]');
  await put(userData, 'assistant-tasks/secrets.json', '{"a":1}');

  return { home, userData, dataDir };
}

function makeService(env, extra = {}) {
  let current = Date.parse('2026-12-19T22:10:00');
  const now = () => new Date(current);
  now.advanceMinutes = (m) => {
    current += m * 60_000;
  };
  const service = new BackupService({ home: env.home, userData: env.userData, dataDir: env.dataDir, now, ...extra });
  return { service, now };
}

// ---------------------------------------------------------------- paths

test('paths: dev and release userData both derive from ctx.paths (no hardcoded "mir")', () => {
  const home = '/fake/home';
  const release = resolveRoots({ home, userData: '/fake/Library/Application Support/mir', env: {} });
  const dev = resolveRoots({ home, userData: '/fake/Library/Application Support/mir-dev', env: {} });

  assert.equal(release.userData, '/fake/Library/Application Support/mir');
  assert.equal(dev.userData, '/fake/Library/Application Support/mir-dev');

  const devList = buildWhitelist(dev);
  const devTasks = devList.find((e) => e.rel === 'assistant-tasks/tasks.json');
  assert.equal(devTasks.root, '/fake/Library/Application Support/mir-dev');
  assert.ok(devTasks.root.endsWith('mir-dev'));
  // home-side whitelist entries always use ~/.mir regardless of profile
  for (const entry of devList.filter((e) => e.target === 'home')) {
    assert.ok(entry.rel.startsWith('.mir/'));
    assert.equal(entry.root, home);
  }
});

test('paths: MCP server derives userData from MIR_BACKUP_DATA_DIR (<userData>/plugin-data/<id>)', () => {
  const userData = '/tmp/fake/mir-dev';
  const dataDir = join(userData, 'plugin-data', 'mir-backup');
  assert.equal(deriveUserDataFromDataDir(dataDir), userData);

  const roots = resolveRoots({ env: { MIR_BACKUP_DATA_DIR: dataDir, MIR_BACKUP_HOME: '/tmp/fake/home' } });
  assert.equal(roots.userData, userData);
  assert.equal(roots.home, '/tmp/fake/home');
  assert.equal(roots.dataDir, dataDir);
});

test('paths: environment.json bridges userData to the MCP server', async () => {
  await withTempDir(async (dir) => {
    const dataDir = join(dir, 'data');
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, 'environment.json'), JSON.stringify({ home: '/x/home', userData: '/x/mir-dev' }));
    const roots = resolveRoots({ env: { MIR_BACKUP_DATA_DIR: dataDir }, home: '/x/home' });
    assert.equal(roots.userData, '/x/mir-dev');
  });
});

test('paths: data dir defaults to <userData>/plugin-data/mir-backup when no env override', () => {
  const userData = '/tmp/fake/mir';
  assert.equal(resolveBackupDataDir({ env: {}, home: '/tmp/fake/home', userData }), join(userData, 'plugin-data', 'mir-backup'));
  assert.equal(resolveBackupDataDir({ env: {}, home: '/tmp/fake/home' }), '/tmp/fake/home/.mir/mir-backup');
  assert.equal(
    resolveBackupDataDir({ env: { MIR_BACKUP_DATA_DIR: '~/custom' }, home: '/tmp/fake/home', userData }),
    '/tmp/fake/home/custom'
  );
});

// ---------------------------------------------------------------- blacklist

test('policy: blacklist catches every forbidden pattern and nothing allowed', () => {
  const forbidden = [
    'ingress.json',
    '.mir/ingress.json',
    'ingress.token',
    'accounts.json',
    '.mir/x/accounts.json',
    'a/b/accounts.json',
    'leak.token',
    'plugin-data/other/x.md',
    'a/plugin-data/x.md',
    'mir-state.json',
    'private.key',
    'node_modules/pkg/a.md',
    'x/node_modules/a.md',
    '.env',
    'sub/.env.local',
    'cert.pem',
    'id_rsa',
    'id_rsa.pub',
    'my-secret-notes.md',
    'credentials.json'
  ];
  for (const rel of forbidden) {
    assert.equal(isBlacklisted(rel), true, `expected blacklisted: ${rel}`);
  }

  const allowed = [
    '.mir/assistant-memory.md',
    '.mir/assistant-memory-archive/topic-a.md',
    '.mir/project-memory/proj.md',
    '.mir/mir-note/notes/2026-12-19-a1b2.md',
    '.mir/skills/demo/SKILL.md',
    'assistant-tasks/tasks.json',
    'assistant-schedules/schedules.json'
  ];
  for (const rel of allowed) {
    assert.equal(isBlacklisted(rel), false, `expected allowed: ${rel}`);
  }
});

test('policy: BLACKLIST_DISPLAY covers the spec patterns and matches the hardcoded rules', () => {
  const display = BLACKLIST_DISPLAY.join('\n');
  for (const needle of [
    'ingress.json',
    'ingress.token',
    'accounts.json',
    '*.token',
    'plugin-data/**',
    'mir-state.json',
    '*.key',
    'node_modules/**'
  ]) {
    assert.ok(display.includes(needle), `BLACKLIST_DISPLAY missing ${needle}`);
  }
  assert.ok(BLACKLIST_PATTERNS.includes('accounts.json'));
  assert.ok(BLACKLIST_PATTERNS.includes('plugin-data'));
  assert.ok(BLACKLIST_PATTERNS.includes('node_modules'));
});

test('policy: blacklistMatches is exported for the UI/tests', () => {
  assert.equal(typeof blacklistMatches, 'function');
  assert.equal(blacklistMatches('x/accounts.json'), true);
  assert.equal(blacklistMatches('notes/ok.md'), false);
});

// ---------------------------------------------------------------- whitelist / collection

test('policy: collection picks only whitelisted files and never any blacklisted one', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const entries = collectBackupEntries({ home: env.home, userData: env.userData });
    const logicals = entries.map((e) => e.logical);

    assert.deepEqual(logicals, [
      'home/.mir/assistant-memory-archive/topic-a.md',
      'home/.mir/assistant-memory.md',
      'home/.mir/mir-note/notes/2026-12-19-a1b2.md',
      'home/.mir/project-memory/proj.md',
      'home/.mir/skills/demo/SKILL.md',
      'userData/assistant-schedules/schedules.json',
      'userData/assistant-tasks/tasks.json'
    ]);

    const joined = logicals.join('\n');
    for (const bad of ['accounts.json', 'ingress.json', 'ingress.token', '.token', 'plugin-data', 'mir-state.json', '.key', 'node_modules', '.env']) {
      assert.ok(!joined.includes(bad), `blacklisted content leaked into collection: ${bad}`);
    }
    // entries never carry absolute paths in their logical name
    for (const item of entries) {
      assert.ok(!item.logical.startsWith('/'));
      assert.ok(!item.logical.includes(env.home));
    }
  });
});

test('policy: resolveRestoreTarget rejects traversal, unknown roots and blacklisted paths', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const whitelist = buildWhitelist({ home: env.home, userData: env.userData });

    const ok = resolveRestoreTarget('home/.mir/assistant-memory.md', { ...env, whitelist });
    assert.equal(ok.abs, join(env.home, '.mir/assistant-memory.md'));
    assert.equal(ok.target, 'home');

    const okUser = resolveRestoreTarget('userData/assistant-tasks/tasks.json', { ...env, whitelist });
    assert.equal(okUser.abs, join(env.userData, 'assistant-tasks', 'tasks.json'));

    assert.throws(() => resolveRestoreTarget('home/.mir/../../etc/passwd', { ...env, whitelist }), /越权|非法/);
    assert.throws(() => resolveRestoreTarget('other/.mir/assistant-memory.md', { ...env, whitelist }), /未知的归档根/);
    assert.throws(
      () => resolveRestoreTarget('home/.mir/assistant-memory-archive/accounts.json', { ...env, whitelist }),
      /黑名单/
    );
    assert.throws(
      () => resolveRestoreTarget('home/.mir/ingress.json', { ...env, whitelist }),
      /黑名单|白名单/
    );
    assert.throws(
      () => resolveRestoreTarget('userData/accounts.json', { ...env, whitelist }),
      /黑名单|白名单/
    );
  });
});

// ---------------------------------------------------------------- tar

test('tar: round-trips regular files including long nested paths', () => {
  const longName = `home/.mir/assistant-memory-archive/${'very-long-segment-'.repeat(6)}end.md`;
  const files = [
    { name: 'manifest.json', data: Buffer.from('{"a":1}') },
    { name: 'home/.mir/assistant-memory.md', data: Buffer.from('# 记忆\n多字节内容') },
    { name: longName, data: Buffer.from('long path payload') },
    { name: 'userData/assistant-tasks/tasks.json', data: Buffer.alloc(1024, 0x61) }
  ];
  const tar = packTar(files, { mtimeMs: Date.parse('2026-12-19T22:10:00Z') });
  const out = unpackTar(tar);
  assert.equal(out.length, files.length);
  for (const original of files) {
    const found = out.find((f) => f.name === original.name);
    assert.ok(found, `missing ${original.name}`);
    assert.equal(found.data.toString('utf8'), original.data.toString('utf8'));
  }

  const gzRoundTrip = unpackTarGz(packTarGz(files));
  assert.equal(gzRoundTrip.length, files.length);
});

test('tar: corrupted header checksum is rejected', () => {
  const tar = packTar([{ name: 'a.txt', data: Buffer.from('hello') }]);
  tar[0] = 0x62; // flip a byte in the name field → checksum mismatch
  assert.throws(() => unpackTar(tar), /校验和/);
});

// ---------------------------------------------------------------- crypto

test('crypto: AES-256-GCM round-trip with scrypt (default parameters)', async () => {
  const payload = Buffer.from('hello mir-backup '.repeat(200));
  const container = await seal(payload, { passphrase: 'correct horse battery staple' });

  assert.ok(container.subarray(0, MAGIC.length).equals(Buffer.from(MAGIC, 'ascii')));
  const { header } = parseContainer(container);
  assert.equal(header.enc, true);
  assert.equal(header.v, 1);
  assert.equal(header.kdf, 'scrypt');
  assert.ok(header.salt && header.iv && header.tag);
  assert.ok(!container.toString('utf8').includes('hello mir-backup'), 'plaintext leaked into the container');

  const opened = await openContainer(container, { passphrase: 'correct horse battery staple' });
  assert.equal(opened.toString('utf8'), payload.toString('utf8'));
  assert.equal(inspectContainer(container).encrypted, true);
});

test('crypto: wrong passphrase and missing passphrase are both rejected', async () => {
  const container = await seal(Buffer.from('secret payload'), { passphrase: 'right-passphrase' });
  await assert.rejects(() => openContainer(container, { passphrase: 'wrong-passphrase' }), /口令错误或备份文件已损坏/);
  await assert.rejects(() => openContainer(container, {}), /需要提供口令/);
  await assert.rejects(() => openContainer(container, { passphrase: '' }), /需要提供口令/);
});

test('crypto: plaintext container is readable without a passphrase and flagged as such', async () => {
  const payload = Buffer.from('plain payload');
  const container = await seal(payload, { passphrase: '' });
  const meta = inspectContainer(container);
  assert.equal(meta.encrypted, false);
  assert.equal(meta.valid, true);
  const opened = await openContainer(container, {});
  assert.equal(opened.toString('utf8'), 'plain payload');
});

test('crypto: a non-backup file is rejected', () => {
  assert.throws(() => parseContainer(Buffer.from('not a backup at all')), /不是 mir-backup 备份文件/);
});

// ---------------------------------------------------------------- service: backup

test('service: encrypted backup contains only whitelisted files and leaks no absolute path', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const { service } = makeService(env);

    const res = await service.createBackup({ passphrase: 'p@ss-1' });
    assert.equal(res.encrypted, true);
    assert.match(res.name, /^mir-backup-\d{4}-\d{2}-\d{2}-\d{4}\.tar\.gz$/);
    assert.equal(res.files, 7);
    assert.ok(existsSync(res.file));
    assert.equal(join(env.dataDir, 'backups', res.name), res.file);

    // wrong passphrase can't even list
    await assert.rejects(() => service.planRestore({ file: res.name, passphrase: 'nope' }), /口令错误/);

    const archive = await service.readArchive(res.name, { passphrase: 'p@ss-1' });
    const names = archive.files.map((f) => f.name).sort();
    assert.deepEqual(names, [
      'home/.mir/assistant-memory-archive/topic-a.md',
      'home/.mir/assistant-memory.md',
      'home/.mir/mir-note/notes/2026-12-19-a1b2.md',
      'home/.mir/project-memory/proj.md',
      'home/.mir/skills/demo/SKILL.md',
      'userData/assistant-schedules/schedules.json',
      'userData/assistant-tasks/tasks.json'
    ]);
    const manifest = archive.manifest;
    assert.equal(manifest.generator, 'mir-backup');
    assert.equal(manifest.encrypted, true);

    const manifestText = JSON.stringify(manifest);
    assert.ok(!manifestText.includes(env.home), 'manifest leaked the absolute home path');
    assert.ok(!manifestText.includes(env.userData), 'manifest leaked the absolute userData path');
    assert.ok(!manifestText.includes(dir), 'manifest leaked a temp path');

    const joined = names.join('\n');
    for (const bad of ['accounts.json', 'ingress.json', 'ingress.token', 'plugin-data', 'mir-state.json', '.key', 'node_modules']) {
      assert.ok(!joined.includes(bad), `blacklisted file inside archive: ${bad}`);
    }

    // encrypted payload must not contain plaintext file content
    const raw = await readFile(res.file);
    assert.ok(!raw.toString('latin1').includes('project memory'));
  });
});

test('service: plaintext backup is written when encryption is off, with no passphrase needed', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const { service } = makeService(env);

    const res = await service.createBackup({ encrypt: false });
    assert.equal(res.encrypted, false);
    const meta = inspectContainer(await readFile(res.file));
    assert.equal(meta.encrypted, false);

    const plan = await service.planRestore({ file: res.name });
    assert.equal(plan.total, 7);
    assert.equal(plan.encrypted, false);
  });
});

test('service: encryption on without a passphrase is refused', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const { service } = makeService(env);
    await assert.rejects(() => service.createBackup({}), /未提供口令/);
    await assert.rejects(() => service.createBackup({ passphrase: '' }), /未提供口令/);
  });
});

// ---------------------------------------------------------------- service: retention

test('service: retention keeps only the newest N backups and deletes the rest', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const { service, now } = makeService(env);
    await service.saveSettings({ keep: 10, encrypt: false });

    const created = [];
    for (let i = 0; i < 12; i++) {
      const res = await service.createBackup({ encrypt: false, keep: 10 });
      created.push(res.name);
      now.advanceMinutes(1);
    }

    const backups = await service.listBackups();
    assert.equal(backups.length, 10);
    const names = backups.map((b) => b.name);
    // the two oldest (created[0], created[1]) are gone, newest first ordering
    assert.ok(!names.includes(created[0]));
    assert.ok(!names.includes(created[1]));
    assert.equal(names[0], created[created.length - 1]);
    for (const gone of created.slice(0, 2)) {
      assert.equal(existsSync(join(env.dataDir, 'backups', gone)), false);
    }
    assert.equal(backupsDirOf(env.dataDir), join(env.dataDir, 'backups'));
  });
});

test('service: same-minute backups get a unique suffix instead of overwriting', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const { service } = makeService(env); // clock does not advance
    const a = await service.createBackup({ encrypt: false, keep: 10 });
    const b = await service.createBackup({ encrypt: false, keep: 10 });
    assert.notEqual(a.name, b.name);
    assert.equal(stampOf(new Date('2026-12-19T22:10:00')), '2026-12-19-2210');
    assert.equal(b.name, a.name.replace('.tar.gz', '-2.tar.gz'));
    assert.equal((await service.listBackups()).length, 2);
  });
});

// ---------------------------------------------------------------- service: plan / restore

test('service: planRestore lists every file with overwrite flags and writes nothing', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const { service } = makeService(env);
    const res = await service.createBackup({ passphrase: 'pw', encrypt: true });

    // mutate one file after the backup so the plan shows an overwrite
    await writeFile(join(env.home, '.mir/assistant-memory.md'), '# changed after backup\n');
    await rm(join(env.home, '.mir/project-memory/proj.md'));

    const plan = await service.planRestore({ file: res.name, passphrase: 'pw' });
    assert.equal(plan.total, 7);
    assert.equal(plan.overwriteCount, 6);
    assert.ok(plan.createdAt.startsWith('2026-12-19'));

    const memory = plan.entries.find((e) => e.logical === 'home/.mir/assistant-memory.md');
    assert.equal(memory.exists, true);
    assert.equal(memory.path, join(env.home, '.mir/assistant-memory.md'));

    const removed = plan.entries.find((e) => e.logical === 'home/.mir/project-memory/proj.md');
    assert.equal(removed.exists, false);

    // plan must not have written anything
    assert.equal(await readFile(join(env.home, '.mir/assistant-memory.md'), 'utf8'), '# changed after backup\n');
    assert.equal(existsSync(join(env.home, '.mir/project-memory/proj.md')), false);
  });
});

test('service: restore without confirm only returns the plan (no writes)', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const { service } = makeService(env);
    const res = await service.createBackup({ encrypt: false });
    await writeFile(join(env.home, '.mir/assistant-memory.md'), 'mutated');

    const out = await service.restore({ file: res.name, confirm: false });
    assert.equal(out.restored, false);
    assert.equal(out.needsConfirm, true);
    assert.equal(out.plan.total, 7);
    assert.equal(await readFile(join(env.home, '.mir/assistant-memory.md'), 'utf8'), 'mutated');
  });
});

test('service: restore with confirm moves existing files into .restore-bak and rewrites content', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const { service } = makeService(env);
    const res = await service.createBackup({ passphrase: 'pw' });

    const memoryPath = join(env.home, '.mir/assistant-memory.md');
    await writeFile(memoryPath, 'MUTATED');
    await rm(join(env.home, '.mir/project-memory/proj.md'));
    await writeFile(join(env.userData, 'assistant-tasks/tasks.json'), '{"tasks":["mutated"]}');

    const out = await service.restore({ file: res.name, passphrase: 'pw', confirm: true });
    assert.equal(out.restored, true);
    assert.equal(out.count, 7);
    assert.equal(out.overwritten, 6);

    assert.equal(await readFile(memoryPath, 'utf8'), '# memory\nsecret-ish but whitelisted\n');
    assert.equal(existsSync(join(env.home, '.mir/project-memory/proj.md')), true);
    assert.equal(
      await readFile(join(env.userData, 'assistant-tasks/tasks.json'), 'utf8'),
      '{"tasks":[]}\n'
    );

    // old content preserved under .restore-bak/<stamp>/
    assert.ok(out.backupDir.startsWith(join(env.dataDir, '.restore-bak')));
    const kept = await readFile(join(out.backupDir, 'home', '.mir', 'assistant-memory.md'), 'utf8');
    assert.equal(kept, 'MUTATED');
    const mode = (await stat(memoryPath)).mode & 0o777;
    assert.equal(mode, 0o600);
  });
});

test('service: a tampered archive containing blacklisted or traversing paths is refused', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const { service } = makeService(env);
    await mkdir(join(env.dataDir, 'backups'), { recursive: true });

    const evil = await seal(
      packTarGz([
        { name: MANIFEST_NAME, data: Buffer.from(JSON.stringify({ version: 1, entries: [] })) },
        { name: 'home/.mir/assistant-memory-archive/accounts.json', data: Buffer.from('[]') }
      ]),
      { passphrase: '' }
    );
    const evilName = 'mir-backup-2020-01-01-0000.tar.gz';
    await writeFile(join(env.dataDir, 'backups', evilName), evil);
    await assert.rejects(() => service.planRestore({ file: evilName }), /拒绝恢复黑名单文件/);

    const traversal = await seal(
      packTarGz([
        { name: MANIFEST_NAME, data: Buffer.from(JSON.stringify({ version: 1, entries: [] })) },
        { name: 'home/.mir/../../escape.md', data: Buffer.from('x') }
      ]),
      { passphrase: '' }
    );
    const traversalName = 'mir-backup-2020-01-02-0000.tar.gz';
    await writeFile(join(env.dataDir, 'backups', traversalName), traversal);
    await assert.rejects(() => service.planRestore({ file: traversalName }), /越权|非法/);

    // path traversal through the file name argument is refused as well
    await assert.rejects(() => service.planRestore({ file: '../settings.json' }), /非法的备份文件名/);
  });
});

// ---------------------------------------------------------------- settings / push

test('settings: defaults are encrypt=true, keep=10, autoPush=false, and no secret is persisted', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const { service } = makeService(env);

    assert.deepEqual(await service.loadSettings(), DEFAULT_SETTINGS);
    assert.equal(DEFAULT_SETTINGS.autoPush, false);
    assert.equal(DEFAULT_SETTINGS.encrypt, true);
    assert.equal(DEFAULT_SETTINGS.keep, 10);

    await service.saveSettings({
      encrypt: false,
      keep: 500,
      remoteUrl: 'git@example.com:me/private-backups.git',
      branch: 'backups',
      autoPush: true,
      passphrase: 'must-not-persist',
      token: ''
    });

    const saved = await service.loadSettings();
    assert.equal(saved.encrypt, false);
    assert.equal(saved.keep, 200);
    assert.equal(saved.branch, 'backups');
    assert.equal(saved.autoPush, true);
    assert.equal(saved.passphrase, undefined);

    const raw = await readFile(join(env.dataDir, 'settings.json'), 'utf8');
    assert.ok(!raw.includes('must-not-persist'));
    assert.ok(!raw.includes('passphrase'));
    assert.ok(!raw.includes('token'));
    assert.equal((await stat(join(env.dataDir, 'settings.json'))).mode & 0o777, 0o600);
  });
});

test('settings: a token field is refused with a git-credential-manager hint', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const { service } = makeService(env);
    await assert.rejects(() => service.saveSettings({ token: 'ghp_abcdefghijklmnopqrstuvwxyz012345' }), /git 凭据管理器/);
    assert.throws(() => assertNoTokenField({ token: 'abc' }), /git 凭据管理器/);
  });
});

test('push: remote URLs with embedded credentials are refused, clean URLs accepted', () => {
  assert.equal(validateRemoteUrl(''), '');
  assert.equal(validateRemoteUrl('git@github.com:me/private.git'), 'git@github.com:me/private.git');
  assert.equal(validateRemoteUrl('https://github.com/me/private.git'), 'https://github.com/me/private.git');

  assert.throws(() => validateRemoteUrl('https://user:pass@github.com/me/private.git'), /git 凭据管理器/);
  assert.throws(() => validateRemoteUrl('https://ghp_abcdefghijklmnopqrstuvwxyz@github.com/me/p.git'), /git 凭据管理器/);
  assert.throws(() => validateRemoteUrl('--upload-pack=evil'), /"-"/);
  assert.throws(() => validateRemoteUrl('not-a-url'), /格式不支持/);
  assert.throws(() => validateRemoteUrl('git@host a:b'), /空白/);

  assert.equal(validateBranch('main'), 'main');
  assert.equal(validateBranch(''), 'main');
  assert.throws(() => validateBranch('--force'), /分支名不合法/);
  assert.throws(() => validateBranch('a..b'), /分支名不合法/);
});

test('push: commit + push are invoked through an injected runner (never touches real git)', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const calls = [];
    const runner = async (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts?.cwd });
      if (args[0] === 'remote' && args[1] === 'get-url') return { code: 2, stdout: '', stderr: 'no such remote' };
      if (args[0] === 'diff') return { code: 0, stdout: 'mir-backup-2026-12-19-2210.tar.gz\n' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const { service } = makeService(env, { runner });
    await mkdir(join(env.dataDir, 'backups'), { recursive: true });
    await writeFile(join(env.dataDir, 'backups', 'mir-backup-2026-12-19-2210.tar.gz'), 'fake archive');

    const res = await service.pushBackup('mir-backup-2026-12-19-2210.tar.gz', {
      remoteUrl: 'git@example.com:me/private-backups.git',
      branch: 'backups'
    });
    assert.equal(res.pushed, true);
    assert.equal(res.committed, true);
    assert.equal(res.branch, 'backups');

    const flat = calls.map((c) => `${c.cmd} ${c.args.join(' ')}`);
    assert.ok(flat.every((line) => line.startsWith('git ')), 'only git is executed');
    assert.ok(flat.includes('git init -b main'));
    assert.ok(flat.includes('git remote add origin git@example.com:me/private-backups.git'));
    assert.ok(flat.includes('git add -- mir-backup-2026-12-19-2210.tar.gz'));
    assert.ok(flat.some((line) => line.startsWith('git commit -m backup: mir-backup-')));
    assert.ok(flat.includes('git push origin HEAD:refs/heads/backups'));
    assert.ok(calls.every((c) => c.cwd === join(env.dataDir, 'backups')));
  });
});

test('push: autoPush stays off by default, so createBackup never pushes on its own', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const calls = [];
    const runner = async (cmd, args) => {
      calls.push(args.join(' '));
      return { code: 0, stdout: '', stderr: '' };
    };
    const { service } = makeService(env, { runner });
    await service.saveSettings({ encrypt: false, remoteUrl: 'git@example.com:me/private-backups.git' });
    const res = await service.createBackup({ encrypt: false });
    assert.equal(res.push, undefined);
    assert.equal(calls.length, 0);
  });
});

test('push: an already-configured but different remote is updated instead of added twice', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const calls = [];
    const runner = async (cmd, args) => {
      calls.push(args.join(' '));
      if (args[0] === 'remote' && args[1] === 'get-url') return { code: 0, stdout: 'git@example.com:old/remote.git\n', stderr: '' };
      if (args[0] === 'diff') return { code: 0, stdout: '', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    await mkdir(join(env.dataDir, 'backups', '.git'), { recursive: true });
    await writeFile(join(env.dataDir, 'backups', 'mir-backup-2026-12-19-2210.tar.gz'), 'fake');
    const res = await pushBackupFile({
      repoDir: join(env.dataDir, 'backups'),
      file: 'mir-backup-2026-12-19-2210.tar.gz',
      remoteUrl: 'git@example.com:new/remote.git',
      branch: 'main',
      runner
    });
    assert.equal(res.committed, false); // nothing staged
    assert.ok(calls.includes('remote set-url origin git@example.com:new/remote.git'));
    assert.ok(!calls.some((line) => line.startsWith('init')));
    assert.ok(calls.includes('push origin HEAD:refs/heads/main'));
  });
});

test('push: a failed git command surfaces a readable error', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const runner = async (cmd, args) => {
      if (args[0] === 'push') return { code: 1, stdout: '', stderr: 'remote: Permission to me/private.git denied' };
      if (args[0] === 'remote' && args[1] === 'get-url') return { code: 0, stdout: 'git@example.com:me/x.git\n', stderr: '' };
      if (args[0] === 'diff') return { code: 0, stdout: '', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    await mkdir(join(env.dataDir, 'backups', '.git'), { recursive: true });
    await writeFile(join(env.dataDir, 'backups', 'mir-backup-2026-12-19-2210.tar.gz'), 'fake');
    await assert.rejects(
      () =>
        pushBackupFile({
          repoDir: join(env.dataDir, 'backups'),
          file: 'mir-backup-2026-12-19-2210.tar.gz',
          remoteUrl: 'git@example.com:me/private.git',
          runner
        }),
      /git push 失败.*Permission/
    );
    assert.ok(new GitPushError('x') instanceof Error);
  });
});

test('status: reports counts, totals, last backup, whitelist and blacklist for the panel', async () => {
  await withTempDir(async (dir) => {
    const env = await makeFakeTree(dir);
    const { service, now } = makeService(env);
    const first = await service.createBackup({ encrypt: false, keep: 10 });
    now.advanceMinutes(5);
    const second = await service.createBackup({ encrypt: false, keep: 10 });
    const st = await service.status();
    assert.equal(st.count, 2);
    assert.equal(st.lastBackup.name, second.name);
    assert.ok(st.totalBytes >= (await stat(first.file)).size);
    assert.ok(st.whitelist.some((w) => w.includes('assistant-memory.md')));
    assert.ok(st.whitelist.some((w) => w.includes('assistant-tasks/tasks.json')));
    assert.ok(st.blacklist.includes('**/accounts.json'));
    assert.ok(st.blacklist.includes('**/ingress.json'));
    assert.equal(st.settings.encrypt, true);
  });
});
