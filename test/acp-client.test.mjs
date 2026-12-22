// CodexAcpBridge 单元测试：使用内存 mock ACP Agent 验证会话生命周期、流式合并、权限队列与中途插话。
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  agent as createAcpAgent,
} from "@agentclientprotocol/sdk";
import { CodexAcpBridge, buildTurnSummary } from "../server/acp-client.mjs";

/**
 * 构建基于内存双向流（MessageChannel/TransformStream）的 mock ACP Agent。
 */
function createInMemoryAcpHarness({ requirePermission = false, calls = [], rejectSubagents = false } = {}) {
  const clientToAgent = new TransformStream();
  const agentToClient = new TransformStream();

  const agentStream = {
    readable: clientToAgent.readable,
    writable: agentToClient.writable,
  };
  const clientStream = {
    readable: agentToClient.readable,
    writable: clientToAgent.writable,
  };

  function capture(params) {
    calls.push(params);
    if (rejectSubagents && params.clientCapabilities?.subagents) throw Error("不支持子会话");
  }
  let steeredText = null;
  let lastPromptBlocks = null;
  let currentMode = "workspace-write";
  let cancelled = false;

  const mockAgent = createAcpAgent({ name: "mock-codex-acp" });

  mockAgent.onRequest(AGENT_METHODS.initialize, async ({params}) => (capture(params), {
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: "mock-codex", version: "1.0.0" },
    agentCapabilities: {},
  }));

  mockAgent.onRequest(AGENT_METHODS.session_new, async ({params}) => (capture(params), {
    sessionId: "sess_mock_1",
    modes: {
      currentModeId: currentMode,
      availableModes: [
        { id: "read-only", name: "Read Only" },
        { id: "workspace-write", name: "Workspace Write" },
      ],
    },
    models: {
      currentModelId: "gpt-5.3-codex",
      availableModels: [{ modelId: "gpt-5.3-codex", name: "GPT-5.3 Codex" }],
    },
    configOptions: [
      {
        id: "mode",
        name: "Approval Mode",
        category: "mode",
        type: "select",
        currentValue: currentMode,
        options: [
          { value: "read-only", name: "Read Only" },
          { value: "workspace-write", name: "Workspace Write" },
        ],
      },
    ],
  }));

  mockAgent.onRequest(AGENT_METHODS.session_set_mode, async (ctx) => {
    currentMode = ctx.params.modeId;
    await ctx.client.notify(CLIENT_METHODS.session_update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "current_mode_update",
        currentModeId: currentMode,
      },
    });
    return {};
  });

  mockAgent.onRequest(AGENT_METHODS.session_prompt, async (ctx) => {
    lastPromptBlocks = ctx.params.prompt;
    const promptText = ctx.params.prompt.map((b) => b.text || "").join("");
    await ctx.client.notify(CLIENT_METHODS.session_update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "review", description: "Code review" }],
      },
    });
    await ctx.client.notify(CLIENT_METHODS.session_update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "思考中..." },
      },
    });
    await ctx.client.notify(CLIENT_METHODS.session_update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "收到：" },
      },
    });

    if (requirePermission) {
      const perm = await ctx.client.request(CLIENT_METHODS.session_request_permission, {
        sessionId: ctx.params.sessionId,
        toolCall: {
          toolCallId: "tc_1",
          kind: "execute",
          title: "Run git status",
        },
        options: [
          { optionId: "allow_once", name: "允许一次", kind: "allow_once" },
          { optionId: "reject_once", name: "拒绝", kind: "reject_once" },
        ],
      });
      if (perm.outcome.outcome !== "selected" || perm.outcome.optionId === "reject_once") {
        await ctx.client.notify(CLIENT_METHODS.session_update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "已被用户拒绝。" },
          },
        });
        return { stopReason: "end_turn" };
      }
    }

    await ctx.client.notify(CLIENT_METHODS.session_update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `${promptText}${steeredText ? ` + ${steeredText}` : ""}` },
      },
    });
    return { stopReason: cancelled ? "cancelled" : "end_turn" };
  });

  mockAgent.onRequest("_session/steering", undefined, async (ctx) => {
    capture(ctx.params);
    steeredText = ctx.params.prompt.map((b) => b.text).join("");
    return {};
  });

  mockAgent.onNotification(AGENT_METHODS.session_cancel, async () => {
    cancelled = true;
  });

  mockAgent.onRequest("_session/rename", undefined, async () => ({}));
  mockAgent.onRequest("_session/archive", undefined, async () => ({}));
  mockAgent.onRequest(AGENT_METHODS.session_delete, async () => ({}));
  mockAgent.onRequest("session/fork", undefined, async ({params}) => (capture(params), {
    sessionId: "sess_mock_fork_1",
    modes: {
      currentModeId: currentMode,
      availableModes: [{ id: currentMode, name: currentMode }],
    },
    models: {
      currentModelId: "gpt-5.3-codex",
      availableModels: [{ modelId: "gpt-5.3-codex", name: "GPT-5.3 Codex" }],
    },
    configOptions: [],
  }));

  mockAgent.onRequest(AGENT_METHODS.session_close, async () => ({}));

  mockAgent.onRequest(AGENT_METHODS.session_resume, async ({params}) => (capture(params), {configOptions:[]}));
  const agentConn = mockAgent.connect(agentStream);

  return {
    createStream: () => ({
      stream: clientStream,
      dispose: () => agentConn.close(),
    }),
    getLastPromptBlocks: () => lastPromptBlocks,
  };
}

