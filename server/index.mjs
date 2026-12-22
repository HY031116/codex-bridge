// codex-bridge MCP Server：向 Antigravity 模型与侧边栏 MCP App 同时暴露共享 Codex 会话能力。
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { cardText, clip, sessionView, turnCard } from "./turn-card.mjs";
import { CodexAcpBridge } from "./acp-client.mjs";
import {
  cleanupWorktree,
  createIsolatedWorktree,
  getWorktreeStatus,
} from "./worktree.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, "..");

export const APP_URI = "ui://codex-bridge/app.html";

/**
 * 解析命令行参数中的 --data-dir。
 */
function parseDataDir(argv) {
  for (const arg of argv) {
    if (arg.startsWith("--data-dir=")) {
      return arg.slice("--data-dir=".length);
    }
  }
  return path.join(PLUGIN_ROOT, ".data");
}

/**
 * 读取打包后的单文件侧边栏 HTML（支持 CODEX_BRIDGE_UI_HTML 环境变量覆盖以便快速热迭代）。
 */
async function readUiHtml() {
  const overridePath = process.env.CODEX_BRIDGE_UI_HTML;
  const htmlPath = overridePath || path.join(PLUGIN_ROOT, "ui", "dist", "app.html");
  if (!fs.existsSync(htmlPath)) {
    return `<!doctype html><html><body><p>Codex Bridge UI 尚未构建，请运行 npm run build:ui。</p></body></html>`;
  }
  return fsp.readFile(htmlPath, "utf-8");
}

/**
 * 格式化工具返回，同时提供模型可读的 text 与 App 使用的 structuredContent。
 */
function okResult(summaryText, structuredContent) {
  return {
    content: [{ type: "text", text: summaryText }],
    structuredContent,
  };
}

/**
 * 构造零 Token 异步回合事件等待命令，供主 Agent 通过后台命令在完成或需审批时自动唤醒。
 */
function buildWaitCommand({ dataDir, sessionId, turnId } = {}) {
  const scriptPath = path.join(PLUGIN_ROOT, "scripts", "wait-turn.mjs");
  const resolvedDataDir = dataDir || path.join(PLUGIN_ROOT, ".data");
  const turnArg = turnId ? ` --turn "${turnId}"` : "";
  return `node "${scriptPath}" --data-dir "${resolvedDataDir}" --session "${sessionId}"${turnArg}`;
}

/**
 * 构建 codex-bridge McpServer 实例（便于生产启动与单元测试复用）。
 */
