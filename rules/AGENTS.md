# MIR Backup Plugin Rules

你当前已启用 `mir-backup` 插件及其内置 MCP Server (`plugin:mir-backup:backup`)，可以用 `backup_*` 工具备份/恢复 MIR 的记忆与任务数据。

## 核心规范

1. **只走白名单，黑名单绝不碰**：
   - 白名单（唯一会进备份的内容）：`~/.mir/assistant-memory.md`、`~/.mir/assistant-memory-archive/**/*.md`、`~/.mir/project-memory/**/*.md`、`~/.mir/mir-note/notes/**/*.md`、`~/.mir/skills/**`、`<userData>/assistant-tasks/tasks.json`、`<userData>/assistant-schedules/schedules.json`。
   - 黑名单（硬编码在插件里，**永不备份也永不被恢复**）：`ingress.json`、`ingress.token`、`accounts.json`、`*.token`、`plugin-data/**`、`mir-state.json`、`*.key`、`node_modules/**`、`.env*`、`*.pem`、`id_rsa*`/`id_ed25519*`、`*secret*`、`*credential*`。
   - 绝不要手工绕过插件去打包 `~/.mir` 整目录（会把 `accounts.json`、`ingress.json` 等凭据打进包）。
2. **口令只走参数，不留痕**：`backup_now { passphrase? }` / `backup_restore { file, passphrase?, confirm }`，口令只在本次调用内用于 scrypt 派生密钥；**不要**把口令写进任何文件、记忆（`mir_remember`）或邮件。
3. **备份前先问要不要加密**：默认加密（AES-256-GCM）。用户没给口令时，先问用户要一个口令，不要擅自改明文备份。
4. **恢复必须二次确认**：
   - 先调 `backup_restore { file }`（不带 `confirm`）拿**恢复清单**（哪些文件会被覆盖/新增），把清单念给用户；
   - 用户明确同意后才调 `backup_restore { file, confirm: true }`。
   - 恢复不会删除文件，只会把同名旧文件移到 `<dataDir>/.restore-bak/<时间戳>/`。
5. **推送只推私有仓库**：远端地址由用户在面板设置里填，插件不存 token（认证交给系统 git 凭据管理器）。**公开仓库 = 泄露全部记忆**，若用户想推到公开仓库，必须明确劝阻。
6. **明文备份不外传**：未加密的备份包等同明文记忆，不要建议用户上传到任何远端或聊天工具。

## 工具清单

| 工具 | 用途 |
|---|---|
| `backup_now({ passphrase? })` | 立即按白名单打包为 `mir-backup-<YYYY-MM-DD-HHmm>.tar.gz`，落到 `<dataDir>/backups/`，按保留份数清理旧的 |
| `backup_list()` | 列出备份（文件名/大小/时间/是否加密）+ 设置概况 + 白/黑名单规则 |
| `backup_restore({ file, passphrase?, confirm })` | `confirm` 不为 true 时只返回恢复清单；`confirm: true` 才真正恢复 |