test("CodexAcpBridge 支持创建会话、合并流式回复并持久化索引", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-test-"));
  const harness = createInMemoryAcpHarness();
  const bridge = new CodexAcpBridge({
    dataDir,
    defaultCwd: process.cwd(),
    createStream: harness.createStream,
  });

  try {
    const created = await bridge.startSession({ title: "测试会话", createdBy: "model" });
    assert.equal(created.sessionId, "sess_mock_1");
    assert.equal(created.modes.currentModeId, "workspace-write");

    const reply = await bridge.sendPrompt({
      sessionId: "sess_mock_1",
      prompt: "检查状态",
      author: "model",
      wait: true,
    });
    assert.equal(reply.outcome, "completed");
    assert.equal(reply.assistantText, "收到：检查状态");

    await bridge.setConfig({ sessionId: "sess_mock_1", modeId: "read-only" });
    const snap = await bridge.getSessionSnapshot("sess_mock_1");
    assert.equal(snap.modes.currentModeId, "read-only");
    assert.equal(snap.timeline.some((i) => i.kind === "thought" && i.text === "思考中..."), true);
    assert.equal(snap.availableCommands[0]?.name, "review");

    // 校验选项缓存已持久化
    const bridgeReloaded = new CodexAcpBridge({ dataDir, defaultCwd: process.cwd() });
    await bridgeReloaded.loadPersistedIndex();
    assert.equal(bridgeReloaded.cachedConfigOptions[0]?.id, "mode");

    const list = await bridge.listSessions();
    assert.equal(list.sessions.length, 1);
    assert.equal(list.sessions[0].currentModeId, "read-only");
  } finally {
    await bridge.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("CodexAcpBridge 在遇到权限请求时提前返回 waiting_permission，并在审批后完成回合", async () => {
  const harness = createInMemoryAcpHarness({ requirePermission: true });
  const bridge = new CodexAcpBridge({
    defaultCwd: process.cwd(),
    createStream: harness.createStream,
  });

  try {
    await bridge.startSession({ title: "审批测试", createdBy: "user" });
    const interrupted = await bridge.sendPrompt({
      sessionId: "sess_mock_1",
      prompt: "执行命令",
      author: "model",
      wait: true,
    });

    assert.equal(interrupted.outcome, "waiting_permission");
    assert.equal(interrupted.status, "waiting_permission");
    assert.equal(interrupted.pendingPermissions.length, 1);

    const permId = interrupted.pendingPermissions[0].permissionId;
    await bridge.respondPermission({ permissionId: permId, optionId: "allow_once" });

    // 等待后台回合完成
    await new Promise((r) => setTimeout(r, 80));
    const snap = await bridge.getSessionSnapshot("sess_mock_1");
    assert.equal(snap.status, "idle");
    const assistant = snap.timeline.filter((i) => i.kind === "assistant").map((i) => i.text).join("");
    assert.equal(assistant, "收到：执行命令");
  } finally {
    await bridge.close();
  }
});

test("CodexAcpBridge 支持重命名、分叉及项目目录管理持久化", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-proj-"));
  const harness = createInMemoryAcpHarness();
  const bridge = new CodexAcpBridge({
    dataDir,
    defaultCwd: process.cwd(),
    createStream: harness.createStream,
  });

  try {
    await bridge.startSession({ title: "原始标题", createdBy: "user" });
    const renamed = await bridge.renameSession({ sessionId: "sess_mock_1", title: "新标题" });
    assert.equal(renamed.title, "新标题");

    const forked = await bridge.forkSession({ sessionId: "sess_mock_1" });
    assert.equal(forked.sessionId, "sess_mock_fork_1");

    const prefs1 = await bridge.manageProject({ action: "add", cwd: "d:/HYProject/ReuseProtocol" });
    assert.equal(prefs1.pinnedProjects.length, 1);

    const prefs2 = await bridge.manageProject({
      action: "set_defaults",
      cwd: "d:/HYProject/ReuseProtocol",
      defaults: { modeId: "read-only" },
    });
    assert.equal(
      Object.values(prefs2.projectDefaults)[0]?.modeId,
      "read-only",
    );

    const deleted = await bridge.deleteSession("sess_mock_1");
    assert.equal(deleted.deleted, "sess_mock_1");
    const listAfterDelete = await bridge.listSessions();
    assert.equal(listAfterDelete.sessions.some((s) => s.sessionId === "sess_mock_1"), false);
  } finally {
    await bridge.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("CodexAcpBridge 新建会话时默认关闭 Fast mode", async () => {
  let fastModeValue = "on";
  const { PassThrough, Readable, Writable } = await import("node:stream");
  const { AGENT_METHODS, PROTOCOL_VERSION, agent: createAcpAgent, ndJsonStream } = await import(
    "@agentclientprotocol/sdk"
  );

  const c2s = new PassThrough();
  const s2c = new PassThrough();
  const mockAgent = createAcpAgent({ name: "mock-fast-agent" });

  mockAgent.onRequest(AGENT_METHODS.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: "mock-codex", version: "1.0.0" },
    agentCapabilities: {},
  }));

  mockAgent.onRequest(AGENT_METHODS.session_new, async () => ({
    sessionId: "sess_fast_1",
    modes: { currentModeId: "workspace-write", availableModes: [{ id: "workspace-write", name: "Workspace Write" }] },
    models: { currentModelId: "gpt-5.3-codex", availableModels: [{ modelId: "gpt-5.3-codex", name: "GPT-5.3 Codex" }] },
    configOptions: [
      {
        id: "fast-mode",
        name: "Fast mode",
        category: "speed",
        type: "select",
        currentValue: fastModeValue,
        options: [
          { value: "off", name: "Off" },
          { value: "on", name: "On" },
        ],
      },
    ],
  }));

  mockAgent.onRequest(AGENT_METHODS.session_set_config_option, async (ctx) => {
    if (ctx.params.configId === "fast-mode") {
      fastModeValue = ctx.params.value;
    }
    return {
      configOptions: [
        {
          id: "fast-mode",
          name: "Fast mode",
          category: "speed",
          type: "select",
          currentValue: fastModeValue,
          options: [
            { value: "off", name: "Off" },
            { value: "on", name: "On" },
          ],
        },
      ],
    };
  });

  const conn = mockAgent.connect(ndJsonStream(Writable.toWeb(s2c), Readable.toWeb(c2s)));
  const bridge = new CodexAcpBridge({
    defaultCwd: process.cwd(),
    createStream: () => ({
      stream: ndJsonStream(Writable.toWeb(c2s), Readable.toWeb(s2c)),
      dispose: () => conn.signal.aborted || c2s.destroy(),
    }),
  });

  try {
    const created = await bridge.startSession({ title: "Fast Mode 测试" });
    const fastOpt = created.configOptions.find((o) => o.id === "fast-mode");
    assert.equal(fastOpt?.currentValue, "off");
    assert.equal(fastModeValue, "off");
  } finally {
    await bridge.close();
  }
});

test("CodexAcpBridge 异步派发写入事件文件、支持权限审批迁移与结构化摘要提取", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-events-"));
  const harness = createInMemoryAcpHarness({ requirePermission: true });
  const bridge = new CodexAcpBridge({
    dataDir,
    defaultCwd: process.cwd(),
    createStream: harness.createStream,
  });

  try {
    const created = await bridge.startSession({ title: "异步事件测试", createdBy: "model" });
    const started = await bridge.sendPrompt({
      sessionId: created.sessionId,
      prompt: "修改配置并检查",
      author: "model",
      wait: false,
    });
    assert.equal(started.started, true);
    assert.ok(started.turnId);
    assert.ok(started.eventFile);

    // 等待出现 waiting_permission 事件落盘
    let evt = null;
    for (let i = 0; i < 40; i++) {
      try {
        evt = JSON.parse(await fs.readFile(started.eventFile, "utf-8"));
        if (evt.status === "waiting_permission") break;
      } catch {
        // 文件写入中
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(evt?.status, "waiting_permission");
    assert.equal(evt.pendingPermissions.length, 1);

    // 审批通过并等待回合完成
    await bridge.respondPermission({
      permissionId: evt.pendingPermissions[0].permissionId,
      optionId: "allow_once",
    });
    for (let i = 0; i < 40; i++) {
      evt = JSON.parse(await fs.readFile(started.eventFile, "utf-8"));
      if (evt.status === "completed") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(evt.status, "completed");
    assert.equal(evt.turnId, started.turnId);
    assert.equal(evt.summary.assistantText, "收到：修改配置并检查");
    assert.equal(evt.summary.toolCallsCount, 0);
  } finally {
    await bridge.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("buildTurnSummary 正确提取改动文件、执行命令与回复文本", async () => {
  const { buildTurnSummary } = await import("../server/acp-client.mjs");
  const summary = buildTurnSummary(
    {
      timeline: [
        { kind: "user", text: "旧回合" },
        { kind: "assistant", text: "旧回复" },
        { kind: "user", text: "新回合" },
        {
          kind: "tool_call",
          toolKind: "edit",
          title: "Edit a.js",
          locations: [{ path: "src/b.js" }],
          content: [{ type: "diff", path: "src/a.js", oldText: "1", newText: "2" }],
        },
        {
          kind: "tool_call",
          toolKind: "execute",
          title: "npm test",
          content: [],
        },
        { kind: "assistant", text: "已完成修改并跑通测试" },
      ],
    },
    2,
  );
  assert.equal(summary.assistantText, "已完成修改并跑通测试");
  assert.deepEqual(summary.modifiedFiles, ["src/a.js", "src/b.js"]);
  assert.deepEqual(summary.commandsRun, ["npm test"]);
  assert.equal(summary.toolCallsCount, 2);
});

test("CodexAcpBridge 在切号与重连时自动失效旧模型缓存并清理过期项目默认模型", async () => {
  const { readDiskAuthFingerprint } = await import("../server/acp-client.mjs");
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-auth-"));
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "codex-home-"));

  let activeEmail = "accountA@example.com";
  let availableModels = [
    { value: "model-pro", name: "Model Pro" },
    { value: "model-std", name: "Model Std" },
  ];
  let currentModel = "model-pro";

  const createStream = () => {
    const clientToAgent = new TransformStream();
    const agentToClient = new TransformStream();
    const mockAgent = createAcpAgent({ name: "mock-auth-agent" });

    mockAgent.onRequest(AGENT_METHODS.initialize, async () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "mock-codex", version: "1.0.0" },
      agentCapabilities: {},
    }));
    mockAgent.onRequest("authentication/status", undefined, async () => ({
      type: "chat-gpt",
      email: activeEmail,
    }));
    mockAgent.onRequest("session/options", undefined, async () => ({
      modes: { currentModeId: "workspace-write", availableModes: [{ id: "workspace-write", name: "Workspace" }] },
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: availableModels[0].value,
          options: availableModels,
        },
      ],
    }));
    mockAgent.onRequest(AGENT_METHODS.session_new, async () => ({
      sessionId: `sess_${activeEmail}`,
      modes: { currentModeId: "workspace-write", availableModes: [{ id: "workspace-write", name: "Workspace" }] },
      models: { currentModelId: availableModels[0].value, availableModels: [] },
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: availableModels[0].value,
          options: availableModels,
        },
      ],
    }));
    mockAgent.onRequest(AGENT_METHODS.session_set_config_option, async (ctx) => {
      if (ctx.params.configId === "model") {
        if (!availableModels.some((m) => m.value === ctx.params.value)) {
          throw new Error("Model not supported");
        }
        currentModel = ctx.params.value;
      }
      return {
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: currentModel,
            options: availableModels,
          },
        ],
      };
    });

    const conn = mockAgent.connect({
      readable: clientToAgent.readable,
      writable: agentToClient.writable,
    });
    return {
      stream: {
        readable: agentToClient.readable,
        writable: clientToAgent.writable,
      },
      dispose: () => conn.close(),
    };
  };

  const bridge = new CodexAcpBridge({
    dataDir,
    defaultCwd: process.cwd(),
    codexHome,
    createStream,
  });

  try {
    // 1. 验证磁盘账号指纹随外部切号变化且不暴露明文 token
    await fs.writeFile(
      path.join(codexHome, "auth.json"),
      JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "acc-a", access_token: "secret-a" } }),
    );
    const fpA = readDiskAuthFingerprint(codexHome);
    assert.equal(fpA?.accountId, "acc-a");

    await bridge.manageProject({
      action: "set_defaults",
      cwd: process.cwd(),
      defaults: { modelId: "model-pro" },
    });
    const optsA = await bridge.getSessionOptions({ cwd: process.cwd() });
    assert.ok(
      optsA.configOptions.length > 0,
      `optsA 为空: ${JSON.stringify({ optsA, meta: bridge.getRuntimeMeta() })}`,
    );
    assert.equal(optsA.configOptions[0].options.length, 2);
    assert.equal(bridge.getRuntimeMeta().authStatus?.email, "accountA@example.com");

    // 2. 模拟外部切换到无 model-pro 权限的账号 B 并重连
    activeEmail = "accountB@example.com";
    availableModels = [{ value: "model-std", name: "Model Std" }];
    currentModel = "model-std";
    await fs.writeFile(
      path.join(codexHome, "auth.json"),
      JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "acc-b", access_token: "secret-b" } }),
    );
    const fpB = readDiskAuthFingerprint(codexHome);
    assert.notEqual(fpB?.fingerprint, fpA?.fingerprint);

    const reconnected = await bridge.reconnect({ cwd: process.cwd(), refreshOptions: true });
    assert.equal(reconnected.authStatus?.email, "accountB@example.com");
    assert.deepEqual(
      reconnected.configOptions[0].options.map((o) => o.value),
      ["model-std"],
    );

    // 3. 项目默认配置中残留 model-pro 时，新建会话应自动回退到 model-std 并清理过期默认值
    const defaults = bridge.getProjectDefaults(process.cwd());
    const snap = await bridge.startSession({
      cwd: process.cwd(),
      modelId: defaults.modelId,
      modelFromDefaults: true,
    });
    assert.equal(snap.models.currentModelId, "model-std");
    assert.equal(bridge.getProjectDefaults(process.cwd()).modelId, undefined);
  } finally {
    await bridge.close();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(codexHome, { recursive: true, force: true });
  }
});

