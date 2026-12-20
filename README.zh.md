# dsh-profile-bridge · DSH 网页版 ↔ 桌面版插件双向同步

> 一个专注、可审计、默认安全的 DSH profile 插件同步器。它不是实时文件镜像，也不会复制插件配置、凭据、会话或插件数据；它只同步“装了哪些插件、哪个版本、从哪里安装、是否启用”，并且所有变更都通过各侧官方 `pluginManager` 执行。

## 为什么需要它

DSH Web（`dsh web`）与官方 Desktop（Electron）共用 `$DSH_HOME` 下的部分数据，但**插件依赖、bundle 选择与 profile patch 完全隔离**：

- Web：`~/.dsh/profiles/web`
- Desktop：`~/.dsh/profiles/desktop`（由 Electron 应用独占）

在 Web 市场安装插件不会出现在 Desktop，反之亦然。`dsh-profile-bridge` 在两侧各安装一份，通过 `$DSH_HOME/plugin-sync/` 下的持久化操作队列通信：**每个实例只调用本机官方插件管理器修改自己的 profile**，不直接改 `package.json`、不写另一个运行中应用的 profile、不调用 `dsh --profile desktop`。

## 功能

- **双向差异预览**：并排显示 Web / Desktop 的版本、来源类型、启停状态与建议动作；不预览不修改。
- **方向选择**：双向、仅 Web → Desktop、仅 Desktop → Web。
- **安全合并**：双方同版本不同来源时列为冲突；版本不同默认高语义版本胜出，不降级；一方修改、另一方未动时跟随修改方；双方都改则进入冲突，永不最后写入者覆盖。
- **冲突裁决**：为冲突包选择 `web` 或 `desktop` 为准，重新生成计划后应用。
- **删除墓碑**：只对“上次已确认同步过”的插件传播卸载；默认不勾选、不自动删除。未同步过的新插件不会被误判为删除。
- **启停状态同步（可选）**：默认关闭；开启后只对双方都存在的同版本插件生效，同样带三方基线与冲突保护。
- **逐项勾选 / 一键同步**：预览中的每个安全项可单独勾选；删除、从 Desktop 新增到 Web 等风险项默认不勾选。
- **持久任务队列**：对端离线时任务保留在共享目录；对端上线后继续。过期的预览会因状态指纹变化被拒绝（`STALE_PLAN`）。
- **失败回滚**：每个任务执行前把本侧 `package.json`、`cordis.patch.yml`、锁文件等复制到 `backups/<jobId>/<profile>/`；某一步失败时按逆序执行反向操作（移除新装、恢复旧版本、恢复被删插件、恢复启停）。无法回滚时明确标记 `needs-manual-repair`。
- **整批回滚**：最近一次成功批次可通过“回滚上次”在两侧重放反向操作。
- **自动同步（默认关闭）**：开启后仅自动处理显式 `shared`（或显式允许 `autoShareNew`）的插件安装/升级/启停；永不自动删除、降级、安装本地路径包或执行安装脚本。
- **保护名单**：同步插件自身、DSH 核心、`@deepseek-ai/dsh-plugin-manager`、Desktop Host 永不进入变更；支持自定义 `protected`、`desktopOnly`、`webOnly`、`excluded`、`shared`。
- **来源策略**：npm registry 固定精确版本；固定 40 位 commit 的 GitHub/GitLab/Bitbucket/HTTPS git 可同步；分支/可变 tag 默认拦截；`link:`/`file:` 本地路径默认拦截；HTTPS tarball 允许。所有操作参数校验、不经 shell 拼接。
- **Agent 工具**：`profile_sync_status`、`profile_sync_plan`、`profile_sync_apply`、`profile_sync_rollback`。预览只读；应用必须使用已生成的 `planId`，状态变化后旧计划失效。
- **同源认证 API + 设置页**：设置 → 插件同步，实时显示两侧在线状态、插件数量、差异表、策略开关、进度与最近任务。
- **只读 CLI**：`dsh-profile-bridge status|doctor|version [--json]`。
- **零运行时依赖**：纯 JavaScript ESM，只用 Node 内置模块；React 由 DSH 页面提供。
- **自动配对（Bootstrap）**：只需先装一侧；后台自动把同一份桥接包与 bundle 选择写入另一侧 profile（`autoBootstrap` 默认开启），也可在设置页点“自动安装到对端”。若对端应用已启动，重启一次即可加载；已存在时幂等跳过。

## 安装

### Web

```sh
dsh plugin --profile web add dsh-profile-bridge
```

或在 Web 的插件页 / 社区市场搜索 `dsh-profile-bridge`。

### Desktop

在官方 DeepSeek Harness Desktop 的 **插件** 页搜索/添加 `dsh-profile-bridge`，安装与 Web 相同的版本，然后重启桌面应用一次。Desktop profile 由 Electron 独占，建议优先使用桌面应用的插件页；不要同时手改它的 `package.json`。

### 从本地目录安装（开发）

```sh
dsh plugin --profile web add C:\path\to\dsh-profile-bridge
```

Desktop 请用桌面应用的插件页添加该本地目录，或在桌面应用完全退出后按其官方离线插件流程安装。

