# mir-backup

**MIR 配置与数据备份插件**（MIR 插件）。

按**保守白名单**把 MIR 的记忆与任务/定时数据打包成 `tar.gz`（默认 **AES-256-GCM + scrypt 加密**），支持「先出清单再二次确认」的安全恢复，可选把备份推到**你自己的私有 git 仓库**。

---

> ## ⚠️ 只能推私有仓库
>
> **公开仓库 = 泄露全部记忆。**
> 备份包里是你全部的长期记忆、归档、项目记忆、备忘笔记与任务/定时数据，**哪怕文件本身加密，一旦口令较弱或泄露风险变大**。请务必只配置**私有仓库**，并在推送前确认仓库可见性。
>
> 另外：**未加密（明文）的备份包不建议推送到任何远端**，也不要用聊天工具传播——它等同于明文记忆。

---

## 备份什么（白名单）

路径全部由 `ctx.paths.home` / `ctx.paths.userData` 推导（**不会硬编码 `mir`**，dev 版 `mir-dev` 与正式版各自备份自己的 `<userData>`）：

| 内容 | 说明 |
|---|---|
| `~/.mir/assistant-memory.md` | 长期记忆核心文件 |
| `~/.mir/assistant-memory-archive/**/*.md` | 归档长篇记忆 |
| `~/.mir/project-memory/**/*.md` | 项目记忆 |
| `~/.mir/mir-note/notes/**/*.md` | mir-note 笔记（只 `notes/`，不含 `.meta` / `.trash`） |
| `~/.mir/skills/**` | 用户自定义 Skill |
| `<userData>/assistant-tasks/tasks.json` | 任务账本 |
| `<userData>/assistant-schedules/schedules.json` | 定时任务 |

## 绝不备份（黑名单，**硬编码在代码里**，不可配置）

```
**/ingress.json        **/ingress.token      **/accounts.json
**/*.token             **/plugin-data/**     **/mir-state.json
**/*.key               **/node_modules/**
```

出于保守还额外拦截：`**/.env`、`**/.env.*`、`**/*.pem`、`**/id_rsa*`、`**/id_ed25519*`、`**/*secret*`、`**/*credential*`。

黑名单在**打包**与**恢复**两侧都生效：打包时被过滤掉的文件不会进包；恢复时如果归档里出现黑名单文件（例如被人塞进来），直接拒绝整个恢复并报错。面板里可以只读查看这两份清单。

## 备份包长什么样

```
mir-backup-<YYYY-MM-DD-HHmm>.tar.gz      # 默认落在 <dataDir>/backups/
├── manifest.json                        # 只记逻辑路径与字节数，不含任何绝对路径
├── home/.mir/assistant-memory.md
├── home/.mir/assistant-memory-archive/topic.md
├── userData/assistant-tasks/tasks.json
└── ...
```

- 打包用自写的 **USTAR tar + zlib gzip**（不调 `tar` CLI：没有参数注入面，跨平台一致）。
- 归档内路径是**逻辑路径**（`home/...` / `userData/...`），**不写绝对路径**，所以换机器/换用户名也能恢复。
- `<dataDir>` = `<userData>/plugin-data/mir-backup`（MIR 给 MCP 注入的 `${pluginDataDir}`；可用 `MIR_BACKUP_DATA_DIR` 覆盖）。
- 保留最近 **N** 份（默认 10，可在面板改 1–200），超出的自动删最旧的。同一分钟内多次备份会加 `-2`、`-3` 后缀。

### 容器格式（v1）

```
"MIRBACKUP1\n" + 单行 JSON 头 + "\n" + payload
明文：    { "v":1, "enc":false }
加密：    { "v":1, "enc":true, "kdf":"scrypt", "N":32768, "r":8, "p":1,
            "salt":"…", "iv":"…", "tag":"…" }
```

- 加密：`AES-256-GCM`，key 由 **scrypt**（N=32768, r=8, p=1, 32 字节）从口令派生；salt 32B、iv 12B、tag 存文件头。
- **口令从不落盘**：只在面板输入框的内存里 / MCP 调用参数里，用来派生本次密钥；容器与磁盘上都没有任何口令痕迹。
- 口令错误 → `口令错误或备份文件已损坏`（GCM 认证失败）。

## 恢复

1. `backup_restore { file }`（不带 `confirm`）或面板「预览恢复清单」→ **只返回清单**，不写任何文件：
   哪些文件会被**覆盖**（`exists: true`）/ **新增**，以及各自路径与大小。
2. 用户确认后 `confirm: true` / 勾选「我已确认」→ 才真正恢复；
3. 恢复时先把现有同名文件移到 `<dataDir>/.restore-bak/<时间戳>/home/.mir/...`，再原子写入备份内容（权限 `0600`）。

每个归档条目都必须通过校验：必须落在白名单内、不在黑名单里、不含 `..` 越权片段，否则整个恢复被拒绝。

## 推送（可选，**默认关闭**）

- 面板「设置」里填**私有仓库** URL（`git@github.com:you/private-backups.git`、`https://github.com/you/private-backups.git`、`ssh://…`、`file:///…`）+ 分支（默认 `main`）+「自动推送」开关。
- 认证**完全交给系统 git 凭据管理器**：插件不存 token，遇到 `https://user:token@host` 这类带凭据的地址或设置里的 `token` 字段会直接拒绝并提示改用 git credential helper。
- 实现在 `<dataDir>/backups/` 里 `git init -b main`（本地 user.name/email 写成 `mir-backup`），`git add -- <file>` → `git commit` → `git push origin HEAD:refs/heads/<branch>`；全部用 `execFile('git', [...])`，**不过 shell**，文件名与分支名都做白名单校验。

## 面板（左栏「Backup」🗄）

- 顶部：上次备份时间 / 文件大小 / 份数。
- **备份**：加密开关 + 口令输入（只存内存）+ 「立即备份」+ 白名单/黑名单只读展示。
- **恢复**：备份列表 → 预览恢复清单 → 勾选二次确认 → 执行恢复（显示被备份的原文件目录）。
- **设置**：默认加密、保留份数、远端仓库 URL / 分支 / 自动推送开关（默认关）。

## MCP 工具（3 个）

| 工具 | 参数 | 行为 |
|---|---|---|
| `backup_now` | `{ passphrase? }` | 按白名单打包 → 可选加密 → 落盘 → 清理旧备份。开启加密时 `passphrase` 必填 |
| `backup_list` | `{}` | 备份列表（名称/大小/时间/是否加密）+ 设置概况 + 白/黑名单 |
| `backup_restore` | `{ file, passphrase?, confirm }` | `confirm` 不为 `true` 时**只返回恢复清单**；`true` 才真正恢复 |

## 数据布局

```
<dataDir>/                       默认 <userData>/plugin-data/mir-backup
├── backups/                     备份包（也是推送用的 git 仓库）
├── settings.json                非敏感设置（绝不含口令/token，0600）
├── environment.json             { home, userData } —— 给 stdio MCP Server 用的桥
└── .restore-bak/<时间戳>/        被恢复覆盖掉的原文件
```

## 开发

```bash
npm install
npm run check    # node --check 全量语法检查
npm test         # node:test：筛选/加密/保留清理/清单与恢复/路径推导/git 注入
npm run build    # vite 打包渲染层 main.js + mir.css，esbuild 打包 main-main.js + mcp-server.js
```

测试**不会**真跑 `git push`（git 执行器是注入的假 runner），也不会碰真实的 `~/.mir`（全部在临时目录里构造假目录树）。

## License

MIT