test("normalizeRateLimits 与 CodexAcpBridge.getRateLimits 正确解析窗口剩余额度与切号刷新", async () => {
  const { normalizeRateLimits } = await import("../server/acp-client.mjs");

  const parsed = normalizeRateLimits({
    ordinaryUsageAllowed: true,
    accountId: "acc-1",
    rateLimits: {
      limitId: "codex",
      planType: "plus",
      primary: { usedPercent: 6, windowDurationMins: 300, resetsAt: 1797178673 },
      secondary: { usedPercent: 14, windowDurationMins: 10080, resetsAt: 1797654287 },
      credits: { hasCredits: true, unlimited: false, balance: "12.5" },
    },
  });
  assert.equal(parsed.primary.leftPercent, 94);
  assert.equal(parsed.primary.windowLabel, "5h");
  assert.equal(parsed.primary.resetsAtMs, 1797178673000);
  assert.equal(parsed.secondary.leftPercent, 86);
  assert.equal(parsed.secondary.windowLabel, "周");
  assert.equal(parsed.credits.balance, "12.5");
  assert.equal(parsed.planType, "plus");

  let callCount = 0;
  let usedPct = 10;
  const harness = createInMemoryAcpHarness();
  const bridge = new CodexAcpBridge({
    defaultCwd: process.cwd(),
    createStream: harness.createStream,
    readRateLimits: async () => {
      callCount += 1;
      return {
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: "codex",
          planType: "pro",
          primary: { usedPercent: usedPct, windowDurationMins: 300, resetsAt: 1797178673 },
          secondary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: 1797654287 },
        },
      };
    },
  });

  try {
    const first = await bridge.getRateLimits();
    assert.equal(first.primary.leftPercent, 90);
    assert.equal(callCount, 1);

    // TTL 有效期内直接命中缓存
    const cached = await bridge.getRateLimits();
    assert.equal(cached.primary.leftPercent, 90);
    assert.equal(callCount, 1);

    // 强制刷新时拉取新值
    usedPct = 25;
    const refreshed = await bridge.getRateLimits({ forceRefresh: true });
    assert.equal(refreshed.primary.leftPercent, 75);
    assert.equal(callCount, 2);
  } finally {
    await bridge.close();
  }
});

