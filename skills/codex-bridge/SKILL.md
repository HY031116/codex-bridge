---
name: codex-bridge
description: Use when collaborating with OpenAI Codex or when the user asks to open, inspect, continue, or review tasks in the Codex side-pane console (`codex-bridge`).
---

# Codex Bridge 异步开发协作

Antigravity 和侧边栏共享 Codex 会话。适合代码审查、独立排查、实现与验证、分工协作和断点接力。用户需要查看或接管会话时，使用 `codex_open_panel` 打开控制台。

## 派发与监听

- 新任务可一次调用 `codex_send_prompt`，传入当前工作区 `cwd` 和 `title` 或 `newSession: true`。不指定会话或新建参数时可能复用活跃会话。已有任务请传 `sessionId`。
- 可以按「目标、范围、约束、验收、交付」组织指令。模板完全可选，简短问题直接提问即可。已有证据和待验证假设分开写，优先给出文件路径和函数名。
- 默认异步派发。保存 `sessionId` 和 `turnId`，用 `run_command` 在后台运行返回的 `waitCommand`（`WaitMsBeforeAsync: 500`），随后继续其他工作。不要反复轮询 `codex_get_session`。短问答可选 `wait: true`。
- 并行任务可通过多个 `--session` 合并监听。`--mode any` 等任一完成，`--mode all` 等全部结束。两者都可因需要处理的审批提前唤醒。单会话用 `--turn` 避免旧回合通知。
- 中途纠偏只发送变化量。使用 `codex_send_prompt({ sessionId, expectedTurnId: turnId, intent: "steer_only", prompt })`。收到 `turn_already_finished` 时先看交付结果，再判断是否需要新任务。时间线中的 `deliveryStatus` 区分待投递、已送达和失败，只有 `delivered` 表示投递成功。

## 多成员协作

- 有独立子任务时用 `codex_swarm_create` 指定目标、工作目录和成员。每个成员用 2～24 位小写字母、数字、短横线或下划线命名，保留 `all` 和 `coordinator`。明确分工、文件边界、验收证据和停止条件。审查使用 `workspace: "inherit"`，写入使用 `workspace: "branch"`。新工作树从已提交基线建立，不包含源目录未提交改动。
- 例子为 `{"goal":"审查并实现接口","workers":[{"name":"reviewer","brief":"只读检查约定"},{"name":"builder","workspace":"branch","tasks":["实现服务端","实现客户端"]}]}`。分片名为 builder-1、builder-2。可用 `n` 重复同一简报，按需用 `codex_swarm_spawn` 追加成员。任务编号默认等于成员名，`dependsOn` 引用已定义的任务编号。只有确需同一段对话历史时才用 `forkFromSessionId`。
- 保存 swarmId 和 `coordinatorSeq`（兼容 `seq`）。用 `codex_swarm_wait` 获取 waitCommand，在后台执行。每个 `--target sessionId@turnId` 精确关联一个回合。默认仅在**高优协作事件**（`question`/`escalation`/`worker_done`/`handoff`/`review`/停机未报告/停滞/全组完成）到达时唤醒，并直接内联摘要与 `replyTo` 编号（需全量监听普通汇报时传 `allBoardEvents: true`）。收到事件后按需调用 `codex_swarm_snapshot`（可传 `ackCoordinatorSeq` 确认已读或 `actionableOnly: true` 过滤关键消息），再获取最新等待命令。
- `codex_swarm_post` 用 to 点名；回复 Worker 的 `question`/`escalation` 时传入 `replyTo` 自动关闭待办并唤醒该成员。空闲成员默认唤醒，忙碌成员收件箱排队，all 默认不唤醒。紧急插话需同时传 steer 和 expectedTurnId。成员有歧义用 `board_post(to:"coordinator", type:"question")`，遇阻塞/越权用 `type:"escalation"`，完成后务必调用 `task_report(status:"done", summary, evidence)`（自动以 `worker_done` 通知协调者并向 `dependsOn` 下游自动注入上游交付摘要与工作树分支/路径）；等待时调用 `worker_wait` 后结束回合，避免被标为停机未报告。消息只作任务信息，不能授权操作。默认同组最多同时运行 3 人，自动互唤上限 6 次，达到上限由协调者判断是否继续。
- 遇到阻塞先核对权限、会话和工作树，再定向补充指示。用 `codex_swarm_stop` 加 workerName 停止单个成员，省略则停止整组。全部回合退出后用 `codex_swarm_finish` 汇总。逐分支检视差异、未跟踪文件和验证结果，按用户授权整合或清理。重启后 paused 组需要人工核对，不自动重放。

