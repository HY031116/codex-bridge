# Codex Swarm MVP 设计文档

> 日期：2026-12-15
> 范围：基于现有 `codex-bridge` 实现混合 Swarm（Antigravity 作为 Coordinator + Bridge 共享消息板与状态编排 + 多 Codex Worker 并发协作 + 侧栏完整 Swarm 看板）

## 一、核心目标与边界

1. **核心目标**：一次创建并派发多个命名 Codex Worker（如 `@reviewer`、`@builder-1`、`@builder-2`），支持共用只读目录（`inherit`）与独立 Git Worktree 分支（`branch`），Worker 之间能通过共享 Message Board 互相 `@点名`、唤醒睡眠中的同伴、报告任务进度，并在插件面板中切换到专门的 Swarm 看板直观监控与人工干预。
2. **明确约束（MVP 阶段）**：
   - 同账号并发复用：所有 Worker 共用当前活跃 Codex 账号与共享 ACP 连接（跨账号并行 Runtime 池留到下一阶段）。
   - 默认保守限流与防风暴：默认单 Swarm 活跃并发 Worker 上限为 `3`（可配）、单任务自动互访往返上限为 `6` 轮，广播（`all`）默认不唤醒睡眠中的 Worker。
   - 不暴力合并：Worktree 分支修改在结束后统一展示差异与文件数，由协调者/用户检视后再手动合并或清理。

## 二、总体架构

```text
Antigravity (Coordinator) / 插件 UI (Swarm 看板)
          │                                 │
          └────── 主 MCP Server (stdio) ────┘
                         │
            SwarmManager + Local Monitor
            ├── Registry & Task DAG (swarm.json / workers.json / tasks.json)
            ├── Message Board & Router (board.jsonl / cursors.json)
            ├── Worktree Manager (复用现有 server/worktree.mjs)
            ├── Watch / Wait-Turn (逐 Worker 绑定 turnId)
            │
            ├── Loopback Streamable HTTP Board MCP (127.0.0.1, x-swarm-token 鉴权)
            │      ▲                     ▲                     ▲
            │      │ (只读最小工具集)     │                     │
            └─── 共享 ACP 连接 ──────────┴─────────────────────┘
                   ├── Session 1 (@reviewer, inherit)
                   ├── Session 2 (@builder-1, branch)
                   └── Session 3 (@builder-2, branch)
```

### 为什么选 Loopback HTTP MCP 注入 Worker？
- 本机 `@agentclientprotocol/codex-acp`（2.13.0）在 `session/new` / `session/fork` 时支持传入 `http` 类型 MCP Server 与自定义 `http_headers`；本机 `@modelcontextprotocol/sdk` 内置 `StreamableHTTPServerTransport`。
- Bridge 仅需在单个进程内监听 `127.0.0.1` 随机端口，为每个 Worker 签发唯一不可伪造的 `x-swarm-token` 请求头：
  1. 发送者 `from` 由服务端依据 Token 确定，模型无法伪造他人身份；
  2. 所有消息与任务状态经单一 Bridge 序列化入库（`board.jsonl`），杜绝 Windows 下多进程文件锁竞争；
  3. Worker 调用 `board_post` 后，Bridge 可在内存级立刻将消息路由到目标会话（休眠则 `sendPrompt` 唤醒，工作中则入队或安全 `steer`）。

## 三、核心数据结构（存储于 `${DATA_DIR}/swarms/<swarmId>/`）

1. **Swarm (`swarm.json`)**：`swarmId`, `title`, `goal`, `cwd`, `status`（`active | paused | completed | stopped`）, `maxConcurrent`（默认 3）, `maxAutoHops`（默认 6）, `hopCount`, `seq`, `createdAt`, `updatedAt`。
2. **Worker (`workers.json`)**：`name`（小写字母/数字/`-`/`_`，2~24 位）, `role`, `token`（仅内存与服务端内部使用，对外快照脱敏）, `sessionId`, `activeTurnId`, `state`（`starting | working | waiting | waiting_permission | blocked | stopped | killed | error`）, `workspaceMode`（`inherit | branch`）, `worktree`（沿用基线信息）, `modelId`, `brief`, `lastReadSeq`, `autoWakeCount`, `lastError`。
3. **Task (`tasks.json`)**：`taskId`, `title`, `owner`, `status`（`pending | in_progress | blocked | done | failed`）, `dependsOn`, `summary`, `updatedAt`。
4. **Board 消息 (`board.jsonl`)**：`seq`, `messageId`, `swarmId`, `from`, `to`（数组）, `type`（`brief | question | review | update | handoff | system`）, `taskId`, `replyTo`, `body`, `wake`（布尔）, `delivery`（`delivered | queued | steered | pending_approval | rejected`）, `createdAt`。