test("CodexAcpBridge 支持独立插件设置持久化及隐藏目录与项目偏好清理", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-settings-"));
  const harness = createInMemoryAcpHarness();

  const bridge = new CodexAcpBridge({
    dataDir,
    defaultCwd: process.cwd(),
    createStream: harness.createStream,
  });

  try {
    const initial = bridge.getPluginSettings();
    assert.equal(initial.defaultModeId, "agent");
    assert.equal(initial.showQuota, true);

    const updated = await bridge.updatePluginSettings({
      defaultModeId: "workspace-write",
      defaultModelId: "gpt-5.3-codex",
      defaultFastMode: true,
      autoHandoffDefault: true,
      showQuota: false,
    });
    assert.equal(updated.pluginSettings.defaultModeId, "workspace-write");
    assert.equal(updated.pluginSettings.defaultFastMode, true);
    assert.equal(updated.pluginSettings.autoHandoffDefault, true);
    assert.equal(updated.pluginSettings.showQuota, false);
    assert.equal(updated.needsReconnect, false);

    // 新实例重新加载应从 settings.json 读到持久化的插件配置
    const bridge2 = new CodexAcpBridge({
      dataDir,
      defaultCwd: process.cwd(),
      createStream: createInMemoryAcpHarness().createStream,
    });
    try {
      await bridge2.loadPersistedIndex();
      const loaded = bridge2.getPluginSettings();
      assert.equal(loaded.defaultModeId, "workspace-write");
      assert.equal(loaded.defaultModelId, "gpt-5.3-codex");
      assert.equal(loaded.showQuota, false);

      const sampleProj = path.join(os.tmpdir(), "demo-proj");
      await bridge2.manageProject({ action: "remove", cwd: sampleProj });
      await bridge2.manageProject({
        action: "set_defaults",
        cwd: sampleProj,
        defaults: { modeId: "read-only" },
      });
      assert.equal(bridge2.projectPrefs.hiddenProjects.length, 1);
      assert.equal(bridge2.getProjectDefaults(sampleProj).modeId, "read-only");

      await bridge2.manageProject({ action: "unhide", cwd: sampleProj });
      await bridge2.manageProject({ action: "clear_defaults", cwd: sampleProj });
      assert.equal(bridge2.projectPrefs.hiddenProjects.length, 0);
      assert.deepEqual(bridge2.getProjectDefaults(sampleProj), {});

      // 无效二进制路径覆盖应给出明确中文提示
      await assert.rejects(
        () => bridge2.updatePluginSettings({ codexBinaryOverride: path.join(dataDir, "missing-codex.exe") }),
        /不存在/,
      );
    } finally {
      await bridge2.close();
    }
  } finally {
    await bridge.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("CodexAcpBridge 支持图片附件透传与 watches 活跃联动状态探测", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-img-watch-"));
  const harness = createInMemoryAcpHarness();
  const bridge = new CodexAcpBridge({
    dataDir,
    defaultCwd: process.cwd(),
    createStream: harness.createStream,
  });

  try {
    const created = await bridge.startSession({ cwd: process.cwd(), title: "图片与监听测试" });
    const sessionId = created.sessionId;

    // 1. 测试图片 dataUrl 规范化后透传给 ACP session/prompt 并写入时间线
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    await bridge.sendPrompt({
      sessionId,
      prompt: "",
      images: [{ name: "pixel.png", dataUrl: `data:image/png;base64,${pngBase64}` }],
      wait: true,
    });

    const blocks = harness.getLastPromptBlocks();
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].type, "text");
    assert.equal(blocks[1].type, "image");
    assert.equal(blocks[1].mimeType, "image/png");
    assert.equal(blocks[1].data, pngBase64);

    const snap = await bridge.getSessionSnapshot(sessionId);
    const userItem = snap.timeline.find((i) => i.kind === "user");
    assert.equal(userItem.images.length, 1);
    assert.equal(userItem.images[0].name, "pixel.png");

    // 2. 测试 watches 存活进程探测与死锁清理
    const watchDir = path.join(dataDir, "watches");
    await fs.mkdir(watchDir, { recursive: true });
    await fs.writeFile(
      path.join(watchDir, "alive.json"),
      JSON.stringify({ pid: process.pid, sessions: [sessionId] }),
      "utf-8",
    );
    await fs.writeFile(
      path.join(watchDir, "dead.json"),
      JSON.stringify({ pid: 999999, sessions: ["sess_dead"] }),
      "utf-8",
    );

    const snapWatched = await bridge.getSessionSnapshot(sessionId);
    assert.equal(snapWatched.watchedByHost, true);

    const listWatched = await bridge.listSessions();
    const listed = listWatched.sessions.find((s) => s.sessionId === sessionId);
    assert.equal(listed.watchedByHost, true);

    // 无效 PID 锁文件应被自动清理
    const remainingWatches = await fs.readdir(watchDir);
    assert.deepEqual(remainingWatches, ["alive.json"]);
  } finally {
    await bridge.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("CodexAcpBridge 切号后自动隔离其他账号会话、阻止跨账号直连并生成完整 rollout 接力交接包", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-handover-"));
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "codex-home-handover-"));
  let currentEmail = "acctA@example.com";
  let currentAccountUuid = "acct-uuid-A";
  let currentModels = [
    { value: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
    { value: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
  ];
  let sessionCounter = 0;

  // 写入模拟 rollout JSONL（带 creator_account_id、注入包裹文本、真实任务目标、apply_patch 改动与 usage limit 报错）
  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "14");
  await fs.mkdir(rolloutDir, { recursive: true });
  const sessAId = "sess_acct_1";
  const rolloutPath = path.join(rolloutDir, `rollout-2026-12-14-${sessAId}.jsonl`);
  await fs.writeFile(
    rolloutPath,
    [
      JSON.stringify({
        timestamp: "2026-12-14T03:00:00Z",
        type: "session_meta",
        payload: {
          session_id: sessAId,
          cwd: process.cwd(),
          account_scoped: true,
          creator_account_id: "acct-uuid-A",
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-14T03:00:01Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "# AGENTS.md instructions for repo\n..." },
            { type: "input_text", text: "<environment_context>\n  <cwd>D:\\demo</cwd>\n</environment_context>" },
          ],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-14T03:00:02Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "完成阶段二：重构房间生成与导演预算，并运行双人回归测试" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-14T03:01:00Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "apply_patch",
          input: "*** Begin Patch\n*** Update File: Source/GameMode.cpp\n@@\n+int x = 1;\n*** End Patch",
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-14T03:02:00Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "已完成 20/35 房寻路验证，准备继续 4 人压力回归。" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-14T03:03:00Z",
        type: "event_msg",
        payload: {
          type: "task_complete",
          error: { message: "You’ve hit your usage limit. Try again later." },
        },
      }),
    ].join("\n"),
    "utf-8",
  );

  // 写入账号 A 的 auth.json
  await fs.writeFile(
    path.join(codexHome, "auth.json"),
    JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: currentAccountUuid } }),
    "utf-8",
  );

  const createStream = () => {
    const clientToAgent = new TransformStream();
    const agentToClient = new TransformStream();
    const mockAgent = createAcpAgent({ name: "mock-acct-agent" });

    mockAgent.onRequest(AGENT_METHODS.initialize, async () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "mock-codex", version: "1.0.0" },
      agentCapabilities: {},
    }));
    mockAgent.onRequest("authentication/status", undefined, async () => ({
      type: "chat-gpt",
      email: currentEmail,
    }));
    mockAgent.onRequest("session/options", undefined, async () => ({
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: currentModels[0].value,
          options: currentModels,
        },
      ],
      modes: {
        currentModeId: "agent",
        availableModes: [{ id: "agent", name: "Agent" }],
      },
    }));
    mockAgent.onRequest(AGENT_METHODS.session_new, async () => {
      sessionCounter += 1;
      return {
        sessionId: sessionCounter === 1 ? sessAId : `sess_acct_${sessionCounter}`,
        modes: { currentModeId: "agent", availableModes: [{ id: "agent", name: "Agent" }] },
        models: {
          currentModelId: currentModels[0].value,
          availableModels: currentModels.map((m) => ({ modelId: m.value, name: m.name })),
        },
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: currentModels[0].value,
            options: currentModels,
          },
        ],
      };
    });
    mockAgent.onRequest(AGENT_METHODS.session_list, async () => ({ sessions: [] }));
    mockAgent.onRequest(AGENT_METHODS.session_set_config_option, async () => ({}));

    const agentConn = mockAgent.connect({
      readable: clientToAgent.readable,
      writable: agentToClient.writable,
    });
    return {
      stream: { readable: agentToClient.readable, writable: clientToAgent.writable },
      dispose: () => agentConn.close(),
    };
  };

  const bridge = new CodexAcpBridge({
    dataDir,
    codexHome,
    defaultCwd: process.cwd(),
    createStream,
  });

  try {
    await bridge.getAuthStatus({ refresh: true });
    const createdA = await bridge.startSession({ cwd: process.cwd(), title: "阶段二任务" });
    assert.equal(createdA.sessionId, sessAId);
    assert.equal(createdA.accountId, "acct-uuid-A");
    assert.equal(createdA.isOtherAccount, false);

    // 切换到账号 B（且新账号不支持 gpt-6.3-astra）
    currentEmail = "acctB@example.com";
    currentAccountUuid = "acct-uuid-B";
    currentModels = [{ value: "gpt-5.3-codex", name: "GPT-5.3 Codex" }];
    await fs.writeFile(
      path.join(codexHome, "auth.json"),
      JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: currentAccountUuid } }),
      "utf-8",
    );

    await bridge.reconnect({ cwd: process.cwd(), refreshOptions: true });
    const listAfterSwitch = await bridge.listSessions();
    assert.equal(listAfterSwitch.currentAccountId, "acct-uuid-B");
    assert.equal(listAfterSwitch.otherAccountCount, 1);
    assert.equal(listAfterSwitch.activeSessionId, null);

    const oldRow = listAfterSwitch.sessions.find((s) => s.sessionId === sessAId);
    assert.equal(oldRow.isOtherAccount, true);

    // 禁止直接向其他账号会话续发消息
    await assert.rejects(
      () => bridge.sendPrompt({ sessionId: sessAId, prompt: "继续" }),
      /属于其他 Codex 账号/,
    );

    // 获取跨账号只读快照（应回填 rollout 预览与错误）
    const crossSnap = await bridge.getSessionSnapshot(sessAId, { hydrate: true });
    assert.equal(crossSnap.isOtherAccount, true);
    assert.match(crossSnap.lastError, /usage limit/i);
    assert.equal(crossSnap.timeline.some((i) => i.text.includes("重构房间生成")), true);

    // 准备交给 Antigravity 主导接力的交接包
    const handover = await bridge.prepareHandover({ sessionId: sessAId, mode: "full" });
    assert.equal(handover.isOtherAccount, true);
    assert.equal(handover.sourceAccountId, "acct-uuid-A");
    assert.equal(handover.currentAccountId, "acct-uuid-B");
    assert.equal(handover.modelStillSupported, false);
    assert.equal(handover.recommendedModelId, "gpt-5.3-codex");
    assert.deepEqual(handover.originalGoals, ["完成阶段二：重构房间生成与导演预算，并运行双人回归测试"]);
    assert.deepEqual(handover.modifiedFiles, ["Source/GameMode.cpp"]);
    assert.match(handover.handoverText, /Completed|已完成 20\/35 房寻路验证/);
    assert.match(handover.handoverText, /usage limit/i);
  } finally {
    await bridge.close();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(codexHome, { recursive: true, force: true });
  }
});

