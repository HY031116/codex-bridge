# Codex Bridge

Antigravity 与本机 OpenAI Codex（基于 ACP 协议 `@agentclientprotocol/codex-acp`）的异步双向协作插件。

## 核心特性

1. **事件驱动异步协同（告别死等）**
   - `codex_send_prompt` 默认采用非阻塞异步派发，配合零 Token 事件监听脚本 `scripts/wait-turn.mjs`（支持多会话 `--mode any|all` Fan-in），在 Codex 完成、遇到安全审批或异常时立即唤醒 Antigravity。
   - 支持运行中途直接通过 `codex_send_prompt` / 侧边栏输入框进行 **Steer 纠偏插话**。
2. **可选 Git Worktree 并行隔离**
   - `codex_start_session(isolateWorktree: true)` 可为 Codex 开辟独立分支与工作目录，避免双写并发冲突；配合 `codex_worktree` 一键检视 diff 状态与清理临时目录。
3. **共享会话工具与结构化交接**
   - 提供 `codex_open_panel`、`codex_list_sessions`、`codex_start_session`、`codex_send_prompt`、`codex_get_session`、`codex_set_config`、`codex_respond_permission`、`codex_cancel`、`codex_rename_session`、`codex_fork_session`、`codex_worktree`。
   - 新建会话默认关闭 Fast mode，同时保留会话内手动切换能力。
4. **Codex 控制台界面（侧边栏 / 全局视图）**
   - 复刻 Codex 桌面端双栏布局与纯暗色/亮色适配，支持工作区对齐、Worktree 分支徽章展示、结构化一键交棒，以及**“完成后自动回传主对话”**开关。

## 安装与部署

1. 确保本机已安装 Node.js（>= 20）、Git、`@openai/codex` 与 `@agentclientprotocol/codex-acp`（并完成 `codex login`）。
2. 克隆到 Antigravity 全局插件目录：

```powershell
git clone <你的仓库地址> "$env:USERPROFILE\.gemini\config\plugins\codex-bridge"
cd "$env:USERPROFILE\.gemini\config\plugins\codex-bridge"
npm install
npm run build:ui
```

3. 重启或刷新 Antigravity 插件列表后即可在侧边栏 `+` 菜单或左侧全局入口打开 **Codex**。

## 开发与测试

```powershell
npm run build:ui
npm test
```