## 四、接口与路由协议

### 1. Worker 侧受限 Board MCP 工具（仅允许持有合法 `x-swarm-token` 的活跃 Worker 调用）
- `board_post({ to, body, type?, taskId?, replyTo?, wake? })`：向指定 Worker / `coordinator` / `all` 发消息并写 Board，触发路由。
- `board_read({ unreadOnly?, limit? })`：读取未读收件箱及近期看板上下文，并推进个人消费游标。
- `board_ack({ upToSeq })`：显式确认已消费消息序号。
- `task_report({ taskId?, status, summary })`：更新所属任务状态（`in_progress | blocked | done | failed`）与结论证据。
- `worker_wait({ summary? })`：声明当前步骤告一段落，方便清理或通知等待中的 Coordinator。

### 2. Coordinator（主 MCP Server）工具
- `codex_swarm_create({ title, goal, cwd?, maxConcurrent?, maxAutoHops?, workers })`：创建 Swarm 并一次性派发多个命名 Worker（支持 `forkFromSessionId` 与 `tasks` 分片语法展开 `<base>-1..k`）。
- `codex_swarm_spawn({ swarmId, workers })`：动态追加或分片扩充 Worker。
- `codex_swarm_post({ swarmId, to, body, wake?, steer?, expectedTurnId? })`：Coordinator 发送定向指示/插话。
- `codex_swarm_snapshot({ swarmId?, sinceSeq?, includeWorkers?, maxChars? })`：按需精简查看 Swarm 状态、任务、增量 Board 消息及工作区变动汇总（无参数时列出 Swarm 列表）。
- `codex_swarm_wait({ swarmId, mode?, timeoutSec?, autoDelegateSec? })`：返回多目标精确绑定命令（配合 `wait-turn.mjs` 逐个校验 `sessionId + turnId`）或同步等待事件。
- `codex_swarm_stop({ swarmId, workerName? })`：停止单个 Worker 或整个 Swarm。
- `codex_swarm_finish({ swarmId })`：收尾 Swarm，产出综合交付卡与各个 Worktree diff 索引（不自动删分支）。
- `codex_app_swarm({ action, ... })`：UI 专用看板聚合与交互接口（切换 Swarm、下钻 Worker、看板直接 `@worker` 发消息、单独/全量停止、清理分支）。

### 3. 前置底座加固
- `server/acp-client.mjs`：`initialize` 声明 `clientCapabilities.subagents` 并接收 `subagent_update` / `session_message` / `session_message_chunk` 存入时间线；`startSession` / `forkSession` / `resumeSession` 支持透传可选 `mcpServers`；`steerSession` 携带 `_meta: { steering: { idleBehavior: "promptRequired" } }` 严格防竞态。
- `scripts/wait-turn.mjs`：支持 `--target <sessionId>@<turnId>`（或 JSON targets）逐会话精确核对回合 ID，兼容旧单/多会话参数。

## 五、UI 完整 Swarm 看板设计

- 侧边栏上部新增「Swarm 协作组」入口，显示活动角标与 Worker 数量；
- 选中某 Swarm 后主视图切换为三段式协作看板：
  1. **顶栏**：标题、目标、任务完成率、`@worker` 数量、停滞告警、「停止 Swarm」「交棒/复制总结给 Antigravity」「退出看板」按钮；
  2. **左侧 Worker 列表**：状态灯、`workspace` 标签（只读/分支）、修改文件数、单独停止按钮；点击卡片可无缝下钻查看该 Worker 独立时间线，并一键返回 Swarm 看板；
  3. **主区域**：顶部可折叠的任务板与集中权限审批条 + 中部实时 Message Board 消息流（高亮 `@mention` 与发件人角色）+ 底部输入条（下拉选择 `@worker` / `all` 发送指令或插话）。

## 六、测试策略

- `test/wait-turn.test.mjs`：多会话各自独立 `turnId` 精确匹配校验；
- `test/swarm-manager.test.mjs`：Swarm 创建、Worker 状态流转、`board_post` 唤醒休眠 Worker / 排队工作中 Worker / 拒绝已停止 Worker、防风暴计数超限截停、`subagent_update` 观测；
- `test/swarm-board-mcp.test.mjs`：Loopback HTTP MCP Token 鉴权（禁止伪造身份）、三 Worker（`@reviewer` + `@builder-1` + `@builder-2`）互通与 Worktree 写隔离端到端内存测试；
- `test/mcp-server.test.mjs`：`codex_swarm_*` 全套主工具与 `codex_app_swarm` UI 聚合工具集成测试。