test("CodexAcpBridge 审批默认附带 10s 委托时间窗且支持 holdPermissionAutoDelegate 暂停", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-perm-delegate-"));
  const harness = createInMemoryAcpHarness({ requirePermission: true });
  const bridge = new CodexAcpBridge({
    dataDir,
    defaultCwd: process.cwd(),
    createStream: harness.createStream,
  });

  try {
    const settings = bridge.getPluginSettings();
    assert.equal(settings.permissionAutoDelegateSec, 10);

    const created = await bridge.startSession({ title: "审批委托测试", createdBy: "user" });
    const interrupted = await bridge.sendPrompt({
      sessionId: created.sessionId,
      prompt: "执行审批测试",
      wait: true,
      timeoutMs: 3000,
    });

    assert.equal(interrupted.outcome, "waiting_permission");
    const perm = interrupted.pendingPermissions[0];
    assert.equal(perm.delegateAfterMs, 10000);
    assert.equal(typeof perm.delegateAt, "number");
    assert.equal(perm.holdAutoDelegate, false);

    // 暂停自动代审后，事件文件与快照均应更新 holdAutoDelegate=true
    const held = await bridge.holdPermissionAutoDelegate({ permissionId: perm.permissionId });
    assert.equal(held.held, true);
    const snap = await bridge.getSessionSnapshot(created.sessionId);
    assert.equal(snap.pendingPermissions[0].holdAutoDelegate, true);
    assert.equal(snap.pendingPermissions[0].delegateAt, null);

    // 接管之后，过期的代理通知不能代用户确认。
    const decision = { permissionId: perm.permissionId, optionId: "allow_once" };
    await assert.rejects(bridge.respondPermission(decision), /用户已接管/);
    await bridge.respondPermission(decision, true);
    await new Promise((r) => setTimeout(r, 80));
  } finally {
    await bridge.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("listSessions 发现远端会话时优先采用 rollout 原始归属账号且识别后台委托防重标记", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-remote-meta-"));
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-remote-home-"));
  try {
    const sessOtherId = "sess_remote_other_acct";
    const sessDir = path.join(codexHome, "sessions", "2026", "12", "14");
    await fs.mkdir(sessDir, { recursive: true });
    await fs.writeFile(
      path.join(sessDir, `rollout-2026-12-14T10-00-00-${sessOtherId}.jsonl`),
      `${JSON.stringify({
        type: "session_meta",
        payload: {
          id: sessOtherId,
          cwd: process.cwd(),
          creator_account_id: "acct-owner-A",
          account_scoped: true,
        },
      })}\n`,
      "utf-8",
    );
    await fs.writeFile(
      path.join(codexHome, "auth.json"),
      JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "acct-current-B" } }),
      "utf-8",
    );

    const createStream = () => {
      const clientToAgent = new TransformStream();
      const agentToClient = new TransformStream();
      const mockAgent = createAcpAgent({ name: "mock-remote-meta" });
      mockAgent.onRequest(AGENT_METHODS.initialize, async () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: "mock-codex", version: "1.0.0" },
        agentCapabilities: {},
      }));
      mockAgent.onRequest("authentication/status", undefined, async () => ({
        type: "chat-gpt",
        email: "b@example.com",
      }));
      mockAgent.onRequest(AGENT_METHODS.session_list, async () => ({
        sessions: [{ sessionId: sessOtherId, title: "旧账号残留", cwd: process.cwd() }],
      }));
      const conn = mockAgent.connect({
        readable: clientToAgent.readable,
        writable: agentToClient.writable,
      });
      return {
        stream: { readable: agentToClient.readable, writable: clientToAgent.writable },
        dispose: () => conn.close(),
      };
    };

    const bridge = new CodexAcpBridge({
      dataDir,
      codexHome,
      defaultCwd: process.cwd(),
      createStream,
    });
    try {
      await bridge.getAuthStatus({ refresh: true });
      const list = await bridge.listSessions({ includeRemote: true });
      const remoteRow = list.sessions.find((s) => s.sessionId === sessOtherId);
      assert.equal(remoteRow.accountId, "acct-owner-A");
      assert.equal(remoteRow.isOtherAccount, true);

      // 验证跨账号会话支持本地安全重命名，且删除后同步清理磁盘事件文件
      const evPath = bridge.getTurnEventFilePath(sessOtherId);
      await fs.mkdir(path.dirname(evPath), { recursive: true });
      await fs.writeFile(evPath, JSON.stringify({ sessionId: sessOtherId, status: "completed" }), "utf-8");

      const renamed = await bridge.renameSession({ sessionId: sessOtherId, title: "重命名后的旧号会话" });
      assert.equal(renamed.title, "重命名后的旧号会话");

      // 当前账号缺失 configOptions 的持久化会话应自动用缓存选项补全
      bridge.cachedConfigOptions = [
        {
          id: "mode",
          category: "mode",
          type: "select",
          currentValue: "agent",
          options: [{ value: "agent", name: "Auto review" }],
        },
        {
          id: "model",
          category: "model",
          type: "select",
          currentValue: "gpt-6.3-astra",
          options: [{ value: "gpt-5.3-codex", name: "GPT-5.3 Codex" }],
        },
      ];
      bridge.persistedIndex.set("sess_own_persisted", {
        sessionId: "sess_own_persisted",
        title: "本账号恢复会话",
        cwd: process.cwd(),
        accountId: "acct-current-B",
        currentModeId: "agent",
        currentModelId: "gpt-5.3-codex/high",
      });
      const restoredSnap = await bridge.getSessionSnapshot("sess_own_persisted", { hydrate: false });
      assert.equal(restoredSnap.configOptions.find((o) => o.id === "model")?.currentValue, "gpt-5.3-codex");

      await bridge.deleteSession(sessOtherId);
      await new Promise((r) => setTimeout(r, 40));
      let evExists = true;
      try {
        await fs.access(evPath);
      } catch {
        evExists = false;
      }
      assert.equal(evExists, false);
    } finally {
      await bridge.close();
    }
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(codexHome, { recursive: true, force: true });
  }
});

