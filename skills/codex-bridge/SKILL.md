---
name: codex-bridge
description: Use when collaborating with OpenAI Codex or when the user asks to open, inspect, continue, or review tasks in the Codex side-pane console (`codex-bridge`).
---

# Codex Bridge 现代异步协作规范

`codex-bridge` 基于 ACP（Agent Client Protocol）向 Antigravity 与侧边栏 UI 暴露共享 Codex 会话池，支持**事件驱动异步唤醒**、**多任务并行（Fan-out / Fan-in）**、**Git Worktree 目录隔离**以及**中途纠偏（Steer）**。

## 何时使用

- 用户要求让 Codex 协助代码审查、独立排查、并行写测试/重构，或接续侧边栏中已有的 Codex 会话。
- 用户要求打开 Codex 控制台（`codex_open_panel`）。

## 核心协作工作流

### 1. 默认异步事件驱动流（省往返、不原地干等）
- **一键新建并派发中长任务**：直接调用 `codex_send_prompt`（可同时传 `cwd`、`title`、`isolateWorktree`、`modeId: "read-only"` 等参数，无需先调一次 `codex_start_session` 再发 prompt，直接省掉一轮模型往返！），默认 `wait: false` 秒级返回 `sessionId`、`turnId` 与 `waitCommand`。
- **挂起零 Token 唤醒**：立刻用 `run_command`（设置 `WaitMsBeforeAsync: 500`）在后台运行工具返回的 `waitCommand`：
  - 然后你**可以立刻继续推进自己的工作**（或告知用户已派发任务并等待通知），**严禁循环轮询 `codex_get_session`**。
  - 当 Codex **完成**、**卡在安全审批**或**发生异常**时，后台进程会立刻退出并输出结构化交接摘要，系统会自动唤醒你。
- **快问例外**：只有明确几秒内即可完成的纯咨询/极小问题，才传 `wait: true` 同步等待。

### 2. 多任务并行（Fan-out / Fan-in）
- 可以同时创建并派发多个独立 Codex 会话（例如一个 `read-only` 审查安全，一个隔离 worktree 补写测试）。
- 将多个 `--session` 合并到一次 `wait-turn.mjs` 调用中：
  - `--mode any`：任一会话完成或触发审批即刻唤醒（适合流水线接力）；
  - `--mode all`：任一会话触发审批立即唤醒，否则等所有会话全部完成后汇总返回。

### 3. 读写分离、默认权限与 Git Worktree 隔离（防并发冲突）
- **默认沿用自动执行（`agent`）**：写入类任务直接调用 `codex_send_prompt`（或 `codex_start_session`）时**不要传 `modeId: "workspace-write"`**（保持省略即可自动沿用插件设置的 `agent` 自动安全审查模式；除非用户明确要求每步确认才使用 `workspace-write`）。
- **只读审查/分析**：传入 `modeId: "read-only"`，与主 Agent 零冲突并行工作。
- **双写并发（避免互相覆盖代码）**：当主 Agent 也要修改当前仓库时，直接在 `codex_send_prompt`（或 `codex_start_session`）中传入 `isolateWorktree: true`（可选 `worktreeBranch`、`title`），为 Codex 自动开辟独立的临时 Git Worktree 分支。
- **验收与清理**：Codex 完成后，调用 `codex_worktree(sessionId, action: "status")` 检视 diff 与提交；合并或采纳完毕后，调用 `codex_worktree(sessionId, action: "cleanup", deleteBranch: true)` 释放临时目录。

### 4. 中途纠偏（Steer）、审批超时委托与不断线机制
- **中途纠偏**：任务进行中若发现方向需要微调，直接对同一个 `sessionId` 再次调用 `codex_send_prompt`，底层会自动走 `_session/steering` 注入引导，无需中断重启。
- **审批超时委托（默认 10s 用户宽限期）**：当收到 `[Codex 审批超时委托]` 时，说明用户在 10 秒内未手动处理，请按操作风险等级代理审批：
  - **常规安全开发操作**（读写工作区文件、编译、跑测试、只读查询等）：直接调用 `codex_respond_permission` 批准放行（优先 `allow_once`），并立刻后台挂起 `wait-turn.mjs` 继续监听任务完成；
  - **高危不可逆操作**（删除目录/数据、`git reset --hard` / 强推、访问敏感凭据、向外部未知地址发送数据等）：**严禁私自批准**，向用户清晰告警说明风险，并立刻用 `run_command`（`WaitMsBeforeAsync: 500`）启动通知里附带的 `--skip-permission` 续听命令等用户拍板。
- **普通 `waiting_permission` 不断线**：若用户主动点击“我来处理”或关闭了超时委托，收到普通 `waiting_permission` 唤醒时请展示 `permissionId`、`toolCall` 与可选项，并立刻启动 `--skip-permission` 续听命令，等用户自己点放行或回复确认。
- **职责分工（减少审批打断）**：让 Codex 专注读写工作区文件与本地分析；涉及宿主专属 MCP（如 UE 编辑器控制、PIE 与截图验收）时优先由 Antigravity 原生调用，避免让 Codex 在终端拼 `curl`/`Invoke-WebRequest` 反复触发命令审批。

### 5. 工作区对齐与结构化交接
- 调用 `codex_open_panel`、`codex_start_session` 或 `codex_send_prompt` 时务必传入当前对话的工作区 `cwd`。
- 向用户汇报结果时，优先提炼结论、改动文件与验证状态，并附上 `sessionId` 方便用户在侧边栏随时接管。

### 6. 跨账号与断点接力（Antigravity 主管续跑）
- **侧边栏默认随账号切换**：切换 Codex 账号并重连后，侧边栏默认仅展示当前账号的会话；开启「显示其他账号」可查看旧账号未完成任务，但**禁止在新账号下对旧账号 `sessionId` 直接续跑**（Codex 底层带有 `account_scoped` 绑定）。
- **由 Antigravity 主管接力**：当收到 `[Codex 跨账号接力请求]` 或原 Codex 任务因额度耗尽（`usage limit`）/切号中断时：
  1. 调用 `codex_prepare_handover({ sessionId })` 从原会话时间线与本地 rollout 文件提取**原始任务目标、已完成进度、改动文件、worktree 与中断原因**；
  2. 核对当前工作区或 git 状态，避免重复执行已完成步骤；
  3. 在当前新账号下调用 `codex_start_session`（沿用原 `cwd` 或 worktree 路径，并选用新账号支持的有效模型）+ `codex_send_prompt` 下发精炼的续跑任务书，并挂起 `wait-turn.mjs` 后台监听。