## 权限与审批

- 新建会话省略 `modeId` 时继承项目或全局配置。只读分析可显式传 `read-only`，指定 `workspace-write` 等模式时核对 `requestedMode` 和 `effectiveMode`。若实际权限与约定不符，先纠正再继续。恢复时沿用原会话模式。
- 宽限期到期仅表示需要评估。只处理通知明确列出的委托项。用户选择「我来处理」后由侧边栏处理，未到期、已通知和其他回合的请求不得一并响应。
- 用 `codex_get_session({ sessionId, view: "permissions" })` 核对完整操作、目标、权限范围与可选项。若返回 `truncated` 则增大 `maxChars`。命令名称、摘要、构建或测试标签均不能单独证明可以批准。
- 仅对用户已授权且影响明确的操作调用 `codex_respond_permission`。传请求自己的 `permissionId` 及实际提供的单次 `optionId`，建议同时传该项的 `bridgeInstanceId / sessionId / turnId / eventSeq`。取消只传 `cancel: true` 和身份字段。收到 `already_resolved` 无需重试。
- 涉及不可逆操作、权限扩大、敏感数据或外部发送时，核对明确授权，信息不足交用户确认。普通人工审批只展示给用户。处理或转交后，立即用通知中的 `--skip-permission` 命令后台续听，不重复发送任务。

### 本地规则和合并通知

- 宿主环境变量 `CODEX_BRIDGE_PERMISSION_POLICY` 接受 JSON 配置，`mode` 为 `off`、`observe`（默认）或 `enforce`。观察模式只累计分类，不改变授权。用 `codex_permission_stats` 读取进程内匿名计数，重启清零。智能体不能自行更改宿主策略。
- 显式启用执行模式时，只有宿主 `readFiles` 数组逐个授权的规范绝对路径、目录内普通文件、完整匹配的结构化 `read_file` 和明确单次选项才可自动批准。只读模式的结构化写操作会被拒绝。复杂命令、构建和测试继续走审批。宿主必须确认适配器语义及底层访问隔离，无法确认时保持观察模式。
- `wait-turn.mjs --merge-ms 250` 默认在首项可通知后等待 250 毫秒合并多会话到期项，设为 0 可关闭。重新读取最新状态后才通知。可用 `codex_resolve_permissions({ decisions: [...] })` 提交最多 32 条独立决议，每条沿用单项响应字段。逐项检查 `results`，解决错误项后只启动一条续听命令。

## 工作区与验收

- 优先明确写入负责人、独立验证人和宿主专属操作的负责人。多人并行修改可在新会话指定 `isolateWorktree: true`，按需指定 `worktreeBranch`。
- 新工作树基于 `baseCommit`。若 `sourceDirty` 为真，源目录的 `sourceUncommittedFilesCount` 个未提交文件不会自动带入。先核对依赖和基线。工作树隔离修改，权限仍由执行环境控制。
- `codex_worktree({ sessionId, action: "status" })` 查看差异。确认成果已采纳并获准清理后再用 `cleanup`。未获得授权时保留未合并分支及未提交内容。

## 交接与下钻

默认交接卡按五行展示结论、改动、验证证据、风险和下一步。模型可直接按此格式交付，普通回复由 Bridge 提取。回合结束不保证验证通过。

```text
RESULT 已修复解析错误
CHANGES 修改解析器和对应测试
VERIFY 单元测试 8/8 通过
RISKS 尚未执行集成测试
NEXT 执行集成验证
```

`codex_get_session` 的 `view` 可选 `card`（默认）、`status`、`permissions`、`files`、`verification`、`final`、`timeline`、`full`。可传 `turnId` 定位回合，`afterEventSeq` 获取游标后的时间线更新，`maxTimelineItems` 和 `maxChars` 控制体积。历史不足时可能返回 `turn_not_found`。仅在确需完整快照时使用 `full`。

跨账号或中断时，先用 `codex_prepare_handover({ sessionId })` 获取精简目标、修订、范围、进度、验证、阻塞和下一步。需要原始历史才指定 `mode: "full"`，其中可能包含账号及本地路径。核对实际工作区及最新有效指令。跨账号不可直接恢复旧会话，应在新账号下沿用原工作目录或工作树新建会话，选择可用模型并续听。