test("子会话协商降级、消息合并、恢复与分叉注入以及严格插话", async t => {
  const bridge = new CodexAcpBridge({});
  t.after(() => bridge.close());
  const mcpServers = [{type:"http",name:"board",url:"http://127.0.0.1:1234",headers:[]}];
  const calls = [];
  const harness = createInMemoryAcpHarness({calls, rejectSubagents:true});
  bridge.createStream = harness.createStream;
  const {sessionId} = await bridge.startSession({mcpServers});
  assert.deepEqual(calls[0].clientCapabilities.subagents,{});
  assert.equal(calls[1].clientCapabilities.subagents,undefined);
  assert.deepEqual(calls[2].mcpServers,mcpServers);
  const update = value => bridge._handleSessionUpdate({sessionId,update:value});
  update({sessionUpdate:"subagent_update",sessionId:"child",title:"分析"});
  update({sessionUpdate:"session_message",messageId:"m",senderSessionId:"child"});
  for (const text of ["一","二"]) update({sessionUpdate:"session_message_chunk",messageId:"m",content:{type:"text",text}});
  const snap = await bridge.getSessionSnapshot(sessionId);
  assert.equal(snap.subagents[0].sessionId,"child");
  assert.equal(snap.timeline.at(-1).text,"一二");
  await bridge.forkSession({sessionId,mcpServers});
  assert.deepEqual(calls.at(-1).mcpServers,mcpServers);
  const session = bridge.sessions.get(sessionId);
  session.live = false;
  await bridge.ensureLiveSession(sessionId);
  assert.deepEqual(calls.at(-1).mcpServers,mcpServers);
  session.activeTurn = {turnId:"t"};
  await bridge.steerSession({sessionId,prompt:"继续",strictIdle:true});
  assert.equal(calls.at(-1)._meta.steering.idleBehavior,"promptRequired");
  session.activeTurn = null;
});