export function createCodexBridgeServer({ bridge, defaultCwd } = {}) {
  const activeBridge = bridge || new CodexAcpBridge({ defaultCwd });
  let lastKnownWorkspaceCwd =
    defaultCwd && path.resolve(defaultCwd) !== PLUGIN_ROOT
      ? path.resolve(defaultCwd)
      : process.env.WORKSPACE_ROOT
        ? path.resolve(process.env.WORKSPACE_ROOT)
        : null;

  const server = new McpServer(
    { name: "codex-bridge", version: "1.0.0" },
    { capabilities: { resources: {}, tools: {} } },
  );

  /**
   * 动态解析当前对话所在的工作目录（优先显式参数 -> MCP roots -> 钩子记录的 workspace-context.json -> 最近项目）。
   */
  async function resolveWorkspaceContext(explicitCwd) {
    if (explicitCwd && path.resolve(explicitCwd) !== PLUGIN_ROOT) {
      lastKnownWorkspaceCwd = path.resolve(explicitCwd);
      if (activeBridge.dataDir) {
        try {
          await fsp.mkdir(activeBridge.dataDir, { recursive: true });
          await fsp.writeFile(
            path.join(activeBridge.dataDir, "workspace-context.json"),
            JSON.stringify(
              {
                workspacePaths: [lastKnownWorkspaceCwd],
                cwd: lastKnownWorkspaceCwd,
                updatedAt: Date.now(),
              },
              null,
              2,
            ),
            "utf-8",
          );
        } catch {
          // 忽略缓存写入失败
        }
      }
    }
    const workspaceRoots = [];
    const pushRoot = (p) => {
      if (!p) return;
      const resolved = path.resolve(p);
      if (resolved === PLUGIN_ROOT) return;
      if (!workspaceRoots.some((x) => x.toLowerCase() === resolved.toLowerCase())) {
        workspaceRoots.push(resolved);
      }
    };

    try {
      if (server.server.getClientCapabilities()?.roots) {
        const res = await server.server.listRoots();
        for (const root of res?.roots || []) {
          if (root?.uri?.startsWith("file://")) {
            pushRoot(fileURLToPath(root.uri));
          }
        }
      }
    } catch {
      // 宿主不支持或未返回 roots 时走回退逻辑
    }

    // 读取 SessionStart / PreInvocation 钩子写入的当前对话工作区上下文
    if (activeBridge.dataDir) {
      try {
        const raw = await fsp.readFile(
          path.join(activeBridge.dataDir, "workspace-context.json"),
          "utf-8",
        );
        const ctx = JSON.parse(raw);
        for (const p of ctx?.workspacePaths || []) pushRoot(p);
        if (ctx?.cwd) pushRoot(ctx.cwd);
      } catch {
        // 尚无钩子记录时继续回退
      }
    }

    if (workspaceRoots.length > 0) {
      lastKnownWorkspaceCwd = workspaceRoots[0];
    }

    let fallbackSessionCwd = null;
    if (!workspaceRoots[0] && !lastKnownWorkspaceCwd) {
      for (const s of activeBridge.sessions.values()) {
        if (s?.cwd && path.resolve(s.cwd) !== PLUGIN_ROOT) {
          fallbackSessionCwd = path.resolve(s.cwd);
          break;
        }
      }
      if (!fallbackSessionCwd) {
        for (const item of activeBridge.persistedIndex.values()) {
          if (item?.cwd && path.resolve(item.cwd) !== PLUGIN_ROOT) {
            fallbackSessionCwd = path.resolve(item.cwd);
            break;
          }
        }
      }
    }

    const resolvedDefault =
      workspaceRoots[0] ||
      lastKnownWorkspaceCwd ||
      (activeBridge.defaultCwd && path.resolve(activeBridge.defaultCwd) !== PLUGIN_ROOT
        ? path.resolve(activeBridge.defaultCwd)
        : null) ||
      fallbackSessionCwd ||
      process.cwd();

    return { defaultCwd: resolvedDefault, workspaceRoots, pluginRoot: PLUGIN_ROOT };
  }

  /**
   * 结合项目偏好、全局默认模式及可选 Git Worktree 隔离创建新的共享 Codex 会话。
   */
  async function createSessionWithDefaults(args = {}, { defaultOriginator = "model" } = {}) {
    const ws = await resolveWorkspaceContext(args.cwd);
    const baseCwd = args.cwd || ws.defaultCwd;
    const prefs = activeBridge.getProjectDefaults(baseCwd);

    let sessionCwd = baseCwd;
    let worktree = null;
    if (args.isolateWorktree === true) {
      worktree = await createIsolatedWorktree({
        repoDir: baseCwd,
        dataDir: activeBridge.dataDir || path.join(PLUGIN_ROOT, ".data"),
        title: args.title,
        branch: args.worktreeBranch,
      });
      sessionCwd = worktree.worktreePath;
    }

    const resolvedOriginator = args.createdBy || args.author || defaultOriginator;
    // 只有省略模式才沿用项目或全局偏好，不根据调用者身份替换显式模式。
    const effectiveRequestedMode = args.modeId ?? prefs.modeId;
    const notifyConversationId =
      args.notifyConversationId ||
      (await activeBridge.coordinatorNotifier?.resolveTargetConversationId?.()) ||
      null;

    return activeBridge.startSession({
      cwd: sessionCwd,
      title: args.title,
      modeId: effectiveRequestedMode,
      modelId: args.modelId ?? prefs.modelId,
      effort: args.effort ?? prefs.effort,
      modelFromDefaults: !args.modelId && Boolean(prefs.modelId),
      effortFromDefaults: !args.effort && Boolean(prefs.effort),
      fastMode: args.fastMode,
      worktree,
      createdBy: resolvedOriginator,
      notifyConversationId,
    });
  }

  // 注册侧边栏 UI 资源
  registerAppResource(
    server,
    "Codex Console",
    APP_URI,
    {
      description: "Interactive Codex console rendered in Antigravity side pane or global view.",
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: await readUiHtml(),
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    }),
  );

  // 1. 打开/刷新侧边栏窗口（同时暴露 aux_pane 与 global 入口）
  registerAppTool(
    server,
    "codex_open_panel",
    {
      title: "Codex",
      description:
        "Open or focus the interactive Codex console in the side pane (or refresh it onto a specific shared session).",
      inputSchema: z.object({
        sessionId: z.string().optional().describe("Optional shared Codex session ID to focus"),
        cwd: z.string().optional().describe("Current conversation workspace directory"),
      }),
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ["model", "app"],
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Codex" },
            { type: "global", title: "Codex" },
          ],
        },
      },
    },
    async ({ sessionId, cwd } = {}) => {
      const ws = await resolveWorkspaceContext(cwd);
      await activeBridge.ensureConnected();
      const [opts, list] = await Promise.all([
        activeBridge.getSessionOptions({
          cwd: ws.defaultCwd,
          forceRefresh: !activeBridge.optionsRefreshedThisRun,
        }),
        activeBridge.listSessions({ includeRemote: true }),
      ]);
      activeBridge.refreshRateLimitsInBackground();
      const targetId = sessionId || list.activeSessionId;
      const snapshot = targetId ? await activeBridge.getSessionSnapshot(targetId, { hydrate: Boolean(sessionId) }) : null;
      const runtimeMeta = activeBridge.getRuntimeMeta();
      const structured = {
        ...ws,
        ...list,
        ...runtimeMeta,
        defaultConfigOptions: opts.configOptions,
        session: snapshot,
      };
      const accountNote = runtimeMeta.authStatus?.label
        ? `（账号：${runtimeMeta.authStatus.label}）`
        : "";
      const summary = snapshot
        ? `已打开 Codex 控制台${accountNote}，当前聚焦会话：${snapshot.title} (${snapshot.sessionId})，状态：${snapshot.status}。`
        : `已打开 Codex 控制台${accountNote}（当前共有 ${list.sessions.length} 个会话，可在面板中直接新建或选择会话）。`;
      return okResult(summary, structured);
    },
  );

  // 2. 列出所有共享会话
  server.registerTool(
    "codex_list_sessions",
    {
      title: "List Codex Sessions",
      description: "List all shared Codex sessions created by either Antigravity or the user sidebar.",
      inputSchema: z.object({}),
    },
    async () => {
      const list = await activeBridge.listSessions({ includeRemote: true });
      const ws = await resolveWorkspaceContext();
      await activeBridge.getAuthStatus();
      const runtimeMeta = activeBridge.getRuntimeMeta();
      const lines = list.sessions.map(
        (s) =>
          `- ${s.sessionId} | ${s.title}${s.isOtherAccount ? " [其他账号]" : ""} | 状态=${s.status} | 模式=${s.currentModeId || "-"} | 模型=${s.currentModelId || "-"} | 待审批=${s.pendingPermissionCount}`,
      );
      const runtimeInfo = [
        runtimeMeta.authStatus?.label ? `当前账号：${runtimeMeta.authStatus.label}` : null,
        runtimeMeta.codexBinaryVersion ? `Codex CLI：${runtimeMeta.codexBinaryVersion}` : null,
      ]
        .filter(Boolean)
        .join(" | ");
      const header = runtimeInfo ? `${runtimeInfo}\n当前默认工作区：${ws.defaultCwd}` : `当前默认工作区：${ws.defaultCwd}`;
      const summary = lines.length
        ? `${header}\n共有 ${lines.length} 个共享 Codex 会话（当前活跃：${list.activeSessionId || "无"}）：\n${lines.join("\n")}`
        : `${header}\n当前暂无共享 Codex 会话，可调用 codex_start_session 创建。`;
      return okResult(summary, { ...ws, ...list, ...runtimeMeta });
    },
  );

  // 3. 创建新的共享会话
  server.registerTool(
    "codex_start_session",
    {
      title: "Start Codex Session",
      description:
        "Create a new shared Codex ACP session visible to both Antigravity and the Codex sidebar.",
      inputSchema: z.object({
        cwd: z.string().optional().describe("Workspace root directory (defaults to current workspace)"),
        title: z.string().optional().describe("Human-friendly session title"),
        modeId: z
          .string()
          .optional()
          .describe(
            "新建会话权限模式。省略时使用项目或全局默认，显式指定时按请求设置。",
          ),
        modelId: z.string().optional().describe("Optional Codex model ID"),
        effort: z.string().optional().describe("Optional reasoning effort, e.g. low, medium, high"),
        fastMode: z
          .boolean()
          .optional()
          .describe("Enable Fast mode for this session (false by default)"),
        isolateWorktree: z
          .boolean()
          .optional()
          .describe("Create an isolated git worktree branch for safe parallel code edits"),
        worktreeBranch: z
          .string()
          .optional()
          .describe("Optional custom branch name when isolateWorktree is true"),
        notifyConversationId: z
          .string()
          .optional()
          .describe("Optional Antigravity conversation ID for proactive wakeup notifications"),
        createdBy: z.enum(["model", "user"]).optional().describe("Originator tag"),
      }),
    },
    async (args = {}) => {
      const snapshot = await createSessionWithDefaults(args, { defaultOriginator: "model" });
      const wtInfo = snapshot.worktree
        ? `，隔离分支：${snapshot.worktree.branch}（${snapshot.worktree.worktreePath}）`
        : "";
      return okResult(
        `已创建 Codex 会话 ${snapshot.sessionId}（标题：${snapshot.title}，目录：${snapshot.cwd}，请求模式：${snapshot.requestedMode || "默认"}，实际模式：${snapshot.effectiveMode || "未知"}${wtInfo}）。`,
        { session: snapshot },
      );
    },
  );

  // 4. 向 Codex 发送任务或对话消息（默认异步派发 + 事件唤醒命令）
  server.registerTool(
    "codex_send_prompt",
    {
      title: "Send Prompt to Codex",
      description:
        "Send a prompt to a shared Codex session, OR create a brand-new session (with optional title / isolateWorktree / modeId) and dispatch in a single call to save a model round-trip. Defaults to non-blocking async dispatch and returns a waitCommand for event-driven wakeup.",
      inputSchema: z.object({
        sessionId: z
          .string()
          .optional()
          .describe("Target existing session ID; omit (optionally with title/isolateWorktree/newSession) to create or use active session"),
        newSession: z
          .boolean()
          .optional()
          .describe("Force creating a brand-new session before dispatching (auto-enabled when title or isolateWorktree is provided without sessionId)"),
        expectedTurnId: z.string().min(1).optional().describe("绑定目标回合，已结束时不创建新回合"),
        intent: z.enum(["auto", "steer_only"]).optional(),
        prompt: z.string().optional().default("").describe("Instruction or question for Codex"),
        images: z
          .array(
            z.object({
              name: z.string().optional(),
              mimeType: z.string().optional(),
              data: z.string().optional(),
              dataUrl: z.string().optional(),
            }),
          )
          .optional()
          .describe("Optional pasted or attached images for Codex"),
        mentions: z
          .array(
            z.object({
              name: z.string().optional(),
              path: z.string().optional(),
              uri: z.string().optional(),
            }),
          )
          .optional()
          .describe("Optional workspace file references sent as ACP resource_link blocks"),
        author: z.enum(["model", "user"]).optional().describe("Who sent this prompt"),
        wait: z
          .boolean()
          .optional()
          .describe(
            "Default false (async dispatch with waitCommand for event-driven wakeup). Set true only for quick synchronous questions.",
          ),
        timeoutMs: z.number().int().positive().optional().describe("Wait timeout in milliseconds when wait=true (default 120000)"),
        cwd: z.string().optional().describe("Working directory if creating a new session"),
        title: z
          .string()
          .optional()
          .describe("Human-friendly title for a newly created session (when omitted, creates a new session if no active one or when newSession/isolateWorktree is true)"),
        modeId: z
          .string()
          .optional()
          .describe("Initial mode if creating a new session (omit to inherit plugin default `agent`)"),
        modelId: z.string().optional().describe("Optional Codex model ID when creating a new session"),
        effort: z.string().optional().describe("Optional reasoning effort when creating a new session"),
        fastMode: z.boolean().optional().describe("Enable Fast mode when creating a new session (false by default)"),
        isolateWorktree: z
          .boolean()
          .optional()
          .describe("Create an isolated git worktree branch and dispatch in one step when sessionId is omitted"),
        worktreeBranch: z
          .string()
          .optional()
          .describe("Optional custom branch name when isolateWorktree is true"),
        notifyConversationId: z
          .string()
          .optional()
          .describe("Optional Antigravity conversation ID for proactive wakeup notifications (auto-detected when omitted)"),
      }),
    },
    async (args) => {
      // 纠偏不隐式选择其他会话或创建隔离工作区。
      if ((args.expectedTurnId || args.intent === "steer_only") && !args.sessionId) {
        throw new Error("绑定回合的引导必须指定 sessionId");
      }
      let targetSessionId = args.sessionId;
      const wantsNewSession =
        !targetSessionId &&
        Boolean(args.newSession === true || args.isolateWorktree === true || args.title);
      if (!targetSessionId) {
        if (!wantsNewSession) {
          const list = await activeBridge.listSessions();
          targetSessionId = list.activeSessionId;
        }
        if (!targetSessionId) {
          const fallbackTitle =
            args.title ||
            (typeof args.prompt === "string" && args.prompt.trim()
              ? args.prompt.trim().slice(0, 28)
              : undefined);
          const created = await createSessionWithDefaults(
            { ...args, title: fallbackTitle },
            { defaultOriginator: "model" },
          );
          targetSessionId = created.sessionId;
        }
      }

      const resolvedNotifyConvId =
        args.notifyConversationId ||
        (await activeBridge.coordinatorNotifier?.resolveTargetConversationId?.()) ||
        null;
      const result = await activeBridge.sendPrompt({
        sessionId: targetSessionId,
        expectedTurnId: args.expectedTurnId,
        intent: args.intent,
        prompt: args.prompt || "",
        images: args.images || [],
        mentions: args.mentions || [],
        author: args.author || "model",
        wait: args.wait ?? false,
        timeoutMs: args.timeoutMs ?? 120000,
        notifyConversationId: resolvedNotifyConvId,
      });

      let summary;
      let payload = result;
      if (result.status === "turn_already_finished") {
        summary = "目标回合已结束，未发送引导或创建新回合。";
      } else if (result.steered) {
        summary = `已向正在运行的会话 ${result.sessionId} 插入引导消息（steer）。`;
      } else if (result.started) {
        const waitCommand = buildWaitCommand({
          dataDir: activeBridge.dataDir || path.join(PLUGIN_ROOT, ".data"),
          sessionId: result.sessionId,
          turnId: result.turnId,
        });
        const coordinatorWake = await activeBridge.coordinatorNotifier?.getStatus?.(resolvedNotifyConvId);
        payload = { ...result, waitCommand, ...(coordinatorWake ? { coordinatorWake } : {}) };
        const wtNote = result.worktree?.branch
          ? `\n隔离分支：${result.worktree.branch}（${result.worktree.worktreePath}）`
          : "";
        const wakeHint =
          coordinatorWake?.mode === "agentapi"
            ? `已启用主动唤醒（agentapi -> ${coordinatorWake.targetConversationId}）；如需兜底监听也可后台执行：`
            : `若需在完成或待审批时自动唤醒，请用 run_command（WaitMsBeforeAsync: 500）后台执行：`;
        summary = [
          `已在后台启动 Codex 回合：会话 ${result.sessionId}（回合 ${result.turnId}）。${wtNote}`,
          wakeHint,
          waitCommand,
          `请求模式 ${result.requestedMode || "默认"}，实际模式 ${result.effectiveMode || "未知"}。纠偏请绑定 expectedTurnId。`,
        ].join("\n");
      } else {
        // 同步快问保留短回复字段，避免将完整时间线和附件再次送入主对话。
        const { recentItems, turnSummary, assistantText, pendingPermissions, ...meta } = result;
        const card = turnCard(turnSummary, "", result.stopReason);
        payload = { ...meta, card, assistantText: clip(assistantText, 600, true),
          pendingPermissionCount: pendingPermissions?.length || 0 };
        summary = result.outcome === "completed" ? cardText(card)
          : "当前状态 " + result.outcome + "，请按需查询 status 或 permissions 视图。";
      }

      return okResult(summary, payload);
    },
  );

  // 5. 查询会话详情与完整消息流
  server.registerTool(
    "codex_get_session",
    {
      title: "Get Codex Session",
      description: "默认返回五行交接卡。按需查询状态、审批、文件、验证、结论、时间线或完整快照。",
      inputSchema: z.object({
        sessionId: z.string().optional(),
        view: z.enum(["card", "status", "permissions", "files", "verification", "final", "timeline", "full"]).default("card"),
        turnId: z.string().optional(),
        afterEventSeq: z.number().int().nonnegative().optional(),
        maxTimelineItems: z.number().int().positive().optional(),
        maxChars: z.number().int().positive().optional().describe("返回字符预算，保留必要身份字段"),
      }),
    },
    async (args) => {
      // 先按回合筛选，再限制条目数，避免最近回合挤掉目标回合。
      const snapshot = await activeBridge.getSessionSnapshot(args.sessionId, { maxTimelineItems: Number.MAX_SAFE_INTEGER });
      if (!snapshot) return okResult("未找到指定会话。", { session: null });
      const session = sessionView(snapshot, args);
      // 文本客户端也能读取精简查询结果，完整快照仍只在结构化字段中返回。
      const detail = session.verification ? [session.verification, session.risks].join("\n")
        : [
            ...(session.modifiedFiles || []),
            ...(session.generatedImages || []).map((i) => i.path || i.name).filter(Boolean),
          ].join("\n") || session.pendingPermissions?.map((p) => p.permissionId).join(", ");
      const text = session.card ? cardText(session.card) : session.assistantText || detail ||
        (session.unchanged ? "无新增事件" : "会话 " + session.sessionId + " · " + session.status + " · " + args.view);
      return okResult(clip(text, args.maxChars ?? 600, true), { session });
    },
  );

  // 6. 切换模型、推理强度或权限模式
  server.registerTool(
    "codex_set_config",
    {
      title: "Configure Codex Session",
      description: "Switch permission/sandbox mode or update a session config option (such as model or reasoning effort).",
      inputSchema: z.object({
        sessionId: z.string().describe("Target session ID"),
        modeId: z.string().optional().describe("New mode ID (e.g. read-only, workspace-write, agent)"),
        configId: z.string().optional().describe("Config option ID (e.g. model, reasoning_effort)"),
        value: z.union([z.string(), z.boolean()]).optional().describe("Config option value"),
      }),
    },
    async (args) => {
      const snapshot = await activeBridge.setConfig(args);
      if (snapshot?.cwd) {
        const defaults = {};
        if (args.configId === "model" && typeof args.value === "string") defaults.modelId = args.value;
        if (args.configId === "reasoning_effort" && typeof args.value === "string") {
          defaults.effort = args.value;
        }
        if (Object.keys(defaults).length > 0) {
          await activeBridge.manageProject({
            action: "set_defaults",
            cwd: snapshot.cwd,
            defaults,
          });
        }
      }
      return okResult(
        `已更新会话 ${snapshot.sessionId} 配置（模式：${snapshot.modes?.currentModeId || "-"}，模型：${snapshot.models?.currentModelId || "-"}）。`,
        { session: snapshot },
      );
    },
  );

  // 单项和批量响应共享参数约束，禁止批量输入偷偷省略未知字段。
  const permissionDecision = z.object({
    permissionId: z.string().min(1),
    sessionId: z.string().optional(),
    bridgeInstanceId: z.string().optional(),
    turnId: z.string().optional(),
    eventSeq: z.number().int().positive().optional(),
    optionId: z.string().optional().describe("本次请求提供的选项标识"),
    cancel: z.boolean().optional().describe("取消时不同时提供选项"),
    reason: z.string().max(600).optional().describe("拒绝或取消时附带的引导说明，将回喂给 Codex 以便其换方案继续"),
  }).strict();

  // 7. 响应安全审批请求
  server.registerTool(
    "codex_respond_permission",
    {
      title: "Respond to Codex Permission",
      description: "Approve or reject a pending Codex permission request by permissionId and optionId.",
      inputSchema: permissionDecision,
    },
    async (args) => {
      const res = await activeBridge.respondPermission(args);
      return okResult(
        res.outcome === "already_resolved" ? "审批已处理或已结束。"
          : res.outcome === "cancelled"
          ? `已取消审批请求 ${res.permissionId}。`
          : `已审批请求 ${res.permissionId}，选择选项：${res.optionId}。`,
        res,
      );
    },
  );

  // 每项独立返回结果，已解决、人工接管或参数错误均不影响同批的其他请求。
  server.registerTool("codex_resolve_permissions", {
    title: "批量响应审批",
    description: "逐条提交已核准的决议，不同请求互不影响。返回结果按输入顺序排列。",
    inputSchema: z.object({ decisions: z.array(permissionDecision).min(1).max(32) }),
  }, async ({ decisions }) => {
    const results = await Promise.all(decisions.map(async (decision) => {
      try {
        return await activeBridge.respondPermission(decision);
      } catch (err) {
        return { permissionId: decision.permissionId, outcome: "error", error: err.message };
      }
    }));
    const resolved = results.filter((r) => ["selected", "cancelled"].includes(r.outcome)).length;
    return okResult(`已处理 ${resolved}/${results.length} 项，请核对逐项结果并续听。`, { resolved, results });
  });

  server.registerTool("codex_permission_stats", {
    title: "本地审批统计",
    description: "查询本进程的审批策略模式和匿名分类计数。",
    inputSchema: z.object({}),
  }, async () => {
    const stats = activeBridge.permissionPolicy.snapshot();
    return okResult(JSON.stringify(stats), stats);
  });

  // 8. 取消正在执行的 Codex 回合
  server.registerTool(
    "codex_cancel",
    {
      title: "Cancel Codex Turn",
      description: "Cancel the currently running turn in a Codex session.",
      inputSchema: z.object({
        sessionId: z.string().describe("Target session ID"),
      }),
    },
    async ({ sessionId }) => {
      const res = await activeBridge.cancelTurn(sessionId);
      return okResult(`已发送取消信号给会话 ${sessionId}。`, res);
    },
  );

  // 8.5 重命名会话
  server.registerTool(
    "codex_rename_session",
    {
      title: "Rename Codex Session",
      description: "Rename a shared Codex session title.",
      inputSchema: z.object({
        sessionId: z.string().describe("Target session ID"),
        title: z.string().min(1).describe("New session title"),
      }),
    },
    async (args) => {
      const res = await activeBridge.renameSession(args);
      return okResult(`已将会话 ${res.sessionId} 重命名为「${res.title}」。`, res);
    },
  );

  // 8.6 分叉会话
  server.registerTool(
    "codex_fork_session",
    {
      title: "Fork Codex Session",
      description: "Fork a new Codex session branch from an existing session.",
      inputSchema: z.object({
        sessionId: z.string().describe("Source session ID"),
        cwd: z.string().optional(),
        title: z.string().optional(),
      }),
    },
    async (args) => {
      const snapshot = await activeBridge.forkSession(args);
      return okResult(`已从会话 ${args.sessionId} 分叉创建新会话 ${snapshot.sessionId}。`, {
        session: snapshot,
      });
    },
  );

  // 8.7 检视或清理会话关联的隔离 Git Worktree
  server.registerTool(
    "codex_worktree",
    {
      title: "Manage Codex Worktree",
      description: "Inspect git status/diff or clean up an isolated git worktree attached to a Codex session.",
      inputSchema: z.object({
        sessionId: z.string().describe("Target session ID"),
        action: z.enum(["status", "cleanup"]).describe("Inspect worktree changes or clean up worktree"),
        deleteBranch: z.boolean().optional().describe("When action=cleanup, also delete the temporary branch"),
        force: z.boolean().optional().describe("Force removal of worktree or unmerged branch"),
      }),
    },
    async ({ sessionId, action, deleteBranch = false, force = false }) => {
      const snapshot = await activeBridge.getSessionSnapshot(sessionId);
      if (!snapshot) {
        return okResult(`未找到会话 ${sessionId}。`, { ok: false, error: "session_not_found" });
      }
      if (!snapshot.worktree) {
        return okResult(`会话 ${sessionId} 未使用隔离 Worktree。`, {
          ok: false,
          error: "no_worktree",
        });
      }

      if (action === "status") {
        const status = await getWorktreeStatus(snapshot.worktree);
        const lines = [
          `会话 ${sessionId} 的隔离 Worktree 状态：`,
          `分支：${status.branch}（基线：${status.baseRef || "-"}）| 目录：${status.worktreePath} | 存在：${status.exists ? "是" : "否"}`,
          status.baseCommit ? `创建提交 ${status.baseCommit}，源目录未提交文件 ${status.sourceUncommittedFilesCount} 个` : null,
          status.statusShort ? `未提交改动：\n${status.statusShort}` : "未提交改动：无",
          status.workingDiffStat ? `工作区 Diff：\n${status.workingDiffStat}` : null,
          status.commitsAhead ? `新增提交：\n${status.commitsAhead}` : null,
          status.branchDiffStat ? `相对基线 Diff：\n${status.branchDiffStat}` : null,
        ]
          .filter(Boolean)
          .join("\n");
        return okResult(lines, { ok: true, status });
      }

      const cleaned = await cleanupWorktree({
        ...snapshot.worktree,
        deleteBranch,
        force,
      });
      const liveSession = activeBridge.sessions.get(sessionId);
      if (liveSession?.worktree) {
        liveSession.worktree.cleanedAt = Date.now();
      }
      const persisted = activeBridge.persistedIndex.get(sessionId);
      if (persisted?.worktree) {
        persisted.worktree.cleanedAt = Date.now();
      }
      await activeBridge.savePersistedIndex();
      return okResult(
        `已清理会话 ${sessionId} 的隔离 Worktree（${cleaned.worktreePath}）${cleaned.branchDeleted ? " 并删除临时分支" : ""}。`,
        { ok: true, cleaned },
      );
    },
  );

  // 8.8 提取跨账号/断点续跑交接上下文（供 Antigravity 主导接力继续未完成任务）
  server.registerTool(
    "codex_prepare_handover",
    {
      title: "Prepare Codex Handover",
      description:
        "默认精简交接当前目标、修订、验证和阻塞。仅在确需历史与账号元数据时选择 full。",
      inputSchema: z.object({
        sessionId: z.string().optional().describe("Target Codex session ID (defaults to active session)"),
        mode: z.enum(["compact", "full"]).default("compact"),
      }),
    },
    async ({ sessionId, mode }) => {
      const handover = await activeBridge.prepareHandover({ sessionId, mode });
      return okResult(handover.handoverText, { handover });
    },
  );

  const manager = activeBridge.swarmManager;
  const id = z.string().min(1);
  const shard = z.object({ taskId: id.optional(), title: id.optional(), brief: id, dependsOn: z.array(id).optional() });
  const workers = z.array(z.object({
    name: id, role: id.optional(), brief: id.optional(), modelId: id.optional(), effort: id.optional(),
    accountId: id.optional(), setupCommand: id.optional(), forkFromSessionId: id.optional(),
    workspace: z.enum(["inherit","branch"]).optional(), workspaceMode: z.enum(["inherit","branch"]).optional(),
    tasks: z.array(z.union([id, shard])).min(1).max(100).optional(), n: z.number().int().min(1).max(100).optional(),
    dependsOn: z.array(id).optional(),
  })).min(1).max(100);
  const address = z.union([id,z.array(id).min(1)]);
  const postFields = {
    to: address, body: id.max(8000), wake: z.boolean().optional(), steer: z.boolean().optional(),
    expectedTurnId: id.optional(),
    type: z.enum(["update", "question", "escalation", "handoff", "review"]).optional(),
    replyTo: id.optional(),
    taskId: id.optional(),
  };
  const register = (key, description, fields, fn) => server.registerTool("codex_swarm_" + key,
    { description, inputSchema: z.object(fields) }, async args => {
      const result = await fn(args);
      return okResult(clip(JSON.stringify(result), args.maxChars ?? 2400), result);
    });

  function compact(s) {
    return {
      swarmId: s.swarmId, status: s.status, seq: s.seq,
      coordinatorSeq: s.coordinatorSeq ?? 0,
      coordinatorReadSeq: s.coordinatorReadSeq ?? 0,
      pendingDeliveryId: s.pendingDelivery?.deliveryId ?? null,
      openRequestCount: (s.openRequests || []).length,
      openGateCount: (s.gates || []).filter((g) => g.status === "open").length,
      accountStrategy: s.accountStrategy || "default",
      autoAccountFailover: Boolean(s.autoAccountFailover),
      alert: s.alert,
      workers: s.workers.map(({ name, state, sessionId, activeTurnId, lastError, accountId, parentWorker, depth }) =>
        ({ name, state, sessionId, activeTurnId, lastError, accountId: accountId ?? null, parentWorker: parentWorker ?? null, depth: depth || 0 })),
    };
  }

  // 工作树状态包含多次 Git 调用，短时间内的面板刷新复用同一份结果。
  const diffs = new Map();
  async function details(s, fresh = false) {
    const pendingPermissions = [];
    const worktreeDiffs = [];
    for (const w of s.workers) {
      const ownerBridge = activeBridge._resolveBridgeForSession(w.sessionId);
      const session = ownerBridge?.sessions?.get(w.sessionId);
      for (const p of session?.pendingPermissions || []) {
        pendingPermissions.push({ ...structuredClone(p), sessionId: w.sessionId, workerName: w.name });
      }
      if (!w.worktree) continue;
      const key = w.worktree.worktreePath;
      const cached = diffs.get(key);
      if (fresh || !cached || Date.now() - cached.time > 2000) {
        const status = await getWorktreeStatus(w.worktree).catch(() => ({ error: "读取工作树失败" }));
        diffs.set(key, { time: Date.now(), status });
      }
      const status = diffs.get(key).status;
      worktreeDiffs.push({ workerName: w.name, sessionId: w.sessionId, ...status,
        changedFiles: status.statusShort?.split(/\r?\n/).filter(Boolean).length ?? 0 });
    }
    return { ...s, pendingPermissions, worktreeDiffs };
  }

  register("create", "创建协作组并派发命名成员，读任务用 inherit，写任务用 branch；支持账号策略、自动限流接力、setupCommand 与主动唤醒", {
    title: id.optional(), goal: id, cwd: id.optional(), workers,
    maxConcurrent: z.number().int().positive().optional(),
    maxAutoHops: z.number().int().nonnegative().optional(),
    maxWorkerDepth: z.number().int().min(0).max(4).optional(),
    accountStrategy: z.enum(["default", "auto_balance"]).optional(),
    autoAccountFailover: z.boolean().optional(),
    setupCommand: id.optional(),
    notifyConversationId: id.optional(),
  }, async args => {
    const { defaultCwd } = await resolveWorkspaceContext(args.cwd);
    const notifyConversationId =
      args.notifyConversationId ||
      (await activeBridge.coordinatorNotifier?.resolveTargetConversationId?.()) ||
      null;
    const created = await manager.create({ ...args, cwd: defaultCwd, notifyConversationId });
    const coordinatorWake = await activeBridge.coordinatorNotifier?.getStatus?.(notifyConversationId);
    return { ...compact(created), ...(coordinatorWake ? { coordinatorWake } : {}) };
  });
  register("spawn", "追加成员，tasks 或 n 将展开带序号的分片", { swarmId: id, workers },
    async ({swarmId,workers}) => compact(await manager.spawn(swarmId,workers)));
  register("post", "向成员或 all 派发消息；回复 Worker 的 question/escalation 时传 replyTo 关闭待办并唤醒", { swarmId:id, ...postFields },
    async args => {
      const { seq, messageId, delivery } = await manager.post(args.swarmId,args);
      return { seq, messageId, delivery };
    });
  register("retry", "重试失败/阻塞/未报告任务（复用原分支与工作树，支持切换账号或模型）", {
    swarmId: id, taskId: id.optional(), workerName: id.optional(), brief: id.optional(),
    accountId: id.optional(), modelId: id.optional(), effort: id.optional(),
  }, async args => {
    const res = await manager.retry(args.swarmId, args);
    return { ...res, swarm: compact(await manager.get(args.swarmId)) };
  });
  register("assign", "复用空闲 Worker 承接新任务（保留热会话与工作区）", {
    swarmId: id, workerName: id, taskId: id.optional(), title: id.optional(),
    brief: id, dependsOn: z.array(id).optional(),
  }, async args => {
    const task = await manager.assignTask(args.swarmId, args);
    return { taskId: task.taskId, owner: task.owner, status: task.status };
  });
  register("release", "归档并释放指定成员资源，不篡改已完成任务状态", {
    swarmId: id, workerName: id,
  }, async ({ swarmId, workerName }) => manager.release(swarmId, workerName));
  register("gate_create", "创建显式决策门，未决议前阻塞目标任务及下游调度", {
    swarmId: id, taskId: id, question: id, options: z.array(id).max(12).optional(),
  }, async args => manager.createGate(args.swarmId, args));
  register("gate_resolve", "决议决策门（同值幂等，异值返回 answer_conflict），解锁下游任务", {
    swarmId: id, gateId: id, resolution: id, note: z.string().max(600).optional(),
  }, async args => manager.resolveGate(args.swarmId, args));
  register("snapshot", "列出协作组或读取任务、决策门、待回复请求及看板增量（支持 peek/autoAck/ackDeliveryId）", {
    swarmId:id.optional(), sinceSeq:z.number().int().nonnegative().optional(),
    ackCoordinatorSeq:z.number().int().nonnegative().optional(),
    ackDeliveryId:id.optional(),
    peek:z.boolean().optional(),
    autoAck:z.boolean().optional(),
    actionableOnly:z.boolean().optional(),
    includeWorkers:z.boolean().optional(),
    includeDispatches:z.boolean().optional(),
    maxChars:z.number().int().min(200).max(24000).optional(),
  }, async ({swarmId,sinceSeq=0,ackCoordinatorSeq,ackDeliveryId,peek=false,autoAck=true,actionableOnly=false,includeWorkers=true,includeDispatches=false,maxChars=2400}) => {
    if (!swarmId) return { swarms: await manager.list() };
    let deliveryInfo = null;
    if (ackDeliveryId || ackCoordinatorSeq != null) {
      deliveryInfo = await manager.coordinatorInbox(swarmId, {
        ackDeliveryId,
        ackUpToSeq: ackCoordinatorSeq,
        limit: 0,
        peek: false,
      });
    } else if (actionableOnly) {
      deliveryInfo = await manager.coordinatorInbox(swarmId, {
        unreadOnly: true,
        peek,
        autoAck,
      });
    }
    const s = await details(await manager.get(swarmId));
    const result = compact(s);
    if (!includeWorkers) delete result.workers;
    const board = [];
    let budget = maxChars;
    for (const m of s.board) {
      if (m.seq <= sinceSeq) continue;
      if (actionableOnly && m.priority !== "actionable") continue;
      if (budget <= 0) break;
      const body = clip(m.body,Math.min(600,budget));
      board.push({ seq:m.seq, messageId:m.messageId, from:m.from, to:m.to, type:m.type, priority:m.priority, replyTo:m.replyTo, delivery:m.delivery, body });
      budget -= body.length + 120;
    }
    return { ...result,
      ...(deliveryInfo?.deliveryId ? { deliveryId: deliveryInfo.deliveryId } : {}),
      board, nextSeq:board.at(-1)?.seq ?? sinceSeq,
      openRequests:(s.openRequests || []).map(r=>({seq:r.seq,messageId:r.messageId,from:r.from,type:r.type,body:clip(r.body,240)})),
      gates:(s.gates || []).map(g=>({gateId:g.gateId,taskId:g.taskId,status:g.status,question:clip(g.question,180),options:g.options,resolution:g.resolution})),
      tasks:s.tasks.map(t=>({
        taskId:t.taskId,owner:t.owner,status:t.status,outcome:t.outcome??null,attempt:t.attempt??0,
        activeDispatchId:t.activeDispatchId??null,
        stoppedWithoutReport:Boolean(t.stoppedWithoutReport),
        evidence:t.evidence ? clip(t.evidence,120) : undefined,
        filesModified:(t.filesModified||[]).slice(0,10),
        summary:clip(t.summary,180),
        ...(includeDispatches ? { dispatchHistory: (t.dispatchHistory || []).slice(-5) } : {}),
      })),
      pendingPermissions:s.pendingPermissions.length,
      worktreeDiffs:s.worktreeDiffs.map(({workerName,branch,changedFiles})=>({workerName,branch,changedFiles})) };
  });
  register("wait", "生成逐成员绑定回合与高优协作游标的后台等待命令，并汇报主动唤醒状态", {
    swarmId:id, mode:z.enum(["any","all"]).optional(), timeoutSec:z.number().int().positive().optional(),
    autoDelegateSec:z.number().nonnegative().optional(),
    allBoardEvents:z.boolean().optional(),
  }, async ({swarmId,mode="any",timeoutSec=1800,autoDelegateSec=0,allBoardEvents=false}) => {
    const s = await manager.get(swarmId);
    const coordinatorWake = await activeBridge.coordinatorNotifier?.getStatus?.(s.notifyConversationId);
    const targets = s.workers.filter(w=>w.activeTurnId).map(w=>w.sessionId+"@"+w.activeTurnId);
    if (!targets.length) return { ...compact(s), waitCommand:null, summary:clip(s.summary,1000), ...(coordinatorWake ? { coordinatorWake } : {}) };
    if (targets.some(t=>!/^[\w.-]+@[\w.-]+$/.test(t))) throw Error("无法生成安全的等待目标");
    const script = path.join(PLUGIN_ROOT,"scripts","wait-turn.mjs");
    const dir = activeBridge.dataDir || path.join(PLUGIN_ROOT,".data");
    const args = targets.map(t=>'--target "' + t + '"').join(" ");
    const cursorSeq = allBoardEvents ? s.seq : (s.coordinatorSeq ?? s.seq);
    const boardFlag = allBoardEvents ? " --all-board-events" : "";
    const waitCommand = `node "${script}" --data-dir "${dir}" ${args} --mode ${mode} --timeout ${timeoutSec} --swarm ${swarmId}@${cursorSeq}${boardFlag} --auto-delegate-sec ${autoDelegateSec}`;
    return { swarmId, seq:s.seq, coordinatorSeq:s.coordinatorSeq ?? 0, waitCommand, ...(coordinatorWake ? { coordinatorWake } : {}) };
  });
  register("stop", "停止单个成员或整个组，保留工作树", { swarmId:id, workerName:id.optional() },
    async ({swarmId,workerName})=>compact(await manager.stop(swarmId,workerName)));
  register("finish", "汇总交付、验证和工作树差异，不自动合并或删除", { swarmId:id },
    async ({swarmId})=>{
      const s = await details(await manager.finish(swarmId),true);
      const done = s.tasks.filter(t=>t.status==="done").length;
      const card = [
        "RESULT 已收尾，成员报告完成 " + done + "/" + s.tasks.length + " 项",
        "CHANGES 独立工作树 " + s.worktreeDiffs.length + " 个，未自动合并或清理",
        "VERIFY " + clip(s.summary.replace(/\s+/g," "),700),
        "RISKS " + (done < s.tasks.length ? "存在未完成或未报告的任务" : "成员自报结果仍需统一验证"),
        "NEXT 检视工作树差异及验证证据，再决定整合或清理",
      ].join("\n");
      return { swarmId, status:s.status, card, summary:clip(s.summary,1600),
        worktreeDiffs:s.worktreeDiffs.map(({workerName,branch,worktreePath,changedFiles,branchDiffStat})=>
          ({workerName,branch,worktreePath,changedFiles,branchDiffStat:clip(branchDiffStat,300)})) };
    });

  server.registerTool("codex_app_swarm", {
    description:"协作看板详情与人工操作",
    _meta:{ui:{visibility:["app"]}},
    inputSchema:z.object({
      action:z.enum(["list","get","post","stop_worker","stop_swarm","finish","cleanup_worktree","retry","release","resolve_gate"]),
      swarmId:id.optional(), workerName:id.optional(), taskId:id.optional(),
      gateId:id.optional(), resolution:id.optional(), note:z.string().max(600).optional(),
      accountId:id.optional(), modelId:id.optional(), brief:id.optional(),
      ...postFields, to:address.optional(), body:id.max(8000).optional(),
      force:z.boolean().optional(), deleteBranch:z.boolean().optional(),
    }),
  }, async args => {
    const { action, swarmId, workerName } = args;
    if (action === "list") return okResult("ok",{swarms:await manager.list(),swarm:null});
    if (!swarmId) throw Error("缺少协作组编号");
    if (["stop_worker","cleanup_worktree","release"].includes(action) && !workerName) throw Error("缺少成员名");
    switch (action) {
      case "post":
        if (!args.to || !args.body) throw Error("请指定接收者和消息");
        await manager.post(swarmId,args);
        break;
      case "stop_worker": await manager.stop(swarmId,workerName); break;
      case "stop_swarm": await manager.stop(swarmId); break;
      case "retry":
        await manager.retry(swarmId,{taskId:args.taskId,workerName,brief:args.brief,accountId:args.accountId,modelId:args.modelId});
        break;
      case "release":
        await manager.release(swarmId,workerName);
        break;
      case "resolve_gate":
        if (!args.gateId || !args.resolution) throw Error("请指定决策门编号和决议内容");
        await manager.resolveGate(swarmId,{gateId:args.gateId,resolution:args.resolution,note:args.note});
        break;
      case "finish": await manager.finish(swarmId); break;
      case "cleanup_worktree":
        await manager.cleanup(swarmId,workerName,async w=>{
          const ownerBridge = activeBridge._resolveBridgeForSession(w.sessionId);
          const live = ownerBridge?.sessions?.get(w.sessionId);
          if (live?.activeTurn) throw Error("回合尚未退出");
          await cleanupWorktree({...w.worktree, force:args.force, deleteBranch:args.deleteBranch});
          for (const record of [live,activeBridge.persistedIndex.get(w.sessionId)]) {
            if (record?.worktree) record.worktree.cleanedAt = Date.now();
          }
          await activeBridge.savePersistedIndex();
        });
        break;
    }
    const swarm = await details(await manager.get(swarmId),action!=="get");
    return okResult("ok",{swarms:await manager.list(),swarm});
  });

  // 9. App 专用高频轮询与交互工具（仅 UI 可调用，不占用模型工具上下文）
  server.registerTool(
    "codex_app_snapshot",
    {
      title: "App Snapshot",
      description: "Fetch session list and active session state for the Codex UI.",
      inputSchema: z.object({
        sessionId: z.string().optional(),
        includeRemote: z.boolean().optional(),
        hydrate: z.boolean().optional(),
        refreshRateLimits: z.boolean().optional(),
        reconnect: z.boolean().optional(),
      }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ sessionId, includeRemote, hydrate, refreshRateLimits, reconnect } = {}) => {
      const ws = await resolveWorkspaceContext();
      if (reconnect) {
        await activeBridge.reconnect({ cwd: ws.defaultCwd, refreshOptions: true });
      }
      const opts = await activeBridge.getSessionOptions({
        cwd: ws.defaultCwd,
        forceRefresh: Boolean(includeRemote),
      });
      const list = await activeBridge.listSessions({ includeRemote: Boolean(includeRemote || reconnect) });
      if (refreshRateLimits) {
        await activeBridge.getRateLimits({ forceRefresh: true });
      } else {
        activeBridge.refreshRateLimitsInBackground({ forceRefresh: Boolean(includeRemote) });
      }
      const targetId = sessionId || list.activeSessionId;
      const session = targetId
        ? await activeBridge.getSessionSnapshot(targetId, {
            maxTimelineItems: 160,
            hydrate: Boolean(hydrate || sessionId),
          })
        : null;
      return okResult("ok", {
        ...ws,
        ...list,
        ...activeBridge.getRuntimeMeta(),
        defaultConfigOptions: opts.configOptions,
        swarms: await manager.list(),
        session,
      });
    },
  );

  server.registerTool(
    "codex_app_manage_project",
    {
      title: "Manage Codex Projects",
      description: "Add, remove, or toggle collapse state for a project directory.",
      inputSchema: z.object({
        action: z.enum([
          "add",
          "remove",
          "toggle_collapse",
          "set_defaults",
          "unhide",
          "clear_defaults",
          "archive_session",
          "unarchive_session",
        ]),
        cwd: z.string().optional(),
        sessionId: z.string().optional(),
        defaults: z.record(z.string(), z.any()).optional(),
      }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      const prefs = await activeBridge.manageProject(args);
      return okResult("ok", { projectPrefs: prefs });
    },
  );

  server.registerTool(
    "codex_app_steer",
    {
      title: "Steer Codex Turn",
      description: "Send mid-turn steering input from the Codex UI.",
      inputSchema: z.object({
        sessionId: z.string(),
        expectedTurnId: z.string().optional(),
        prompt: z.string().optional().default(""),
        images: z
          .array(
            z.object({
              name: z.string().optional(),
              mimeType: z.string().optional(),
              data: z.string().optional(),
              dataUrl: z.string().optional(),
            }),
          )
          .optional(),
        mentions: z
          .array(
            z.object({
              name: z.string().optional(),
              path: z.string().optional(),
              uri: z.string().optional(),
            }),
          )
          .optional(),
      }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ sessionId, prompt, images, mentions, expectedTurnId }) => {
      const res = await activeBridge.steerSession({
        sessionId,
        expectedTurnId,
        prompt: prompt || "",
        images: images || [],
        mentions: mentions || [],
        author: "user",
      });
      return okResult("ok", res);
    },
  );

  server.registerTool(
    "codex_app_list_files",
    {
      title: "List Workspace Files",
      description: "Search files in the active session workspace for @ mentions in the Codex UI.",
      inputSchema: z.object({
        sessionId: z.string().optional(),
        cwd: z.string().optional(),
        query: z.string().optional(),
        limit: z.number().int().positive().max(120).optional(),
      }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ sessionId, cwd, query, limit }) => {
      const ws = await resolveWorkspaceContext();
      const res = await activeBridge.listWorkspaceFiles({
        sessionId: sessionId || activeBridge.activeSessionId,
        cwd: cwd || ws.defaultCwd,
        query,
        limit,
      });
      return okResult("ok", res);
    },
  );

  server.registerTool(
    "codex_app_workspace_changes",
    {
      title: "Workspace Git Changes",
      description: "Read git status and file diffs for the active session workspace or worktree.",
      inputSchema: z.object({
        sessionId: z.string().optional(),
        cwd: z.string().optional(),
        file: z.string().optional(),
      }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ sessionId, cwd, file }) => {
      const ws = await resolveWorkspaceContext();
      const res = await activeBridge.getWorkspaceChanges({
        sessionId: sessionId || activeBridge.activeSessionId,
        cwd: cwd || ws.defaultCwd,
        file,
      });
      return okResult("ok", res);
    },
  );

  server.registerTool(
    "codex_app_read_image",
    {
      title: "Read Session Image",
      description: "Safely load a generated or workspace image preview for the Codex UI.",
      inputSchema: z.object({
        sessionId: z.string().optional(),
        imageId: z.string().optional(),
        path: z.string().optional(),
      }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ sessionId, imageId, path: imgPath }) => {
      const ws = await resolveWorkspaceContext();
      const image = await activeBridge.readSessionImage({
        sessionId: sessionId || activeBridge.activeSessionId,
        imageId,
        path: imgPath,
      });
      return okResult("ok", { ...ws, image });
    },
  );

  server.registerTool(
    "codex_app_delete_session",
    {
      title: "Delete Codex Session",
      description: "Close and remove a Codex session from the shared list.",
      inputSchema: z.object({
        sessionId: z.string(),
      }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ sessionId }) => {
      const res = await activeBridge.deleteSession(sessionId);
      return okResult("ok", res);
    },
  );

  // 接管后的响应限制在应用入口，模型侧工具不能用可选参数伪装成侧边栏操作。
  server.registerTool("codex_app_permission", {
    title: "侧边栏审批与通知",
    inputSchema: z.object({
      action: z.enum(["claim", "respond"]),
      permissionId: z.string(),
      optionId: z.string().optional(),
      reason: z.string().max(600).optional(),
    }),
    _meta: { ui: { visibility: ["app"] } },
  }, async ({ action, permissionId, optionId, reason }) => {
    if (action === "claim") return okResult("ok", { claimed: activeBridge.claimPanelDelegation(permissionId) });
    return okResult("ok", await activeBridge.respondPermission({ permissionId, optionId, reason }, true));
  });

  server.registerTool(
    "codex_app_hold_permission",
    {
      title: "Hold Permission Auto Delegation",
      description: "Cancel the auto-delegation countdown for a pending permission so the user can review manually.",
      inputSchema: z.object({
        permissionId: z.string(),
      }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ permissionId }) => {
      const res = await activeBridge.holdPermissionAutoDelegate({ permissionId });
      return okResult("ok", res);
    },
  );

  server.registerTool(
    "codex_app_reconnect",
    {
      title: "Reconnect Codex",
      description: "Restart codex-acp and refresh current account auth status and model catalog.",
      inputSchema: z.object({
        sessionId: z.string().optional(),
      }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ sessionId } = {}) => {
      const ws = await resolveWorkspaceContext();
      const reconnected = await activeBridge.reconnect({
        cwd: ws.defaultCwd,
        refreshOptions: true,
      });
      const list = await activeBridge.listSessions({ includeRemote: true });
      const requested = sessionId
        ? list.sessions.find((s) => s.sessionId === sessionId)
        : null;
      const targetId =
        requested && !requested.isOtherAccount ? sessionId : list.activeSessionId;
      const session = targetId
        ? await activeBridge.getSessionSnapshot(targetId, {
            maxTimelineItems: 160,
            hydrate: Boolean(targetId),
          })
        : null;
      return okResult("ok", {
        ...ws,
        ...list,
        ...reconnected,
        defaultConfigOptions: reconnected.configOptions,
        session,
      });
    },
  );

  server.registerTool(
    "codex_app_rate_limits",
    {
      title: "Codex Rate Limits",
      description: "Read current Codex account quota and rate limit windows.",
      inputSchema: z.object({
        forceRefresh: z.boolean().optional(),
      }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ forceRefresh } = {}) => {
      const rateLimits = await activeBridge.getRateLimits({ forceRefresh: Boolean(forceRefresh) });
      return okResult("ok", {
        ...activeBridge.getRuntimeMeta(),
        rateLimits,
      });
    },
  );

  server.registerTool(
    "codex_app_settings",
    {
      title: "Codex Plugin Settings",
      description: "Read, update, or reset codex-bridge independent plugin settings.",
      inputSchema: z.object({
        action: z.enum(["get", "update", "reset"]).default("get"),
        settings: z.record(z.string(), z.any()).optional(),
        reconnectIfNeeded: z.boolean().optional(),
      }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ action = "get", settings, reconnectIfNeeded = true } = {}) => {
      const ws = await resolveWorkspaceContext();
      if (action === "get") {
        await activeBridge.loadPersistedIndex();
        return okResult("ok", {
          ...activeBridge.getRuntimeMeta(),
          defaultConfigOptions: activeBridge.cachedConfigOptions,
        });
      }

      const res = await activeBridge.updatePluginSettings(settings, {
        reset: action === "reset",
      });
      let reconnected = false;
      if (res.needsReconnect && reconnectIfNeeded) {
        await activeBridge.reconnect({ cwd: ws.defaultCwd, refreshOptions: true });
        reconnected = true;
      }
      const opts = await activeBridge.getSessionOptions({
        cwd: ws.defaultCwd,
        forceRefresh: reconnected,
      });
      return okResult("ok", {
        ...activeBridge.getRuntimeMeta(),
        defaultConfigOptions: opts.configOptions,
        needsReconnect: res.needsReconnect,
        reconnected,
      });
    },
  );

  // 8.9 多账号管理：列出与一键切换已保存账号（仅返回脱敏展示信息）
  const formatLocalTimestamp = (ms) => {
    if (!Number.isFinite(ms) || ms <= 0) return "";
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const formatQuotaWindow = (label, win, now = Date.now()) => {
    if (!win || typeof win !== "object") return "";
    const pct = win.leftPercent != null ? `${win.leftPercent}%` : "-";
    let resetText = "";
    if (Number.isFinite(win.resetsAtMs) && win.resetsAtMs > 0) {
      const diffMs = win.resetsAtMs - now;
      const absTime = formatLocalTimestamp(win.resetsAtMs);
      if (diffMs <= 0) {
        resetText = ` (重置 ${absTime}, 已过重置点)`;
      } else {
        const totalMin = Math.ceil(diffMs / 60_000);
        const days = Math.floor(totalMin / 1440);
        const hours = Math.floor((totalMin % 1440) / 60);
        const mins = totalMin % 60;
        const remain = days > 0 ? `${days}天${hours}h` : hours > 0 ? `${hours}h${mins}m` : `${mins}m`;
        resetText = ` (重置 ${absTime}, 约${remain}后)`;
      }
    }
    return `${label}=${pct}${resetText}`;
  };

  server.registerTool(
    "codex_list_accounts",
    {
      title: "List Codex Accounts",
      description:
        "List saved Codex accounts in the local plugin vault with 5h/weekly quota left percent, reset times, and optional live refresh (never secrets).",
      inputSchema: z.object({
        refreshRateLimits: z
          .boolean()
          .optional()
          .describe("Set true to safely probe live quota & reset times before listing"),
        accountId: z
          .string()
          .optional()
          .describe("Optional account id when refreshRateLimits is true to refresh only that account"),
      }),
    },
    async ({ refreshRateLimits = false, accountId } = {}) => {
      let data;
      let refreshMeta = null;
      if (refreshRateLimits) {
        const refreshed = await activeBridge.refreshManagedAccountRateLimits({ id: accountId });
        data = refreshed;
        refreshMeta = {
          refreshedCount: refreshed.refreshedCount,
          skippedCount: refreshed.skippedCount,
          failedCount: refreshed.failedCount,
        };
      } else {
        data = await activeBridge.listManagedAccounts();
      }
      const now = Date.now();
      const lines = data.accounts.map((a) => {
        const rl = a.lastRateLimits;
        const parts = [
          `- ${a.isActive ? "[当前] " : ""}${a.label}`,
          `id=${a.id}`,
          `plan=${a.planType || "-"}`,
        ];
        if (rl?.primary) parts.push(formatQuotaWindow("5h", rl.primary, now));
        if (rl?.secondary) parts.push(formatQuotaWindow("周", rl.secondary, now));
        if (rl?.individualLimit) parts.push(formatQuotaWindow("个人限额", rl.individualLimit, now));
        if (Number.isFinite(rl?.updatedAt) && rl.updatedAt > 0) {
          parts.push(`更新=${formatLocalTimestamp(rl.updatedAt)}`);
        }
        return parts.join(" | ");
      });
      const refreshHint = refreshMeta
        ? `（已刷新 ${refreshMeta.refreshedCount} 个，跳过 ${refreshMeta.skippedCount} 个，失败 ${refreshMeta.failedCount} 个）`
        : "";
      return okResult(
        lines.length > 0
          ? `已保存 ${lines.length} 个 Codex 账号${refreshHint}：\n${lines.join("\n")}`
          : "暂未保存任何 Codex 账号。",
        data,
      );
    },
  );

  server.registerTool(
    "codex_switch_account",
    {
      title: "Switch Codex Account",
      description:
        "Switch active Codex account by account id, email, or alias, reconnect codex-acp, and refresh available models/quota.",
      inputSchema: z.object({
        account: z.string().min(1).describe("Account id, email, or alias"),
      }),
    },
    async ({ account }) => {
      const ws = await resolveWorkspaceContext();
      const res = await activeBridge.switchManagedAccount({ query: account, cwd: ws.defaultCwd });
      const list = await activeBridge.listSessions({ includeRemote: true });
      return okResult(
        `已切换 Codex 账号至：${res.switched.label}（当前账号可用模型与会话已刷新）。`,
        {
          ...ws,
          ...list,
          ...res.reconnected,
          accountsData: {
            currentAccountKey: res.currentAccountKey,
            hasCcSwitch: res.hasCcSwitch,
            loginInFlight: res.loginInFlight,
            accounts: res.accounts,
          },
        },
      );
    },
  );

  server.registerTool(
    "codex_app_accounts",
    {
      title: "Manage Codex Accounts",
      description: "Manage, login, import from CC Switch, rename, remove, and switch Codex accounts from the UI.",
      inputSchema: z.object({
        action: z.enum([
          "list",
          "switch",
          "login_chatgpt",
          "cancel_login",
          "add_api_key",
          "import_cc_switch",
          "refresh_rate_limits",
          "rename",
          "remove",
        ]),
        id: z.string().optional(),
        alias: z.string().optional(),
        apiKey: z.string().optional(),
        autoSwitch: z.boolean().optional(),
      }),
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ action, id, alias, apiKey, autoSwitch = true }) => {
      const ws = await resolveWorkspaceContext();
      if (action === "list") {
        const res = await activeBridge.listManagedAccounts({ cwd: ws.defaultCwd });
        if (res.autoSwitchedFromLogin) {
          const list = await activeBridge.listSessions({ includeRemote: true });
          const targetId = list.activeSessionId;
          const session = targetId
            ? await activeBridge.getSessionSnapshot(targetId, { maxTimelineItems: 160, hydrate: false })
            : null;
          return okResult("ok", {
            ...ws,
            ...list,
            ...activeBridge.getRuntimeMeta(),
            defaultConfigOptions: res.reconnected?.configOptions || activeBridge.cachedConfigOptions,
            session,
            autoSwitchedFromLogin: true,
            switchedAccount: res.switched || null,
            accountsData: {
              currentAccountKey: res.currentAccountKey,
              hasCcSwitch: res.hasCcSwitch,
              loginInFlight: res.loginInFlight,
              loginStatus: res.loginStatus,
              loginError: res.loginError,
              loginLastAccount: res.loginLastAccount,
              accounts: res.accounts,
            },
          });
        }
        return okResult("ok", { accountsData: res });
      }
      if (action === "cancel_login") {
        const cancelRes = activeBridge.cancelManagedLogin();
        const accountsData = await activeBridge.listManagedAccounts({ cwd: ws.defaultCwd });
        return okResult("ok", { ...cancelRes, accountsData });
      }
      if (action === "import_cc_switch") {
        const res = await activeBridge.importCcSwitchAccounts();
        return okResult("ok", {
          importedCount: res.importedCount,
          accountsData: {
            currentAccountKey: res.currentAccountKey,
            hasCcSwitch: res.hasCcSwitch,
            loginInFlight: res.loginInFlight,
            loginStatus: res.loginStatus,
            loginError: res.loginError,
            loginLastAccount: res.loginLastAccount,
            accounts: res.accounts,
          },
        });
      }
      if (action === "refresh_rate_limits") {
        const res = await activeBridge.refreshManagedAccountRateLimits({ id });
        return okResult("ok", {
          refreshedCount: res.refreshedCount,
          skippedCount: res.skippedCount,
          failedCount: res.failedCount,
          rateLimits: res.rateLimits,
          rateLimitsLoading: res.rateLimitsLoading,
          accountsData: {
            currentAccountKey: res.currentAccountKey,
            hasCcSwitch: res.hasCcSwitch,
            loginInFlight: res.loginInFlight,
            loginStatus: res.loginStatus,
            loginError: res.loginError,
            loginLastAccount: res.loginLastAccount,
            accounts: res.accounts,
          },
        });
      }
      if (action === "rename") {
        const res = await activeBridge.renameManagedAccount({ id, alias });
        return okResult("ok", {
          accountsData: {
            currentAccountKey: res.currentAccountKey,
            hasCcSwitch: res.hasCcSwitch,
            loginInFlight: res.loginInFlight,
            loginStatus: res.loginStatus,
            loginError: res.loginError,
            loginLastAccount: res.loginLastAccount,
            accounts: res.accounts,
          },
        });
      }
      if (action === "remove") {
        const res = await activeBridge.removeManagedAccount({ id });
        return okResult("ok", {
          accountsData: {
            currentAccountKey: res.currentAccountKey,
            hasCcSwitch: res.hasCcSwitch,
            loginInFlight: res.loginInFlight,
            loginStatus: res.loginStatus,
            loginError: res.loginError,
            loginLastAccount: res.loginLastAccount,
            accounts: res.accounts,
          },
        });
      }

      if (action === "login_chatgpt") {
        const startRes = await activeBridge.startManagedChatGptLogin({ alias, autoSwitch });
        return okResult("ok", startRes);
      }

      let actionResult;
      if (action === "switch") {
        actionResult = await activeBridge.switchManagedAccount({ id, cwd: ws.defaultCwd });
      } else if (action === "add_api_key") {
        actionResult = await activeBridge.loginManagedAccount({
          mode: "api_key",
          apiKey,
          alias,
          autoSwitch,
          cwd: ws.defaultCwd,
        });
      }

      const list = await activeBridge.listSessions({ includeRemote: true });
      const targetId = list.activeSessionId;
      const session = targetId
        ? await activeBridge.getSessionSnapshot(targetId, {
            maxTimelineItems: 160,
            hydrate: false,
          })
        : null;
      const runtimeMeta = activeBridge.getRuntimeMeta();
      return okResult("ok", {
        ...ws,
        ...list,
        ...runtimeMeta,
        defaultConfigOptions: actionResult?.reconnected?.configOptions || activeBridge.cachedConfigOptions,
        session,
        accountsData: {
          currentAccountKey: actionResult.currentAccountKey,
          hasCcSwitch: actionResult.hasCcSwitch,
          loginInFlight: actionResult.loginInFlight,
          loginStatus: actionResult.loginStatus,
          loginError: actionResult.loginError,
          loginLastAccount: actionResult.loginLastAccount,
          accounts: actionResult.accounts,
        },
      });
    },
  );

  return { server, bridge: activeBridge };
}

// 作为独立 stdio MCP Server 启动时执行连接
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  const dataDir = parseDataDir(process.argv.slice(2));
  const defaultCwd = process.env.WORKSPACE_ROOT || process.cwd();
  const bridge = new CodexAcpBridge({ dataDir, defaultCwd });
  const { server } = createCodexBridgeServer({ bridge, defaultCwd });
  const transport = new StdioServerTransport();

  const shutdown = async () => {
    await bridge.close();
    await server.close();
    process.exit(0);
  };
  process.stdin.once("end", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await server.connect(transport);
}
