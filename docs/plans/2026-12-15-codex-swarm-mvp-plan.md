# Codex Swarm MVP Implementation Plan

> **For Claude / Antigravity / Codex:** 按本计划逐任务 TDD 推进，全部新增与修改代码使用中文注释，每步验证通过后再进入下一阶段。

**Goal:** 在 `codex-bridge` 中落地完整的混合 Swarm MVP（Swarm 注册表、本机 Loopback HTTP Board MCP 互通路由、逐 Worker 精确等待与原生 Subagent 可观测性、侧栏完整 Swarm 看板 UI，以及三 Worker 协作闭环测试）。

**Architecture:** `CodexAcpBridge` 作为唯一运行时状态机维护多个共享 Session；`SwarmManager` 管理 Swarm/Worker/Task/Board 持久化与唤醒路由；`SwarmBoardMcpServer` 通过 `127.0.0.1` + `x-swarm-token` 请求头向受控 Codex Worker 注入受限 Board 工具；主 `codex-bridge` MCP Server 暴露协调者工具与 UI 聚合工具。

**Tech Stack:** Node.js (ESM), `@agentclientprotocol/sdk`, `@modelcontextprotocol/sdk` (`StreamableHTTPServerTransport`), 原生 ESBuild 打包单页 Webview UI (`ui/src/main.js`, `ui/src/app.html`)。

---

### Task 1: 加固 ACP 底层能力与精准多会话等待 (`server/acp-client.mjs`, `scripts/wait-turn.mjs`)

**Files:**
- Modify: `server/acp-client.mjs` (`initialize`, `_handleSessionUpdate`, `startSession`, `resumeSession`, `forkSession`, `steerSession`)
- Modify: `scripts/wait-turn.mjs` (支持 `--target sessionId@turnId` 逐会话绑定校验)
- Test: `test/acp-client.test.mjs`, `test/wait-turn.test.mjs`

**Steps:**
1. 先在 `test/wait-turn.test.mjs` 新增“多会话 `--target sessA@turnA --target sessB@turnB` 过滤掉 sessB 旧回合 residual completed 事件”的失败测试；在 `test/acp-client.test.mjs` 新增“创建会话透传自定义 `mcpServers`、声明 `clientCapabilities.subagents` 并接收 `subagent_update`/`session_message`、严格 Steer 携带 `idleBehavior: 'promptRequired'`”的测试。
2. 在 `scripts/wait-turn.mjs` 解析 `--target` 参数（保持 `--session` + `--turn` 兼容），每个目标独立匹配 `expectedTurnId`。
3. 在 `server/acp-client.mjs`：
   - `initialize` 添加 `subagents: {}`（或适配器协商兼容写法，失败时降级重试不阻断连接）；
   - `_handleSessionUpdate` 识别 `subagent_update` / `session_message` / `session_message_chunk` 写入 session `subagents` 与时间线；
   - `startSession` / `_ensureAcpSessionLoaded` / `forkSession` 接受 `mcpServers` 选项（默认 `[]`）；
   - `steerSession` 支持传入 `strictIdle: true` 时在 `_meta.steering` 中附带 `idleBehavior: "promptRequired"`。
4. 运行 `node --test test/acp-client.test.mjs test/wait-turn.test.mjs` 确认全部通过。

---

### Task 2: 实现 Swarm 状态机、共享消息板与唤醒路由器 (`server/swarm-manager.mjs`)

**Files:**
- Create: `server/swarm-manager.mjs`
- Test: `test/swarm-manager.test.mjs`

**Steps:**
1. 先编写 `test/swarm-manager.test.mjs` 覆盖：
   - 创建 Swarm 与批量/分片（`tasks` / `n`）展开命名 Worker；
   - `board.jsonl` 追加写与唯一递增 `seq`；
   - 定向路由状态机：接收者 `waiting` 自动调用唤醒回调进入 `working`；接收者 `working` 消息入未读队列（显式紧急标记时走安全 `steer`）；接收者 `killed` 拒绝投递；
   - 防风暴限制：超过 `maxAutoHops` 暂停自动互相唤醒并记录系统提示，广播 `all` 默认 `wake=false`；
   - 并发上限排队调度与本地确定性 Monitor 检查（全员闲置完成汇总 / 循环等待死锁提示）。
2. 实现 `SwarmManager` 类：
   - 持久化目录 `${dataDir}/swarms/<swarmId>/`（`swarm.json`, `workers.json`, `tasks.json`, `board.jsonl`, `cursors.json`）；
   - 串行写队列避免 JSONL 交错覆盖；
   - 与 `CodexAcpBridge` 解耦的回调注入（`onWakeWorker`, `onSteerWorker`, `onEmitSwarmEvent`），方便纯单测与集成。
3. 运行 `node --test test/swarm-manager.test.mjs` 验证通过。