test("重连不关闭看板或遗失会话注入，最终关闭才释放端口", async t => {
  const bridge = new CodexAcpBridge({createStream:()=>createInMemoryAcpHarness().createStream()});
  t.after(()=>bridge.close());
  const board = await bridge.boardMcpServer.issue("test","member");
  const {sessionId} = await bridge.startSession({mcpServers:[board]});
  await bridge.reconnect({refreshOptions:false});
  assert.equal((await fetch(board.url)).status,401);
  assert.equal(bridge.sessionServers.get(sessionId)[0].url,board.url);
  await bridge.close();
  await assert.rejects(fetch(board.url));
});

test("协作成员审批期间保持槽位并在批准后回到等待", async t => {
  const {createStream} = createInMemoryAcpHarness({requirePermission:true});
  const bridge = new CodexAcpBridge({createStream});
  t.after(()=>bridge.close());
  const m = bridge.swarmManager;
  const {swarmId} = await m.create({goal:"检查",workers:[{name:"reviewer"}]});
  const session = bridge.sessions.get("sess_mock_1");
  for (let i=0; !session.pendingPermissions.length && i<50; i++) await new Promise(r=>setTimeout(r,10));
  assert.equal((await m.get(swarmId)).workers[0].state,"waiting_permission");
  const msg = await m.post(swarmId,{to:"reviewer",body:"等待"});
  assert.equal(msg.delivery,"pending_approval");
  const {promise} = session.activeTurn;
  await bridge.respondPermission({permissionId:session.pendingPermissions[0].permissionId,optionId:"allow_once"});
  await promise;
  assert.equal((await m.get(swarmId)).workers[0].state,"waiting");
});

test("CodexAcpBridge 支持生图工具与流式图片落盘、裁剪 rawOutput、回传摘要及安全按需读图", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-img-gen-"));
  const dataDir = path.join(root, "data");
  const cwd = path.join(root, "repo");
  const outsideFile = path.join(root, "outside-secret.png");
  const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=".repeat(32);
  const tinyPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  await fs.mkdir(cwd, { recursive: true });
  await fs.writeFile(outsideFile, Buffer.from(tinyPngBase64, "base64"));
  await fs.writeFile(path.join(cwd, "local-diagram.png"), Buffer.from(tinyPngBase64, "base64"));

  const harness = createInMemoryAcpHarness();
  const bridge = new CodexAcpBridge({
    dataDir,
    defaultCwd: cwd,
    createStream: harness.createStream,
  });
  t.after(async () => {
    await bridge.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const { sessionId } = await bridge.startSession({ cwd, title: "生图测试" });
  const session = bridge.sessions.get(sessionId);
  session.activeTurn = { turnId: "turn_gen_1", startedAt: Date.now(), turnStartIndex: session.timeline.length };

  // 1. 模拟 codex-acp ImageGenerationReporter 发送的 tool_call 与 completed update
  bridge._handleSessionUpdate({
    sessionId,
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "img_call_1",
      kind: "other",
      title: "Image generation",
      status: "in_progress",
      rawInput: { id: "img_call_1" },
    },
  });
  bridge._handleSessionUpdate({
    sessionId,
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "img_call_1",
      status: "completed",
      content: [
        { type: "content", content: { type: "text", text: "Revised prompt: cyberpunk cat in neon rain" } },
        { type: "content", content: { type: "image", data: pngBase64, mimeType: "image/png" } },
      ],
      rawOutput: {
        status: "completed",
        revisedPrompt: "cyberpunk cat in neon rain",
        result: pngBase64,
      },
    },
  });
  const afterFirstUpdate = session.timeline.find((i) => i.toolCallId === "img_call_1");
  assert.match(String(afterFirstUpdate.rawOutput?.result || ""), /image base64 omitted/);

  // 二次空内容更新应幂等保留，不丢失或重复生成文件
  bridge._handleSessionUpdate({
    sessionId,
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "img_call_1",
      status: "completed",
      rawOutput: { status: "completed", revisedPrompt: "cyberpunk cat in neon rain" },
    },
  });

  // 2. 模拟只读 view_image 工具（不应混入本轮生成图产物）
  bridge._handleSessionUpdate({
    sessionId,
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "view_call_1",
      kind: "read",
      title: "View Image local-diagram.png",
      status: "completed",
      content: [{ type: "content", content: { type: "resource_link", name: "local-diagram.png", uri: "local-diagram.png" } }],
    },
  });

  // 3. 模拟 agent_message_chunk 直接输出文本 + 图片块
  bridge._handleSessionUpdate({
    sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已为您生成配图：" } },
  });
  bridge._handleSessionUpdate({
    sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "image", data: tinyPngBase64, mimeType: "image/png" } },
  });

  const summary = buildTurnSummary(session, 0, "turn_gen_1");
  session.lastTurnId = "turn_gen_1";
  session.lastTurnSummary = summary;
  session.activeTurn = null;

  assert.equal(summary.generatedImages.length, 2);
  assert.equal(summary.generatedImages[0].revisedPrompt, "cyberpunk cat in neon rain");
  assert.ok(summary.generatedImages[0].path);
  const diskStat = await fs.stat(summary.generatedImages[0].path);
  assert.ok(diskStat.size > 0);
  assert.doesNotMatch(JSON.stringify(session.timeline), new RegExp(pngBase64.slice(0, 120)));

  const toolItem = session.timeline.find((i) => i.toolCallId === "img_call_1");
  const imgContent = toolItem.content.find((c) => c.type === "image");
  assert.ok(imgContent.imageId);
  assert.equal(imgContent.path, summary.generatedImages[0].path);

  // 4. 校验安全按需读取：允许 imageId、工作区相对图片路径；拒绝工作区外越权读取
  const byId = await bridge.readSessionImage({ sessionId, imageId: imgContent.imageId });
  assert.ok(byId.dataUrl.startsWith("data:image/png;base64,"));

  const byRel = await bridge.readSessionImage({ sessionId, path: "./local-diagram.png" });
  assert.equal(byRel.dataUrl, `data:image/png;base64,${tinyPngBase64}`);

  await assert.rejects(
    bridge.readSessionImage({ sessionId, path: outsideFile }),
    /无权读取/,
  );
});