通常只需在一侧安装；首次启动会自动尝试把桥接包安装到另一侧 profile，另一侧应用重启一次后即可配对。也可在 **设置 → 插件同步** 点“自动安装到对端”。双方心跳出现后点击“检查差异”。

## 使用

1. **先预览**：选择方向，点“检查差异”。预览不会改任何 profile。
2. **看风险**：`local-path`（本地路径）、`mutable-git`、`removal`、`from-desktop`、冲突等都会标明。冲突行点击“以 Web 为准/以 Desktop 为准”，再点“按裁决重新生成计划”。
3. **勾选并同步**：默认勾选安全的新增/升级/启停；删除和从 Desktop 推到 Web 默认不勾选。点击“同步选中”。本地任务同步执行，远端任务经持久队列由对端执行。
4. **看结果**：成功后自动更新基线并清除回声；失败时任务显示 `rolled-back` 或 `needs-manual-repair`，并保留日志与备份。成功批次可点“回滚上次”。

### 第一次建议同步什么

- 首次只勾选你确实希望在两边都存在的插件，例如官方 Claude Code / Codex 子智能体、`dshmarket`、`dsh-deja` 等通用插件。
- 把桌面专属（语音、桌面壳增强、远程控制等）加入 `desktopOnly`，把只应在 Web 使用的加入 `webOnly`。
- 确认基线后再考虑开启 `autoSync`；若要自动同步新安装的插件，还需显式开启 `autoShareNew`。
- 不要盲目一键全选 Desktop → Web；Desktop 可能有依赖本地桌面环境的插件。

## 策略字段

`$DSH_HOME/plugin-sync/policy.json`，也可在设置页改布尔开关，或通过 Host API `POST /api/dsh-profile-bridge/policy` 提交 `{ "patch": { ... } }`。

| 字段 | 默认 | 说明 |
|---|---|---|
| `autoSync` | `false` | 自动处理已允许共享包的安全新增/升级/启停 |
| `autoShareNew` | `false` | 允许自动共享未显式列出的新插件；谨慎 |
| `syncEnablement` | `false` | 同步启用/停用状态 |
| `allowDowngrade` | `false` | 单向同步时是否允许目标降级；双向始终高版本胜出 |
| `allowPathSources` | `false` | 允许显式同步 `link:`/`file:`/本地绝对路径包 |
| `allowMutableGit` | `false` | 允许分支/tag 等可变 git 来源 |
| `removeMode` | `confirm` | `confirm`：删除进入预览需确认；`never`：禁止删除传播 |
| `shared` | `[]` | 显式允许自动同步的包名 |
| `desktopOnly` / `webOnly` | `[]` | 只留在对应一侧，不参与同步 |
| `excluded` | `[]` | 完全忽略 |
| `protected` | `[]` | 额外保护，不自动更新/删除/停用 |

## 数据与安全

- 共享目录默认 `$DSH_HOME/plugin-sync/`，可用环境变量 `DSH_PLUGIN_SYNC_DIR` 或插件配置 `rootDir` 覆盖（两侧必须指向同一目录）。
- 只同步插件包元组 `{name, version, source, enabled}`。**不同步** `cordis.patch.yml` 插件配置、API Key、凭据、会话、工作区、缓存、日志。
- 包名/spec/ID 严格校验；日志和状态中的 URL 去除用户名密码与查询串。
- 所有 JSON 原子写入；coordinator/policy 锁带过期接管；损坏状态拒绝覆盖。
- Host API 使用 DSH `connection.fetch.register`，继承宿主登录/同源认证；请求体上限 256 KiB；不开放 CORS、不暴露新网络端口。
- 不自动批准 pnpm 安装脚本：遇到 `build-blocked`/`pendingBuilds` 会失败并回滚，需要用户到官方插件页明确批准后重试。

## 已知边界

- 不是实时双向镜像：默认手动预览确认；自动模式也只处理安全动作。
- 只同步插件依赖与启停，不同步插件内部配置、数据或 `dsh.profile.bundles` 的精确顺序（由官方安装器决定）。
- 两侧都必须安装本插件且版本相同；首次安装 Desktop 侧需由桌面应用完成。
- 分布式批次不是数据库事务：先执行本地侧，再派发对端；对端失败会回滚本地已成功的本批操作，极端崩溃可能留下 `needs-manual-repair` 并保留备份。
- 更新以语义版本比较；非 semver 版本列为冲突。npm 包更新优先用官方 `updateBundle`，git/tarball/路径包走卸载再安装并带恢复。
- 仅面向官方 DSH 0.3.0-rc.x 的 `web` 与 `desktop` profile；未在 macOS/Linux 桌面实机验证，核心逻辑跨平台。

## 开发与验证

```sh
npm test          # core planner + fake pluginManager durable workflow tests
npm run check     # syntax checks + tests
npm pack          # runs check via prepack
```

测试覆盖：语义版本/预发布、来源分类与拦截、双向新增、高版本胜出、单向降级拦截、删除墓碑与不复活、启停三方合并与冲突裁决、基线、过期计划拒绝、失败逆序回滚、远端失败自回滚、整批显式回滚、离线持久队列、策略版本递增与校验、Desktop argv 身份识别与自动配对幂等性（共 22 项）。

## License

MIT
