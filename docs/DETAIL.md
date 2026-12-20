# 插件双向同步 · dsh-profile-bridge

在官方 DSH Web 与 Desktop 两个 profile 之间双向同步已安装插件。两侧各安装一份本插件；每个实例只通过本机官方 `pluginManager` 修改自己的 profile，经 `$DSH_HOME/plugin-sync/` 的不可变持久任务队列协作。

## 功能

- 差异预览：插件名、两侧版本、来源类型、启停状态、建议动作与风险。
- 方向：双向、仅 Web → Desktop、仅 Desktop → Web。
- 安全策略：高语义版本胜出且不降级；双方分歧进入冲突，需显式选择以哪侧为准；删除只针对上次已同步基线并需确认。
- 可选同步启停状态；可选自动同步显式 `shared` 包的安全变更（默认关闭）。
- 逐项勾选、持久离线队列、过期计划拒绝、执行前清单备份、失败逆序回滚、整批回滚。
- 保护本插件自身、DSH 核心与管理器；支持 `desktopOnly`、`webOnly`、`excluded`、`protected`、`shared`。
- 本地路径包、可变 git 引用默认拦截；不自动批准安装脚本。
- 设置 → 插件同步；Agent 工具 `profile_sync_*`；只读 CLI `dsh-profile-bridge status|doctor`。

## 安装与使用

1. Web 与 Desktop 各安装同版本 `dsh-profile-bridge`，Desktop 安装后重启一次。
2. 打开设置 → 插件同步，等待两侧显示在线。
3. 选择方向，点击“检查差异”；确认风险与勾选后点击“同步选中”。
4. 冲突项先选“以 Web 为准/以 Desktop 为准”，再重新生成计划。

## 边界

只同步插件依赖元组和启停状态，不同步插件配置、凭据、会话或插件数据；不是实时文件镜像。默认关闭自动同步，自动模式只处理已允许共享包的安全新增/升级/启停，永不自动删除或降级。完整说明、安全模型与已知限制见仓库 README。