test("CodexAcpBridge 捕获终端输出流、退出码、上下文压缩、新版计划、通知与标题更新", async (t) => {
  const bridge = new CodexAcpBridge({ createStream: () => createInMemoryAcpHarness().createStream() });
  t.after(() => bridge.close());
  const { sessionId } = await bridge.startSession({ title: "初始标题" });
  const session = bridge.sessions.get(sessionId);
  session.activeTurn = { turnId: "t_native", startedAt: Date.now(), turnStartIndex: session.timeline.length };

  const emit = (update) => bridge._handleSessionUpdate({ sessionId, update });
  emit({
    sessionUpdate: "tool_call",
    toolCallId: "cmd_1",
    kind: "execute",
    title: "Run tests",
    status: "in_progress",
    rawInput: { command: "npm test", cwd: "D:/demo" },
  });
  emit({
    sessionUpdate: "tool_call_update",
    toolCallId: "cmd_1",
    _meta: { terminal_output_delta: { data: "line1\n", terminal_id: "cmd_1" } },
  });
  emit({
    sessionUpdate: "tool_call_update",
    toolCallId: "cmd_1",
    status: "failed",
    _meta: {
      terminal_output_delta: { data: "line2\n", terminal_id: "cmd_1" },
      terminal_exit: { exit_code: 2, signal: null, terminal_id: "cmd_1" },
    },
  });
  emit({ sessionUpdate: "plan_update", plan: { type: "markdown", planId: "p1", content: "- 步骤一\n- 步骤二" } });
  emit({ sessionUpdate: "plan_removed", planId: "p1" });
  emit({ sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" });
  emit({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" });
  emit({ sessionUpdate: "notice", level: "warning", text: "模型上下文接近上限" });
  emit({ sessionUpdate: "session_info_update", title: "自动生成的新标题" });

  const cmdItem = session.timeline.find((i) => i.toolCallId === "cmd_1");
  assert.equal(cmdItem.terminalOutput, "line1\nline2\n");
  assert.equal(cmdItem.exitCode, 2);
  const planItem = session.timeline.find((i) => i.kind === "plan" && i.planId === "p1");
  assert.equal(planItem.planType, "markdown");
  assert.equal(planItem.removed, true);
  const cmpItem = session.timeline.find((i) => i.kind === "compaction");
  assert.equal(cmpItem.status, "completed");
  const noticeItem = session.timeline.find((i) => i.kind === "notice");
  assert.equal(noticeItem.level, "warning");
  assert.match(noticeItem.text, /接近上限/);
  assert.equal(session.title, "自动生成的新标题");
});

test("CodexAcpBridge 支持 @ 文件引用透传、工作区文件枚举与会话归档持久化", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-native-"));
  const dataDir = path.join(root, "data");
  const cwd = path.join(root, "workspace");
  await fs.mkdir(path.join(cwd, "src"), { recursive: true });
  await fs.mkdir(path.join(cwd, "node_modules", "pkg"), { recursive: true });
  await fs.writeFile(path.join(cwd, "src", "player.ts"), "export const hp = 100;\n", "utf-8");
  await fs.writeFile(path.join(cwd, "node_modules", "pkg", "ignored.js"), "ignored", "utf-8");

  const harness = createInMemoryAcpHarness();
  const bridge = new CodexAcpBridge({ dataDir, defaultCwd: cwd, createStream: harness.createStream });
  t.after(async () => {
    await bridge.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const { sessionId } = await bridge.startSession({ cwd, title: "原生引用与归档" });
  const filesRes = await bridge.listWorkspaceFiles({ sessionId, query: "play" });
  assert.equal(filesRes.files.length, 1);
  assert.equal(filesRes.files[0].relPath, "src/player.ts");
  assert.equal((await bridge.listWorkspaceFiles({ sessionId, query: "ignored" })).files.length, 0);

  await bridge.sendPrompt({
    sessionId,
    prompt: "请检查这个文件",
    mentions: [{ name: "player.ts", path: path.join(cwd, "src", "player.ts") }],
    wait: true,
  });
  const blocks = harness.getLastPromptBlocks();
  assert.equal(blocks[0].type, "text");
  assert.equal(blocks[1].type, "resource_link");
  assert.equal(blocks[1].name, "player.ts");
  assert.match(blocks[1].uri, /^file:\/\//);
  const userItem = (await bridge.getSessionSnapshot(sessionId)).timeline.find((i) => i.kind === "user");
  assert.equal(userItem.mentions[0].name, "player.ts");

  await bridge.manageProject({ action: "archive_session", sessionId });
  assert.equal(bridge.projectPrefs.archivedSessions.includes(sessionId), true);
  await bridge.manageProject({ action: "unarchive_session", sessionId });
  assert.equal(bridge.projectPrefs.archivedSessions.includes(sessionId), false);
});

test("respondPermission 拒绝时附带 reason 会记录并自动回喂引导说明", async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-deny-"));
  const harness = createInMemoryAcpHarness({ requirePermission: true });
  const bridge = new CodexAcpBridge({ dataDir, defaultCwd: dataDir, createStream: harness.createStream });
  t.after(async () => {
    await bridge.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  const { sessionId } = await bridge.startSession({ cwd: dataDir, title: "拒批引导测试" });
  const steeredPrompts = [];
  bridge.steerSession = async (args) => {
    steeredPrompts.push(args);
    return { sessionId: args.sessionId, turnId: args.expectedTurnId, steered: true };
  };

  const first = await bridge.sendPrompt({ sessionId, prompt: "执行受限操作", wait: true });
  assert.equal(first.outcome, "waiting_permission");
  const perm = first.pendingPermissions[0];
  const rejectOpt = perm.options.find((o) => /reject|deny/i.test(String(o.kind || "")));
  const res = await bridge.respondPermission({
    permissionId: perm.permissionId,
    ...(rejectOpt ? { optionId: rejectOpt.optionId } : { cancel: true }),
    reason: "请改为只读查看文件，不要修改配置",
  });
  assert.equal(res.reasonInjected, true);
  assert.equal(steeredPrompts.length, 1);
  assert.match(steeredPrompts[0].prompt, /审批拒绝说明/);
  assert.match(steeredPrompts[0].prompt, /改为只读查看文件/);
});
