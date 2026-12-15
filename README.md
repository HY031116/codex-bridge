# Codex Bridge

Antigravity 与本机 OpenAI Codex（基于 ACP 协议 `@agentclientprotocol/codex-acp`）的异步双向协作插件，支持多会话协作、混合 **Codex Swarm** 多 Agent 编排、多账号管理与额度探测、权限审批托管以及侧边栏 MCP App 实时看板。

## 核心特性

1. **事件驱动异步协同与一键派发**
   - `codex_send_prompt` 默认采用非阻塞异步派发，支持传入 `title` 与 `isolateWorktree` 一键新建并派发；配合零 Token 事件监听脚本 `scripts/wait-turn.mjs`（支持多会话 `--mode any|all` Fan-in 与多目标 `--target sessionId@turnId` 绑定），在 Codex 完成、遇到安全审批或异常时立即唤醒 Antigravity。
   - 支持运行中途直接通过 `codex_send_prompt` / 侧边栏输入框进行 **Steer 纠偏插话**，通过 `codex_get_session` 按需读取 8 种精简视图（默认 `summary`、兼容 `compactHandover` 精简交接卡）。
2. **混合 Codex Swarm 多 Agent 协作与看板 UI**
   - 提供 `codex_swarm_create` / `spawn` / `post` / `snapshot` / `wait` / `stop` / `finish` 全套编排工具，支持分片展开（`tasks` / `n`）、`inherit` / `branch` 工作区策略、有界并发槽与任务依赖校验。
   - 内置单进程回环 HTTP MCP 共享消息板（`127.0.0.1`，逐 Worker `x-swarm-token` 身份鉴权），支持 `@mention` 唤醒、严格插话路由、防风暴自动跳数上限与停滞检测；侧边栏插件内直接提供完整 **Swarm 看板**（进度统计、集中审批条、Worker 卡片下钻时间线、实时消息板与 `@目标` 发送栏）。
3. **可选 Git Worktree 并行隔离**
   - `codex_start_session(isolateWorktree: true)` 或 `codex_send_prompt(isolateWorktree: true)` 可为 Codex 开辟独立分支与工作目录，配合 `codex_worktree` 与 Swarm 看板一并检视 diff 状态并按需清理。
4. **多账号管理、额度刷新与断档接力**
   - 内置插件内账号管理弹窗（支持 ChatGPT OAuth / API Key / 从 CC Switch 导入账号、切换、重命名、移除）及模型侧 `codex_list_accounts` / `codex_switch_account`。
   - 支持在隔离 `CODEX_HOME` 下安全刷新当前或全部已保存账号额度而不篡改主登录态，展示各限流窗口剩余百分比与重置时间，切号后默认隔离原账号会话并支持生成结构化交接包 `codex_prepare_handover` 接力续跑。
5. **权限审批策略、批量审批与分级自动同步**
   - 审批支持 `10s` 人工宽限与超时委托防重；提供 `codex_resolve_permissions` 批量原子审批与 `codex_permission_stats` 本地规则引擎统计（默认观察模式 `off` / `observe` / `enforce`）。
   - 插件 UI 支持分级自动轮询同步与切回前台立即刷新，无需手动点击即可看到会话与 Swarm 最新状态。

## 模型侧 MCP 工具清单

- **会话与派发**：`codex_open_panel`、`codex_list_sessions`、`codex_start_session`、`codex_send_prompt`、`codex_get_session`、`codex_set_config`、`codex_cancel`、`codex_rename_session`、`codex_fork_session`、`codex_worktree`、`codex_prepare_handover`
- **审批与策略**：`codex_respond_permission`、`codex_resolve_permissions`、`codex_permission_stats`
- **多账号管理**：`codex_list_accounts`、`codex_switch_account`
- **Swarm 编排**：`codex_swarm_create`、`codex_swarm_spawn`、`codex_swarm_post`、`codex_swarm_snapshot`、`codex_swarm_wait`、`codex_swarm_stop`、`codex_swarm_finish`

## 安装与部署

1. 确保本机已安装 Node.js（>= 20）、Git、`@openai/codex` 与 `@agentclientprotocol/codex-acp`（并完成登录）。
2. 克隆到 Antigravity 全局插件目录：

```powershell
git clone <你的仓库地址> "$env:USERPROFILE\.gemini\config\plugins\codex-bridge"
cd "$env:USERPROFILE\.gemini\config\plugins\codex-bridge"
npm install
npm run build:ui
```

3. 重启或刷新 Antigravity 插件列表后，即可在侧边栏 `+` 菜单或左侧全局入口打开 **Codex**。

## 开发与测试

```powershell
npm run build:ui
npm test
```

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
