// ACP 客户端管理器：负责启动并维护 codex-acp 子进程、共享会话池、事件流归并以及权限审批队列。
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  client as createAcpClient,
  ndJsonStream,
} from "@agentclientprotocol/sdk";

/**
 * 规范化工作区路径（Windows 下统一大写盘符并去除末尾斜杠），避免同目录重复分组。
 */
function normalizeWorkspacePath(p) {
  const resolved = path.resolve(String(p || ""));
  if (process.platform === "win32" && /^[a-z]:/.test(resolved)) {
    return resolved[0].toUpperCase() + resolved.slice(1);
  }
  return resolved;
}

/**
 * 解析本机可用的 codex-acp 入口脚本或可执行文件。
 */
export function resolveCodexAcpLaunch() {
  if (process.env.CODEX_ACP_SCRIPT) {
    return { command: process.execPath, args: [process.env.CODEX_ACP_SCRIPT] };
  }
  const appData = process.env.APPDATA || "";
  const candidates = [
    path.join(appData, "npm", "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js"),
    "/usr/local/lib/node_modules/@agentclientprotocol/codex-acp/dist/index.js",
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return { command: process.execPath, args: [candidate] };
    }
  }
  if (process.platform === "win32") {
    return { command: "codex-acp.cmd", args: [] };
  }
  return { command: "codex-acp", args: [] };
}

/**
 * 解析 codex --version 输出中的主次修订号，用于在多份本机二进制中选出最新版。
 */
function readCodexBinaryVersion(exePath) {
  try {
    const out = execFileSync(exePath, ["--version"], {
      encoding: "utf-8",
      timeout: 2500,
      windowsHide: true,
    });
    const m = out.match(/(\d+)\.(\d+)\.(\d+)/);
    if (m) {
      return [Number(m[1]), Number(m[2]), Number(m[3])];
    }
  } catch {
    // 读取版本失败时返回 [0, 0, 0]
  }
  return [0, 0, 0];
}

/**
 * 比较两个三段式版本号元组。
 */
