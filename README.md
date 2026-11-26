# Codex Bridge

Antigravity 与本机 OpenAI Codex（基于 ACP 协议 `@agentclientprotocol/codex-acp`）的双向协作插件。

## 核心特性

1. **Antigravity 直接协同 Codex**
   - 提供 `codex_open_panel`、`codex_list_sessions`、`codex_start_session`、`codex_send_prompt`、`codex_get_session`、`codex_set_config`、`codex_respond_permission`、`codex_cancel`、`codex_rename_session`、`codex_fork_session` 工具。
   - 支持从共享会话中接力对话、独立 Code Review、权限审批回调。
2. **Codex 控制台界面（侧边栏 / 全局视图）**
   - 复刻 Codex 桌面端双栏布局与纯暗色/亮色适配，支持项目目录管理、会话重命名/分叉/删除、模型与推理强度预选、斜杠命令补全与文件直达跳转。
3. **自动对齐当前对话工作区**
   - 通过 `SessionStart` / `PreInvocation` 生命周期钩子同步当前对话目录，新聊天默认指向当前工作区。

## 安装与部署

1. 确保本机已安装 Node.js（>= 20）、`@openai/codex` 与 `@agentclientprotocol/codex-acp`（并完成 `codex login`）。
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
