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
import { CodexAcpBridge } from "../server/acp-client.mjs";

/**
 * 构建基于内存双向流（MessageChannel/TransformStream）的 mock ACP Agent。
 */
function createInMemoryAcpHarness({ requirePermission = false } = {}) {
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

  let steeredText = null;
  let currentMode = "workspace-write";
  let cancelled = false;

  const mockAgent = createAcpAgent({ name: "mock-codex-acp" });

  mockAgent.onRequest(AGENT_METHODS.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: "mock-codex", version: "1.0.0" },
    agentCapabilities: {},
  }));

  mockAgent.onRequest(AGENT_METHODS.session_new, async () => ({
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
    const promptText = ctx.params.prompt.map((b) => b.text).join("");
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
    steeredText = ctx.params.prompt.map((b) => b.text).join("");
    return {};
  });

  mockAgent.onNotification(AGENT_METHODS.session_cancel, async () => {
    cancelled = true;
  });

  mockAgent.onRequest("_session/rename", undefined, async () => ({}));
  mockAgent.onRequest("_session/archive", undefined, async () => ({}));
  mockAgent.onRequest(AGENT_METHODS.session_delete, async () => ({}));
  mockAgent.onRequest("session/fork", undefined, async () => ({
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

  const agentConn = mockAgent.connect(agentStream);

  return {
    createStream: () => ({
      stream: clientStream,
      dispose: () => agentConn.close(),
    }),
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