function compareSemverTuple(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/**
 * 扫描本机可用的 codex 可执行文件（包含 codex-acp 内置、全局 npm 与 Codex 桌面端），优先选用最高版本。
 */
export function resolveCodexBinaryPath() {
  if (process.env.CODEX_PATH) return process.env.CODEX_PATH;
  if (process.platform !== "win32") return undefined;

  const appData = process.env.APPDATA || "";
  const localAppData = process.env.LOCALAPPDATA || "";
  const candidates = [];

  if (appData) {
    const bundledExe = path.join(
      appData,
      "npm",
      "node_modules",
      "@agentclientprotocol",
      "codex-acp",
      "node_modules",
      "@openai",
      "codex-win32-x64",
      "vendor",
      "x86_64-pc-windows-msvc",
      "bin",
      "codex.exe",
    );
    if (fs.existsSync(bundledExe)) candidates.push(bundledExe);

    const globalExe = path.join(
      appData,
      "npm",
      "node_modules",
      "@openai",
      "codex",
      "node_modules",
      "@openai",
      "codex-win32-x64",
      "vendor",
      "x86_64-pc-windows-msvc",
      "bin",
      "codex.exe",
    );
    if (fs.existsSync(globalExe)) candidates.push(globalExe);
  }

  if (localAppData) {
    const desktopBinRoot = path.join(localAppData, "OpenAI", "Codex", "bin");
    try {
      for (const entry of fs.readdirSync(desktopBinRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const exe = path.join(desktopBinRoot, entry.name, "codex.exe");
        if (fs.existsSync(exe)) candidates.push(exe);
      }
    } catch {
      // 未安装 Codex 桌面端时忽略
    }
  }

  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];

  let best = candidates[0];
  let bestVer = readCodexBinaryVersion(best);
  let bestMtime = fs.statSync(best).mtimeMs;

  for (let i = 1; i < candidates.length; i++) {
    const cur = candidates[i];
    const curVer = readCodexBinaryVersion(cur);
    const curMtime = fs.statSync(cur).mtimeMs;
    const cmp = compareSemverTuple(curVer, bestVer);
    if (cmp > 0 || (cmp === 0 && curMtime > bestMtime)) {
      best = cur;
      bestVer = curVer;
      bestMtime = curMtime;
    }
  }
  return best;
}

/**
 * 从工具调用或更新内容中提取可读文本，便于向模型和侧边栏展示。
 */
function formatToolCallContent(items) {
  if (!Array.isArray(items) || items.length === 0) return [];
  return items.map((item) => {
    if (!item || typeof item !== "object") return { type: "unknown", text: String(item ?? "") };
    if (item.type === "diff") {
      return {
        type: "diff",
        path: item.path ?? "",
        oldText: item.oldText ?? "",
        newText: item.newText ?? "",
      };
    }
    if (item.type === "terminal") {
      return { type: "terminal", terminalId: item.terminalId ?? "" };
    }
    if (item.type === "content" && item.content?.type === "text") {
      return { type: "text", text: item.content.text ?? "" };
    }
    return item;
  });
}

/**
 * 创建延迟 Promise，用于跨异步边界唤醒等待方。
 */
function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export class CodexAcpBridge {
  /**
   * @param {object} options
   * @param {string} [options.dataDir] 持久化会话索引目录
   * @param {string} [options.defaultCwd] 默认工作目录
   * @param {() => { stream: import("@agentclientprotocol/sdk").Stream, dispose?: () => void }} [options.createStream] 测试注入自定义 ACP 流
   */
  constructor(options = {}) {
    this.dataDir = options.dataDir || null;
    this.defaultCwd = options.defaultCwd || process.cwd();
    this.createStream = options.createStream || null;

    this.connection = null;
    this.childProcess = null;
    this.connectPromise = null;
    this.agentInfo = null;
    this.agentCapabilities = null;

    /** @type {Map<string, any>} 按 sessionId 存储共享会话状态 */
    this.sessions = new Map();
    /** @type {Map<string, any>} 磁盘加载的历史会话元数据 */
    this.persistedIndex = new Map();
    /** @type {{ pinnedProjects: string[], hiddenProjects: string[], collapsedProjects: string[], projectDefaults: Record<string, any> }} */
    this.projectPrefs = {
      pinnedProjects: [],
      hiddenProjects: [],
      collapsedProjects: [],
      projectDefaults: {},
    };
    /** @type {Map<string, { sessionId: string, resolve: Function, reject: Function }>} */
    this.permissionWaiters = new Map();
    /** @type {Map<string, Set<Function>>} 当权限入队或回合结束时通知正在等待的 prompt */
    this.sessionEventListeners = new Map();
    /** @type {string | null} 最近活跃的会话 ID */
    this.activeSessionId = null;

    this.permissionSeq = 0;
    this.itemSeq = 0;
    this.loadedIndex = false;
    this.cachedConfigOptions = [];
    this.cachedModes = null;
    this.optionsRefreshedThisRun = false;
  }

  /**
   * 惰性加载磁盘会话索引。
   */
  async loadPersistedIndex() {
    if (this.loadedIndex || !this.dataDir) {
      this.loadedIndex = true;
      return;
    }
    this.loadedIndex = true;
    const indexPath = path.join(this.dataDir, "sessions.json");
    try {
      const raw = await fsp.readFile(indexPath, "utf-8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.sessions)) {
        for (const item of parsed.sessions) {
          if (item?.sessionId) {
            this.persistedIndex.set(item.sessionId, item);
          }
        }
      }
      if (typeof parsed.activeSessionId === "string") {
        this.activeSessionId = parsed.activeSessionId;
      }
    } catch {
      // 首次启动或索引损坏时从空索引开始
    }

    const projectsPath = path.join(this.dataDir, "projects.json");
    try {
      const rawProj = await fsp.readFile(projectsPath, "utf-8");
      const parsedProj = JSON.parse(rawProj);
      this.projectPrefs = {
        pinnedProjects: Array.isArray(parsedProj.pinnedProjects) ? parsedProj.pinnedProjects : [],
        hiddenProjects: Array.isArray(parsedProj.hiddenProjects) ? parsedProj.hiddenProjects : [],
        collapsedProjects: Array.isArray(parsedProj.collapsedProjects) ? parsedProj.collapsedProjects : [],
        projectDefaults:
          parsedProj.projectDefaults && typeof parsedProj.projectDefaults === "object"
            ? parsedProj.projectDefaults
            : {},
      };
    } catch {
      // 无项目偏好文件时保持默认值
    }

    const optionsCachePath = path.join(this.dataDir, "options-cache.json");
    try {
      const rawOpts = await fsp.readFile(optionsCachePath, "utf-8");
      const parsedOpts = JSON.parse(rawOpts);
      if (Array.isArray(parsedOpts.configOptions)) {
        this.cachedConfigOptions = parsedOpts.configOptions;
      }
      if (parsedOpts.modes) {
        this.cachedModes = parsedOpts.modes;
      }
    } catch {
      // 尚无选项缓存时由 session/options 实时拉取
    }
  }

  /**
   * 持久化模型与推理强度选项缓存，加快冷启动首屏渲染。
   */
  async saveOptionsCache() {
    if (!this.dataDir || this.cachedConfigOptions.length === 0) return;
    try {
      await fsp.mkdir(this.dataDir, { recursive: true });
      await fsp.writeFile(
        path.join(this.dataDir, "options-cache.json"),
        JSON.stringify(
          {
            configOptions: this.cachedConfigOptions,
            modes: this.cachedModes,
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

  /**
   * 持久化项目分组与偏好设置。
   */
  async saveProjectPrefs() {
    if (!this.dataDir) return;
    try {
      await fsp.mkdir(this.dataDir, { recursive: true });
      await fsp.writeFile(
        path.join(this.dataDir, "projects.json"),
        JSON.stringify(this.projectPrefs, null, 2),
        "utf-8",
      );
    } catch {
      // 忽略写入失败
    }
  }

  /**
   * 持久化轻量会话索引（仅保存元数据，避免阻塞或膨胀）。
   */
  async savePersistedIndex() {
    if (!this.dataDir) return;
    try {
      await fsp.mkdir(this.dataDir, { recursive: true });
      const merged = new Map(this.persistedIndex);
      for (const [id, session] of this.sessions.entries()) {
        merged.set(id, {
          sessionId: id,
          title: session.title,
          cwd: session.cwd,
          createdBy: session.createdBy,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          currentModeId: session.modes?.currentModeId ?? null,
          currentModelId: session.models?.currentModelId ?? null,
          lastPromptPreview: session.lastPromptPreview ?? "",
        });
      }
      const payload = {
        activeSessionId: this.activeSessionId,
        sessions: Array.from(merged.values())
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
          .slice(0, 50),
      };
      await fsp.writeFile(
        path.join(this.dataDir, "sessions.json"),
        JSON.stringify(payload, null, 2),
        "utf-8",
      );
    } catch {
      // 持久化失败不影响内存会话运行
    }
  }

  /**
   * 确保与 codex-acp 的连接已完成初始化。
   */
  async ensureConnected() {
    await this.loadPersistedIndex();
    if (this.connection && !this.connection.signal.aborted) {
      return this.connection;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = this._connectInternal().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  async _connectInternal() {
    let stream;
    let cleanup = null;

    if (this.createStream) {
      const created = this.createStream();
      stream = created.stream;
      cleanup = created.dispose || null;
    } else {
      const launch = resolveCodexAcpLaunch();
      const codexPath = resolveCodexBinaryPath();
      const child = spawn(launch.command, launch.args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          ...(codexPath ? { CODEX_PATH: codexPath } : {}),
          // 保持工作区安全默认值，同时允许会话内切换
          INITIAL_AGENT_MODE: process.env.INITIAL_AGENT_MODE || "workspace-write",
        },
        windowsHide: true,
      });
      this.childProcess = child;

      // 将 stderr 记录到内存尾部用于报错诊断，不向 MCP stdout 输出杂质
      const stderrChunks = [];
      child.stderr.on("data", (buf) => {
        stderrChunks.push(buf.toString("utf-8"));
        if (stderrChunks.length > 30) stderrChunks.shift();
      });
      child.on("exit", (code, signal) => {
        this._handleDisconnect(`codex-acp exited (code=${code}, signal=${signal}): ${stderrChunks.join("").slice(-400)}`);
      });
      child.on("error", (err) => {
        this._handleDisconnect(`codex-acp spawn error: ${err.message}`);
      });

      stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
      cleanup = () => {
        if (!child.killed) {
          try {
            child.kill();
          } catch {
            // 忽略进程已退出
          }
        }
      };
    }

    const app = createAcpClient({ name: "codex-bridge" });

    // 处理 Codex 发来的实时会话更新
    app.onNotification(CLIENT_METHODS.session_update, (ctx) => {
      this._handleSessionUpdate(ctx.params);
    });

    // 处理权限请求：挂起 ACP 请求并交给侧边栏或模型确认
    app.onRequest(CLIENT_METHODS.session_request_permission, async (ctx) => {
      return this._handlePermissionRequest(ctx.params);
    });

    const conn = app.connect(stream);
    conn.closed.then(() => {
      if (this.connection === conn) {
        this._handleDisconnect("ACP connection closed");
      }
      if (cleanup) cleanup();
    });

    const initResp = await conn.agent.request(AGENT_METHODS.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: {
        name: "codex-bridge",
        title: "Antigravity Codex Bridge",
        version: "1.0.0",
      },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    });

    this.connection = conn;
    this.agentInfo = initResp.agentInfo ?? null;
    this.agentCapabilities = initResp.agentCapabilities ?? null;
    return conn;
  }

  _handleDisconnect(reason) {
    this.connection = null;
    this.childProcess = null;
    for (const [permId, waiter] of this.permissionWaiters.entries()) {
      waiter.reject(new Error(reason));
      this.permissionWaiters.delete(permId);
    }
    for (const session of this.sessions.values()) {
      session.live = false;
      if (session.status === "running" || session.status === "waiting_permission") {
        session.status = "error";
        session.lastError = reason;
        session.pendingPermissions = [];
      }
      this._emitSessionEvent(session.sessionId, { type: "disconnected", reason });
    }
  }

  _createSessionRecord({ sessionId, cwd, title, createdBy, modes, models, configOptions }) {
    const now = Date.now();
    const record = {
      sessionId,
      title: title || `Codex (${path.basename(cwd || this.defaultCwd) || "workspace"})`,
      cwd: cwd || this.defaultCwd,
      createdBy: createdBy || "user",
      createdAt: now,
      updatedAt: now,
      live: true,
      status: "idle",
      modes: modes ? structuredClone(modes) : { currentModeId: null, availableModes: [] },
      models: models ? structuredClone(models) : { currentModelId: null, availableModels: [] },
      configOptions: Array.isArray(configOptions) ? structuredClone(configOptions) : [],
      availableCommands: [],
      timeline: [],
      pendingPermissions: [],
      lastPromptPreview: "",
      lastStopReason: null,
      lastError: null,
      usage: null,
      activeTurn: null,
    };
    this.sessions.set(sessionId, record);
    this.activeSessionId = sessionId;
    return record;
  }

  _emitSessionEvent(sessionId, event) {
    const listeners = this.sessionEventListeners.get(sessionId);
    if (!listeners) return;
    for (const fn of listeners) {
      try {
        fn(event);
      } catch {
        // 避免单个监听器异常影响分发
      }
    }
  }

  _subscribeSession(sessionId, fn) {
    let set = this.sessionEventListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionEventListeners.set(sessionId, set);
    }
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.sessionEventListeners.delete(sessionId);
    };
  }

  _appendChunk(session, kind, text) {
    if (!text) return;
    const last = session.timeline[session.timeline.length - 1];
    if (last && last.kind === kind && last.streaming) {
      last.text += text;
      last.updatedAt = Date.now();
      return;
    }
    this._finalizeStreaming(session);
    session.timeline.push({
      id: `item_${++this.itemSeq}`,
      kind,
      text,
      streaming: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    if (session.timeline.length > 400) {
      session.timeline.splice(0, session.timeline.length - 400);
    }
  }

  _finalizeStreaming(session) {
    for (const item of session.timeline) {
      if (item.streaming) item.streaming = false;
    }
  }

  _handleSessionUpdate(notification) {
    if (!notification?.sessionId || !notification?.update) return;
    let session = this.sessions.get(notification.sessionId);
    if (!session) {
      session = this._createSessionRecord({
        sessionId: notification.sessionId,
        cwd: this.defaultCwd,
        createdBy: "external",
      });
    }
    const update = notification.update;
    session.updatedAt = Date.now();

    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        if (update.content?.type === "text") {
          this._appendChunk(session, "assistant", update.content.text);
        }
        break;
      }
      case "agent_thought_chunk": {
        if (update.content?.type === "text") {
          this._appendChunk(session, "thought", update.content.text);
        }
        break;
      }
      case "user_message_chunk": {
        // 仅在加载历史会话且当前时间线为空或非本轮刚写入时记录
        if (update.content?.type === "text" && session.status !== "running") {
          this._appendChunk(session, "user", update.content.text);
        }
        break;
      }
      case "tool_call": {
        this._finalizeStreaming(session);
        session.timeline.push({
          id: `tool_${update.toolCallId}`,
          toolCallId: update.toolCallId,
          kind: "tool_call",
          toolKind: update.kind ?? "other",
          title: update.title ?? update.name ?? "Tool Call",
          status: update.status ?? "pending",
          content: formatToolCallContent(update.content),
          locations: update.locations ?? [],
          rawInput: update.rawInput ?? null,
          rawOutput: update.rawOutput ?? null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        break;
      }
      case "tool_call_update": {
        const existing = session.timeline.find(
          (item) => item.kind === "tool_call" && item.toolCallId === update.toolCallId,
        );
        if (existing) {
          if (update.title != null) existing.title = update.title;
          if (update.kind != null) existing.toolKind = update.kind;
          if (update.status != null) existing.status = update.status;
          if (update.content != null) existing.content = formatToolCallContent(update.content);
          if (update.locations != null) existing.locations = update.locations;
          if (update.rawInput !== undefined) existing.rawInput = update.rawInput;
          if (update.rawOutput !== undefined) existing.rawOutput = update.rawOutput;
          existing.updatedAt = Date.now();
        } else {
          session.timeline.push({
            id: `tool_${update.toolCallId}`,
            toolCallId: update.toolCallId,
            kind: "tool_call",
            toolKind: update.kind ?? "other",
            title: update.title ?? update.name ?? "Tool Call",
            status: update.status ?? "in_progress",
            content: formatToolCallContent(update.content),
            locations: update.locations ?? [],
            rawInput: update.rawInput ?? null,
            rawOutput: update.rawOutput ?? null,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
        }
        break;
      }
      case "plan": {
        this._finalizeStreaming(session);
        const existingPlan = session.timeline.find((i) => i.kind === "plan" && i.streaming);
        if (existingPlan) {
          existingPlan.entries = update.entries ?? [];
          existingPlan.updatedAt = Date.now();
        } else {
          session.timeline.push({
            id: `item_${++this.itemSeq}`,
            kind: "plan",
            entries: update.entries ?? [],
            streaming: true,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
        }
        break;
      }
      case "current_mode_update": {
        if (!session.modes) session.modes = { currentModeId: null, availableModes: [] };
        session.modes.currentModeId = update.currentModeId;
        this._syncConfigOptionFromMode(session, update.currentModeId);
        break;
      }
      case "config_option_update": {
        session.configOptions = Array.isArray(update.configOptions)
          ? structuredClone(update.configOptions)
          : [];
        this._syncModeModelFromConfigOptions(session);
        break;
      }
      case "usage_update": {
        session.usage = {
          used: update.used ?? null,
          size: update.size ?? null,
          cost: update.cost ?? null,
        };
        break;
      }
      case "available_commands_update": {
        if (Array.isArray(update.availableCommands)) {
          session.availableCommands = structuredClone(update.availableCommands);
        }
        break;
      }
      default:
        break;
    }

    this._emitSessionEvent(notification.sessionId, { type: "update", update });
  }

  _syncConfigOptionFromMode(session, modeId) {
    if (!Array.isArray(session.configOptions)) return;
    const modeOpt = session.configOptions.find(
      (opt) => opt.id === "mode" || opt.category === "mode",
    );
    if (modeOpt && "currentValue" in modeOpt) {
      modeOpt.currentValue = modeId;
    }
  }

  _syncModeModelFromConfigOptions(session) {
    if (!Array.isArray(session.configOptions)) return;
    for (const opt of session.configOptions) {
      if ((opt.id === "mode" || opt.category === "mode") && typeof opt.currentValue === "string") {
        if (!session.modes) session.modes = { currentModeId: null, availableModes: [] };
        session.modes.currentModeId = opt.currentValue;
      }
      if ((opt.id === "model" || opt.category === "model") && typeof opt.currentValue === "string") {
        if (!session.models) session.models = { currentModelId: null, availableModels: [] };
        session.models.currentModelId = opt.currentValue;
      }
    }
  }

  async _handlePermissionRequest(params) {
    const session = this.sessions.get(params.sessionId) || this._createSessionRecord({
      sessionId: params.sessionId,
      cwd: this.defaultCwd,
      createdBy: "external",
    });

    const permissionId = `perm_${++this.permissionSeq}`;
    const deferred = createDeferred();
    const entry = {
      permissionId,
      sessionId: params.sessionId,
      toolCall: params.toolCall,
      options: params.options || [],
      createdAt: Date.now(),
    };

    session.pendingPermissions.push(entry);
    session.status = "waiting_permission";
    session.updatedAt = Date.now();
    this.permissionWaiters.set(permissionId, {
      sessionId: params.sessionId,
      resolve: deferred.resolve,
      reject: deferred.reject,
    });

    this._emitSessionEvent(params.sessionId, { type: "permission", permission: entry });

    return deferred.promise;
  }

  /**
   * 响应正在挂起的权限审批请求。
   */
  async respondPermission({ permissionId, optionId, cancel = false }) {
    const waiter = this.permissionWaiters.get(permissionId);
    if (!waiter) {
      throw new Error(`未找到待审批请求: ${permissionId}`);
    }
    const session = this.sessions.get(waiter.sessionId);
    if (session) {
      session.pendingPermissions = session.pendingPermissions.filter(
        (p) => p.permissionId !== permissionId,
      );
      if (session.pendingPermissions.length === 0 && session.status === "waiting_permission") {
        session.status = session.activeTurn ? "running" : "idle";
      }
      session.updatedAt = Date.now();
    }
    this.permissionWaiters.delete(permissionId);

    if (cancel) {
      waiter.resolve({ outcome: { outcome: "cancelled" } });
      return { permissionId, outcome: "cancelled" };
    }
    if (!optionId) {
      throw new Error("必须提供 optionId 或设置 cancel=true");
    }
    waiter.resolve({
      outcome: {
        outcome: "selected",
        optionId,
      },
    });
    return { permissionId, outcome: "selected", optionId };
  }

  /**
   * 确保指定会话已在当前 ACP 连接中激活（历史会话优先尝试 load 回放记录，已有内存记录时走 resume）。
   */
  async ensureLiveSession(sessionId) {
    const conn = await this.ensureConnected();
    const existing = this.sessions.get(sessionId);
    if (existing && existing.live) {
      return existing;
    }
    const persisted = existing || this.persistedIndex.get(sessionId);
    if (!persisted) {
      throw new Error(`未找到会话: ${sessionId}`);
    }
    const cwd = persisted.cwd || this.defaultCwd;
    const hasTimeline = Boolean(existing && existing.timeline.length > 0);
    let resp;
    if (!hasTimeline) {
      const record =
        existing ||
        this._createSessionRecord({
          sessionId,
          cwd,
          title: persisted.title,
          createdBy: persisted.createdBy || "user",
        });
      try {
        resp = await conn.agent.request(AGENT_METHODS.session_load, {
          sessionId,
          cwd,
          mcpServers: [],
        });
      } catch {
        resp = await conn.agent.request(AGENT_METHODS.session_resume, {
          sessionId,
          cwd,
          mcpServers: [],
        });
      }
      this._finalizeStreaming(record);
      record.live = true;
      if (resp?.modes) record.modes = structuredClone(resp.modes);
      if (resp?.models) record.models = structuredClone(resp.models);
      if (resp?.configOptions) record.configOptions = structuredClone(resp.configOptions);
      this._syncModeModelFromConfigOptions(record);
      return record;
    }

    try {
      resp = await conn.agent.request(AGENT_METHODS.session_resume, {
        sessionId,
        cwd,
        mcpServers: [],
      });
    } catch {
      resp = await conn.agent.request(AGENT_METHODS.session_load, {
        sessionId,
        cwd,
        mcpServers: [],
      });
    }
    existing.live = true;
    if (resp?.modes) existing.modes = structuredClone(resp.modes);
    if (resp?.models) existing.models = structuredClone(resp.models);
    if (resp?.configOptions) existing.configOptions = structuredClone(resp.configOptions);
    this._syncModeModelFromConfigOptions(existing);
    return existing;
  }

  /**
   * 查询新建会话可用的默认模型、推理强度与模式选项（每次进程启动首轮或强制刷新时向 codex-acp 实时拉取）。
   */
  async getSessionOptions({ cwd, forceRefresh = false } = {}) {
    await this.loadPersistedIndex();
    if (!forceRefresh && this.optionsRefreshedThisRun && this.cachedConfigOptions.length > 0) {
      return {
        configOptions: structuredClone(this.cachedConfigOptions),
        modes: this.cachedModes ? structuredClone(this.cachedModes) : null,
      };
    }
    try {
      const conn = await this.ensureConnected();
      const resolvedCwd = normalizeWorkspacePath(cwd || this.defaultCwd);
      const resp = await conn.agent.request("session/options", { cwd: resolvedCwd });
      if (Array.isArray(resp?.configOptions) && resp.configOptions.length > 0) {
        this.cachedConfigOptions = structuredClone(resp.configOptions);
        this.optionsRefreshedThisRun = true;
      }
      if (resp?.modes) {
        this.cachedModes = structuredClone(resp.modes);
      }
      await this.saveOptionsCache();
    } catch {
      // 测试 mock 或离线场景回退使用本地选项缓存
    }
    return {
      configOptions: structuredClone(this.cachedConfigOptions),
      modes: this.cachedModes ? structuredClone(this.cachedModes) : null,
    };
  }

  /**
   * 创建新的共享 Codex 会话。
   */
  async startSession({ cwd, title, modeId, modelId, effort, createdBy = "user" } = {}) {
    const conn = await this.ensureConnected();
    const resolvedCwd = normalizeWorkspacePath(cwd || this.defaultCwd);
    const resp = await conn.agent.request(AGENT_METHODS.session_new, {
      cwd: resolvedCwd,
      mcpServers: [],
    });

    if (Array.isArray(resp.configOptions) && resp.configOptions.length > 0) {
      this.cachedConfigOptions = structuredClone(resp.configOptions);
    }
    if (resp.modes) {
      this.cachedModes = structuredClone(resp.modes);
    }
    await this.saveOptionsCache();

    const record = this._createSessionRecord({
      sessionId: resp.sessionId,
      cwd: resolvedCwd,
      title,
      createdBy,
      modes: resp.modes,
      models: resp.models,
      configOptions: resp.configOptions,
    });
    this._syncModeModelFromConfigOptions(record);

    if (modeId) {
      await this.setConfig({ sessionId: record.sessionId, modeId });
    }
    if (modelId) {
      await this.setConfig({ sessionId: record.sessionId, configId: "model", value: modelId });
    }
    if (effort) {
      await this.setConfig({
        sessionId: record.sessionId,
        configId: "reasoning_effort",
        value: effort,
      });
    }

    await this.savePersistedIndex();
    return this.getSessionSnapshot(record.sessionId);
  }

  /**
   * 列出当前内存与磁盘中的共享会话，并按需合并远端 Codex 线程列表。
   */
  async listSessions({ includeRemote = false } = {}) {
    await this.loadPersistedIndex();
    if (includeRemote) {
      try {
        const conn = await this.ensureConnected();
        const remote = await conn.agent.request(AGENT_METHODS.session_list, {});
        for (const item of remote?.sessions || []) {
          if (!item?.sessionId) continue;
          const prev = this.persistedIndex.get(item.sessionId);
          const ts = item.updatedAt ? Date.parse(item.updatedAt) : 0;
          if (!prev) {
            this.persistedIndex.set(item.sessionId, {
              sessionId: item.sessionId,
              title: item.title || item.sessionId,
              cwd: item.cwd || this.defaultCwd,
              createdBy: "user",
              createdAt: Number.isFinite(ts) ? ts : 0,
              updatedAt: Number.isFinite(ts) ? ts : 0,
            });
          } else {
            if (!prev.title && item.title) prev.title = item.title;
            if (!prev.cwd && item.cwd) prev.cwd = item.cwd;
            if (Number.isFinite(ts) && ts > (prev.updatedAt || 0)) prev.updatedAt = ts;
          }
        }
      } catch {
        // 远端列表拉取失败时保留本地索引，不阻塞界面展示
      }
    }
    const map = new Map();
    for (const [id, item] of this.persistedIndex.entries()) {
      map.set(id, {
        sessionId: id,
        title: item.title || id,
        cwd: item.cwd || this.defaultCwd,
        createdBy: item.createdBy || "user",
        createdAt: item.createdAt || 0,
        updatedAt: item.updatedAt || 0,
        status: "idle",
        live: false,
        currentModeId: item.currentModeId ?? null,
        currentModelId: item.currentModelId ?? null,
        pendingPermissionCount: 0,
        lastPromptPreview: item.lastPromptPreview || "",
      });
    }
    for (const [id, s] of this.sessions.entries()) {
      map.set(id, {
        sessionId: id,
        title: s.title,
        cwd: s.cwd,
        createdBy: s.createdBy,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        status: s.status,
        live: s.live,
        currentModeId: s.modes?.currentModeId ?? null,
        currentModelId: s.models?.currentModelId ?? null,
        pendingPermissionCount: s.pendingPermissions.length,
        lastPromptPreview: s.lastPromptPreview,
      });
    }

    const sessions = Array.from(map.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return {
      activeSessionId: this.activeSessionId || sessions[0]?.sessionId || null,
      connected: Boolean(this.connection && !this.connection.signal.aborted),
      sessions,
      projectPrefs: structuredClone(this.projectPrefs),
    };
  }

  /**
   * 管理项目列表（添加、隐藏/移除、折叠记忆、记录项目默认配置）。
   */
  async manageProject({ action, cwd, defaults } = {}) {
    await this.loadPersistedIndex();
    const normalized = cwd ? normalizeWorkspacePath(cwd) : "";
    if (!normalized) {
      throw new Error("必须提供项目目录 cwd");
    }

    const eq = (a, b) => a.toLowerCase() === b.toLowerCase();

    if (action === "add") {
      this.projectPrefs.hiddenProjects = this.projectPrefs.hiddenProjects.filter((p) => !eq(p, normalized));
      if (!this.projectPrefs.pinnedProjects.some((p) => eq(p, normalized))) {
        this.projectPrefs.pinnedProjects.push(normalized);
      }
    } else if (action === "remove") {
      this.projectPrefs.pinnedProjects = this.projectPrefs.pinnedProjects.filter((p) => !eq(p, normalized));
      if (!this.projectPrefs.hiddenProjects.some((p) => eq(p, normalized))) {
        this.projectPrefs.hiddenProjects.push(normalized);
      }
    } else if (action === "toggle_collapse") {
      const exists = this.projectPrefs.collapsedProjects.some((p) => eq(p, normalized));
      if (exists) {
        this.projectPrefs.collapsedProjects = this.projectPrefs.collapsedProjects.filter(
          (p) => !eq(p, normalized),
        );
      } else {
        this.projectPrefs.collapsedProjects.push(normalized);
      }
    } else if (action === "set_defaults" && defaults && typeof defaults === "object") {
      this.projectPrefs.projectDefaults[normalized] = {
        ...(this.projectPrefs.projectDefaults[normalized] || {}),
        ...defaults,
      };
    }

    await this.saveProjectPrefs();
    return structuredClone(this.projectPrefs);
  }

  /**
   * 获取单个会话的完整快照（供模型查看或 UI 轮询渲染）。
   */
  async getSessionSnapshot(sessionId, { maxTimelineItems = 120, hydrate = false } = {}) {
    await this.loadPersistedIndex();
    const targetId = sessionId || this.activeSessionId;
    if (!targetId) {
      return null;
    }
    let session = this.sessions.get(targetId);
    if (!session && hydrate && this.persistedIndex.has(targetId)) {
      try {
        session = await this.ensureLiveSession(targetId);
      } catch {
        // 加载失败时退回展示元数据
      }
    }
    if (!session) {
      const persisted = this.persistedIndex.get(targetId);
      if (!persisted) return null;
      return {
        sessionId: targetId,
        title: persisted.title || targetId,
        cwd: persisted.cwd || this.defaultCwd,
        createdBy: persisted.createdBy || "user",
        createdAt: persisted.createdAt || 0,
        updatedAt: persisted.updatedAt || 0,
        live: false,
        status: "idle",
        modes: { currentModeId: persisted.currentModeId ?? null, availableModes: [] },
        models: { currentModelId: persisted.currentModelId ?? null, availableModels: [] },
        configOptions: [],
        timeline: [],
        pendingPermissions: [],
        lastStopReason: null,
        lastError: null,
        usage: null,
      };
    }

    const timeline =
      session.timeline.length > maxTimelineItems
        ? session.timeline.slice(-maxTimelineItems)
        : session.timeline;

    return {
      sessionId: session.sessionId,
      title: session.title,
      cwd: session.cwd,
      createdBy: session.createdBy,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      live: session.live,
      status: session.status,
      modes: structuredClone(session.modes),
      models: structuredClone(session.models),
      configOptions: structuredClone(session.configOptions),
      availableCommands: structuredClone(session.availableCommands || []),
      timeline: structuredClone(timeline),
      pendingPermissions: structuredClone(session.pendingPermissions),
      lastStopReason: session.lastStopReason,
      lastError: session.lastError,
      usage: session.usage ? structuredClone(session.usage) : null,
    };
  }

  /**
   * 向指定会话发送指令。当 wait=true 时会等待回合结束，但一旦遇到待审批请求或超时会提前返回，避免死锁。
   */
  async sendPrompt({ sessionId, prompt, author = "user", wait = true, timeoutMs = 120000 }) {
    if (!prompt || !String(prompt).trim()) {
      throw new Error("prompt 不能为空");
    }
    const conn = await this.ensureConnected();
    const session = await this.ensureLiveSession(sessionId);
    this.activeSessionId = session.sessionId;

    // 若当前已有回合在运行，优先走 _session/steering 中途引导
    if (session.activeTurn) {
      return this.steerSession({ sessionId: session.sessionId, prompt, author });
    }

    this._finalizeStreaming(session);
    session.lastError = null;
    session.lastStopReason = null;
    session.status = "running";
    session.updatedAt = Date.now();
    session.lastPromptPreview = String(prompt).trim().slice(0, 120);
    session.timeline.push({
      id: `item_${++this.itemSeq}`,
      kind: "user",
      author,
      text: String(prompt),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const turnStartIndex = session.timeline.length;

    const turnPromise = conn.agent
      .request(AGENT_METHODS.session_prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: String(prompt) }],
      })
      .then((resp) => {
        this._finalizeStreaming(session);
        session.lastStopReason = resp?.stopReason ?? "end_turn";
        session.status = session.pendingPermissions.length > 0 ? "waiting_permission" : "idle";
        session.updatedAt = Date.now();
        session.activeTurn = null;
        this._emitSessionEvent(session.sessionId, { type: "turn_done", response: resp });
        this.savePersistedIndex();
        return resp;
      })
      .catch((err) => {
        this._finalizeStreaming(session);
        session.lastError = err?.message || String(err);
        session.status = "error";
        session.updatedAt = Date.now();
        session.activeTurn = null;
        this._emitSessionEvent(session.sessionId, { type: "turn_error", error: err });
        this.savePersistedIndex();
        throw err;
      });

    session.activeTurn = {
      startedAt: Date.now(),
      turnStartIndex,
      promise: turnPromise,
    };

    if (!wait) {
      // 防止未等待时 unhandledRejection 崩溃进程
      turnPromise.catch(() => {});
      await this.savePersistedIndex();
      return {
        sessionId: session.sessionId,
        status: session.status,
        started: true,
      };
    }

    // 等待模式：在“回合结束 / 权限审批到达 / 超时”之间竞态返回
    const outcome = await this._awaitTurnOrInterrupt(session, turnPromise, timeoutMs);
    const snapshot = await this.getSessionSnapshot(session.sessionId);
    const turnItems = session.timeline.slice(turnStartIndex);
    const assistantText = turnItems
      .filter((i) => i.kind === "assistant")
      .map((i) => i.text)
      .join("\n\n");

    return {
      sessionId: session.sessionId,
      outcome: outcome.kind,
      status: snapshot.status,
      stopReason: snapshot.lastStopReason,
      assistantText,
      pendingPermissions: snapshot.pendingPermissions,
      recentItems: turnItems.slice(-20),
    };
  }

  async _awaitTurnOrInterrupt(session, turnPromise, timeoutMs) {
    let timer = null;
    let unsubscribe = null;
    try {
      return await new Promise((resolve, reject) => {
        unsubscribe = this._subscribeSession(session.sessionId, (evt) => {
          if (evt.type === "permission") {
            resolve({ kind: "waiting_permission" });
          } else if (evt.type === "disconnected") {
            reject(new Error(evt.reason || "Codex 连接中断"));
          }
        });

        turnPromise
          .then(() => resolve({ kind: "completed" }))
          .catch((err) => reject(err));

        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            resolve({ kind: "timeout" });
          }, timeoutMs);
        }
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (unsubscribe) unsubscribe();
    }
  }

  /**
   * 在回合运行中途发送插话引导。
   */
  async steerSession({ sessionId, prompt, author = "user" }) {
    const conn = await this.ensureConnected();
    const session = await this.ensureLiveSession(sessionId);
    session.timeline.push({
      id: `item_${++this.itemSeq}`,
      kind: "user",
      author,
      steering: true,
      text: String(prompt),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    session.updatedAt = Date.now();
    await conn.agent.request("_session/steering", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: String(prompt) }],
    });
    return { sessionId: session.sessionId, steered: true, status: session.status };
  }

  /**
   * 取消指定会话正在运行的回合。
   */
  async cancelTurn(sessionId) {
    const conn = await this.ensureConnected();
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`未找到会话: ${sessionId}`);
    }
    await conn.agent.notify(AGENT_METHODS.session_cancel, {
      sessionId: session.sessionId,
    });
    return { sessionId: session.sessionId, cancelled: true };
  }

  /**
   * 调整会话的模式或配置项（如模型、推理强度、审批模式）。
   */
  async setConfig({ sessionId, modeId, configId, value }) {
    const conn = await this.ensureConnected();
    const session = await this.ensureLiveSession(sessionId);

    if (modeId) {
      await conn.agent.request(AGENT_METHODS.session_set_mode, {
        sessionId: session.sessionId,
        modeId,
      });
      if (!session.modes) session.modes = { currentModeId: null, availableModes: [] };
      session.modes.currentModeId = modeId;
      this._syncConfigOptionFromMode(session, modeId);
    }

    if (configId && value !== undefined) {
      const resp = await conn.agent.request(AGENT_METHODS.session_set_config_option, {
        sessionId: session.sessionId,
        configId,
        value,
      });
      if (Array.isArray(resp?.configOptions)) {
        session.configOptions = structuredClone(resp.configOptions);
        this._syncModeModelFromConfigOptions(session);
      }
    }

    session.updatedAt = Date.now();
    await this.savePersistedIndex();
    return this.getSessionSnapshot(session.sessionId);
  }

  /**
   * 重命名会话并同步写回 Codex 持久化标题。
   */
  async renameSession({ sessionId, title }) {
    const cleanTitle = String(title || "").trim();
    if (!cleanTitle) {
      throw new Error("标题不能为空");
    }
    const conn = await this.ensureConnected();
    try {
      await conn.agent.request("_session/rename", { sessionId, title: cleanTitle });
    } catch {
      await conn.agent.request("session/set_title", { sessionId, title: cleanTitle });
    }
    const session = this.sessions.get(sessionId);
    if (session) {
      session.title = cleanTitle;
      session.updatedAt = Date.now();
    }
    const persisted = this.persistedIndex.get(sessionId);
    if (persisted) {
      persisted.title = cleanTitle;
      persisted.updatedAt = Date.now();
    }
    await this.savePersistedIndex();
    return { sessionId, title: cleanTitle };
  }

  /**
   * 从现有会话分叉出新分支会话。
   */
  async forkSession({ sessionId, cwd, title } = {}) {
    const conn = await this.ensureConnected();
    const base = await this.ensureLiveSession(sessionId);
    const targetCwd = path.resolve(cwd || base.cwd || this.defaultCwd);
    const resp = await conn.agent.request("session/fork", {
      sessionId: base.sessionId,
      cwd: targetCwd,
      mcpServers: [],
    });
    const record = this._createSessionRecord({
      sessionId: resp.sessionId,
      cwd: targetCwd,
      title: title || `${base.title} (分支)`,
      createdBy: base.createdBy || "user",
      modes: resp.modes,
      models: resp.models,
      configOptions: resp.configOptions,
    });
    record.timeline = structuredClone(base.timeline || []);
    this._syncModeModelFromConfigOptions(record);
    await this.savePersistedIndex();
    return this.getSessionSnapshot(record.sessionId);
  }

  /**
   * 关闭并彻底删除会话记录。
   */
  async deleteSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (this.connection && !this.connection.signal.aborted) {
      try {
        await this.connection.agent.request(AGENT_METHODS.session_delete, { sessionId });
      } catch {
        if (session?.live) {
          try {
            await this.connection.agent.request(AGENT_METHODS.session_close, { sessionId });
          } catch {
            // 忽略关闭失败，确保本地清理
          }
        }
      }
    }
    this.sessions.delete(sessionId);
    this.persistedIndex.delete(sessionId);
    if (this.activeSessionId === sessionId) {
      const next = Array.from(this.sessions.keys())[0] || Array.from(this.persistedIndex.keys())[0] || null;
      this.activeSessionId = next;
    }
    await this.savePersistedIndex();
    return { deleted: sessionId, activeSessionId: this.activeSessionId };
  }

  /**
   * 关闭 ACP 连接并释放子进程。
   */
  async close() {
    for (const [, waiter] of this.permissionWaiters.entries()) {
      waiter.resolve({ outcome: { outcome: "cancelled" } });
    }
    this.permissionWaiters.clear();
    if (this.connection) {
      this.connection.close();
      this.connection = null;
    }
    if (this.childProcess && !this.childProcess.killed) {
      try {
        this.childProcess.kill();
      } catch {
        // 忽略退出错误
      }
      this.childProcess = null;
    }
  }
}
