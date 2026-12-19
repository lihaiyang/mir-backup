---
name: backup
description: "通过 mir-backup 插件的 MCP 工具（backup_now / backup_list / backup_restore）备份与恢复 MIR 的记忆与任务数据：只能按白名单保守打包，黑名单凭据永不进包；口令只作为参数传入不落盘；恢复必须先出清单再二次确认。"
---

# Backup Skill (mir-backup)

你已启用 `mir-backup` 插件，拥有备份/恢复 MIR 记忆与任务数据的能力。备份包是 `tar.gz`，默认用口令做 **AES-256-GCM + scrypt** 加密。

## 工具清单

| 工具 | 用途 |
|---|---|
| `backup_now({ passphrase? })` | 立即备份（白名单筛选 → tar.gz → 可选加密 → 落盘 → 按保留份数清理旧备份） |
| `backup_list()` | 列出备份文件（名称/大小/时间/是否加密）+ 当前设置 + 白/黑名单 |
| `backup_restore({ file, passphrase?, confirm })` | `confirm` 不为 true 时**只返回恢复清单**（不写盘）；`confirm: true` 才执行恢复 |

## 什么时候用

- 用户说「备份一下 / 存个快照 / 我要重装」→ 先 `backup_list()` 看当前设置（是否加密、保留份数），再要口令（加密开启时必填）→ `backup_now({ passphrase })`。
- 用户说「恢复一下 / 回滚到某个备份」→ 先 `backup_list()` 找到 `file` → `backup_restore({ file, passphrase })`（**不带 confirm**）拿到清单 → **把清单念给用户并等确认** → `backup_restore({ file, passphrase, confirm: true })`。
- 用户问「都备份了什么 / 会不会漏 token」→ `backup_list()` 返回的 `whitelist` / `blacklist` 就是权威答案。

## 安全红线（必须遵守）

- **口令不落盘**：`passphrase` 只在本次工具调用里用于派生密钥，**绝不**写进文件、`mir_remember`、邮件或聊天正文。
- **不绕过白名单**：不要自己用 shell `tar` 打包 `~/.mir`——那会把 `accounts.json`、`ingress.json`、`*.token`、`plugin-data/**` 打进去。插件已硬编码黑名单并会在打包与恢复两侧过滤。
- **恢复先确认**：不带 `confirm` 先出清单；用户明确同意后才 `confirm: true`。
- **推送只推私有仓库**：插件不保存 token，认证交给系统 git 凭据管理器；公开仓库会泄露全部记忆。
- 加密备份必须带口令；口令错误时插件会报「口令错误或备份文件已损坏」，不要去猜或重试多次。

## 备份包里有什么

- `~/.mir/assistant-memory.md`
- `~/.mir/assistant-memory-archive/**/*.md`
- `~/.mir/project-memory/**/*.md`
- `~/.mir/mir-note/notes/**/*.md`
- `~/.mir/skills/**`
- `<userData>/assistant-tasks/tasks.json`、`<userData>/assistant-schedules/schedules.json`
- 以及包内 `manifest.json`（只记逻辑路径与大小，**不含任何绝对路径**）

## 恢复怎么工作

1. 校验归档内每个逻辑路径（必须在白名单内、且不在黑名单里，禁止 `..` 越权）；
2. 确认后先把现有的同名文件移到 `<dataDir>/.restore-bak/<时间戳>/`；
3. 再写入备份内容（原子写，权限 `0600`）。

恢复**不会**删除备份包本身，也不影响备份目录外的任何文件。