---

### Task 3: 实现内置 Loopback Streamable HTTP Board MCP 服务 (`server/swarm-board-mcp.mjs`)

**Files:**
- Create: `server/swarm-board-mcp.mjs`
- Test: `test/swarm-board-mcp.test.mjs`

**Steps:**
1. 先编写 `test/swarm-board-mcp.test.mjs`：启动随机端口 HTTP 服务，验证无效/伪造 `x-swarm-token` 返回 401/403，合法 Worker Token 可通过 MCP Client 调用 `board_post` / `board_read` / `board_ack` / `task_report` / `worker_wait`，且 `from` 强制由 Token 对应的 Worker 身份填充、无法冒充其他 Worker 或 Coordinator。
2. 实现 `SwarmBoardMcpServer`（使用 Node `http.createServer` 仅监听 `127.0.0.1:0` + `@modelcontextprotocol/sdk/server/streamableHttp.js` + `AsyncLocalStorage` 或按请求上下文绑定已认证 `{ swarmId, workerName }` 身份），并在 `Bridge.close()` 时优雅关闭所有 HTTP socket。
3. 运行 `node --test test/swarm-board-mcp.test.mjs` 验证通过。

---

### Task 4: 集成主 MCP 工具、Worktree 联动与 Skill 文档 (`server/index.mjs`, `server/acp-client.mjs`, `skills/codex-bridge/SKILL.md`)

**Files:**
- Modify: `server/acp-client.mjs`（挂载 `swarmManager` 与 `boardMcpServer`、自动同步回合完成/权限/错误状态回 `swarmManager`）
- Modify: `server/index.mjs`（注册 `codex_swarm_create`, `codex_swarm_spawn`, `codex_swarm_post`, `codex_swarm_snapshot`, `codex_swarm_wait`, `codex_swarm_stop`, `codex_swarm_finish`, `codex_app_swarm`；`codex_app_snapshot` 附带轻量化 `swarms` 摘要列表）
- Modify: `skills/codex-bridge/SKILL.md`
- Test: `test/mcp-server.test.mjs`（含完整三 Worker 内存协作闭环测试）

**Steps:**
1. 在 `test/mcp-server.test.mjs` 新增集成测试：通过 MCP 调用 `codex_swarm_create` 同时派发 `reviewer`（`inherit`）、`builder-1`（`branch`）、`builder-2`（`branch`）；模拟 `reviewer` 调用 `board_post` 唤醒已完成的 `builder-1`；验证增量 `codex_swarm_snapshot`、`codex_swarm_wait`、`codex_swarm_finish` 与 `codex_app_swarm`。
2. 在 `server/acp-client.mjs` 和 `server/index.mjs` 完成工具注册与事件联动。
3. 运行 `npm test` 确认全部后端测试通过。

---

### Task 5: 构建插件面板完整 Swarm 看板 (`ui/src/app.html`, `ui/src/main.js`)

**Files:**
- Modify: `ui/src/app.html`
- Modify: `ui/src/main.js`
- Output: `ui/dist/app.html`（经 `npm run build:ui` 生成）

**Steps:**
1. 在左侧边栏新增「Swarm 协作组」分组展示活动/历史 Swarm 及 Worker 数量（与已有签名防重绘机制集成，不影响单会话浏览）。
2. 新增主界面 Swarm 看板视图（`state.activeSwarmId` 激活且非查看单个 Worker 详情时显示）：
   - 顶栏：Swarm 标题/目标、任务进度统计、「结束 Swarm」「汇总回传 Antigravity」「返回普通模式」按钮；
   - 左栏 Worker 卡片树：状态灯、`workspace` 分支标签、修改文件数、单 Worker 停止按钮；点击某 Worker 进入单会话 Timeline 视图并在顶部展示「← 返回 Swarm 看板」条；
   - 主区上部：可折叠任务进度条与集中权限审批条（复用现有一键批准/拒绝/托管逻辑）；
   - 主区中部：实时 Message Board 消息板流（展示 `from → to`、消息类型徽章、投递状态与未读/最新定位）；
   - 底部：选择发送目标（`@worker` / `all`）的插话/派发输入栏 + 各隔离 Worktree 差异摘要与清理入口。
3. 将 `codex_app_swarm` 接入现有 `schedulePolling()` 分级自动同步，确保 300ms/1s 自动刷新无抖动。
4. 运行 `npm run build:ui` 并做静态检查。

---

### Task 6: 综合回归验证与中文 Git 提交

**Steps:**
1. 运行 `npm run build:ui` 和全量 `npm test`，确保 0 失败、0 跳过；
2. 用真实的非阻塞 MCP 流程验证本仓库只读三 Worker 冒烟或完整端到端状态检查（如适用）；
3. `git diff --check` 验证无格式问题，提交中文描述 commit 并推送 `origin/main`。
