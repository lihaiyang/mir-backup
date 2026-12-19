import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { homedir } from 'node:os';
import { BackupService } from '../shared/backup-service.js';
import { resolveBackupDataDir, resolveRoots } from '../shared/paths.js';

export const VERSION = '0.1.0';

function textResult(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function errorResult(err) {
  const msg = err?.message || String(err);
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: msg }, null, 2) }] };
}

export function createBackupMcpServer({ home, userData, dataDir, service: customService, now } = {}) {
  const env = process.env;
  const resolvedDataDir = dataDir || resolveBackupDataDir({ env, home: home || homedir() });
  const roots = resolveRoots({ home, userData, dataDir: resolvedDataDir, env });
  const service = customService || new BackupService({ ...roots, now });

  const server = new McpServer({ name: 'mir-backup', version: VERSION });

  server.tool(
    'backup_now',
    [
      '立即把 MIR 的白名单数据（~/.mir 的记忆/归档/项目记忆/备忘笔记/技能 + <userData> 的任务与定时 JSON）打包为 tar.gz 备份，',
      '落到插件数据目录的 backups/ 下，并按「保留最近 N 份」自动清理旧备份。',
      '默认加密（AES-256-GCM + scrypt）：此时必须传 passphrase，口令只用于本次派生密钥，绝不落盘。',
      '黑名单文件（ingress.json / accounts.json / *.token / plugin-data / mir-state.json / *.key / node_modules 等）永不进包。'
    ].join(''),
    {
      passphrase: z
        .string()
        .optional()
        .describe('可选：备份口令（设置里开启加密时必填）。仅本次使用，不会保存到任何文件。')
    },
    async ({ passphrase }) => {
      try {
        const res = await service.createBackup({ passphrase });
        return textResult({
          ok: true,
          name: res.name,
          size: res.size,
          encrypted: res.encrypted,
          createdAt: res.createdAt,
          files: res.files,
          entries: res.entries,
          pruned: res.pruned,
          push: res.push || null,
          note: res.encrypted ? '已加密（AES-256-GCM）' : '明文备份：不建议推送到任何远端'
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    'backup_list',
    '列出已有备份：文件名、大小、时间、是否加密；同时返回当前设置概况（是否加密、保留份数、是否配置了远端仓库）与白名单/黑名单规则。',
    {},
    async () => {
      try {
        const st = await service.status();
        return textResult({
          ok: true,
          count: st.count,
          totalBytes: st.totalBytes,
          lastBackup: st.lastBackup,
          backups: await service.listBackups(),
          settings: {
            encrypt: st.settings.encrypt,
            keep: st.settings.keep,
            autoPush: st.settings.autoPush,
            remoteConfigured: Boolean(st.settings.remoteUrl),
            branch: st.settings.branch
          },
          whitelist: st.whitelist,
          blacklist: st.blacklist
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    'backup_restore',
    [
      '从指定备份文件恢复。confirm 不为 true 时只返回「恢复清单」（哪些文件会被覆盖、是否已存在），不做任何写盘；',
      'confirm 传 true 才真正恢复：现有同名文件会先移到 <dataDir>/.restore-bak/<时间戳>/ 再写入备份内容。',
      '加密备份需要同时传 passphrase。建议先不带 confirm 调一次，把清单给用户确认后再执行。'
    ].join(''),
    {
      file: z.string().describe('备份文件名，如 mir-backup-2026-12-19-2210.tar.gz（用 backup_list 获取）'),
      passphrase: z.string().optional().describe('可选：备份口令（加密备份必填）'),
      confirm: z.boolean().optional().describe('二次确认开关：只有 true 才会真正写盘，默认 false 仅返回清单')
    },
    async ({ file, passphrase, confirm }) => {
      try {
        if (confirm !== true) {
          const plan = await service.planRestore({ file, passphrase });
          return textResult({
            ok: true,
            needsConfirm: true,
            message: '以上是恢复清单，尚未写盘。请向用户确认后再以 confirm: true 调用。',
            ...plan
          });
        }
        const res = await service.restore({ file, passphrase, confirm: true });
        return textResult({
          ok: true,
          restored: res.count,
          overwritten: res.overwritten,
          backupDir: res.backupDir,
          entries: res.entries
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return { server, service };
}

async function main() {
  const argDir = process.argv.find((arg) => arg.startsWith('--data-dir='))?.slice('--data-dir='.length);
  const { server } = createBackupMcpServer(argDir ? { dataDir: argDir } : {});
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isEntry = (() => {
  try {
    const argv1 = process.argv[1] || '';
    return argv1.endsWith('mcp-server.js') || argv1.endsWith('server.js');
  } catch {
    return false;
  }
})();

if (isEntry) {
  main().catch((err) => {
    console.error('[mir-backup-mcp] Fatal error:', err);
    process.exit(1);
  });
}
