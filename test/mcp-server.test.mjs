// codex-bridge MCP Server 集成测试：通过 InMemoryTransport 验证资源读取、入口工具与共享会话协作流程。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  agent as createAcpAgent,
} from "@agentclientprotocol/sdk";
import { CodexAcpBridge } from "../server/acp-client.mjs";
import { APP_URI, createCodexBridgeServer } from "../server/index.mjs";

function createMockStreamFactory({starts,prompts,hold}={}) {
  return () => {
    const clientToAgent = new TransformStream();
    const agentToClient = new TransformStream();

    const mockAgent = createAcpAgent({ name: "mock-codex" });
    mockAgent.onRequest(AGENT_METHODS.initialize, async () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "mock-codex", version: "1.0.0" },
      agentCapabilities: {},
    }));
    mockAgent.onRequest("authentication/status", undefined, async () => ({
      type: "chat-gpt",
      email: "mock@example.com",
    }));
    mockAgent.onRequest("account/rateLimits/read", undefined, async () => ({
      ordinaryUsageAllowed: true,
      rateLimits: {
        limitId: "codex",
        planType: "plus",
        primary: { usedPercent: 8, windowDurationMins: 300, resetsAt: 1797178673 },
        secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1797654287 },
      },
    }));
    mockAgent.onRequest("session/options", undefined, async () => ({
      modes: {
        currentModeId: "workspace-write",
        availableModes: [{ id: "workspace-write", name: "Workspace Write" }],
      },
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "gpt-5.3-codex",
          options: [{ value: "gpt-5.3-codex", name: "GPT-5.3 Codex" }],
        },
      ],
    }));
      let seq = 1;
      mockAgent.onRequest(AGENT_METHODS.session_new, async ({params}) => {
        starts?.push(params);
        const sid = seq === 1 ? "sess_mcp_1" : `sess_mcp_${seq}`;
        seq += 1;
        return {
          sessionId: sid,
          modes: {
            currentModeId: "workspace-write",
            availableModes: [
              { id: "workspace-write", name: "Workspace Write" },
              { id: "agent", name: "Auto review" },
              { id: "read-only", name: "Read-only" },
            ],
          },
          models: {
            currentModelId: "gpt-5.3-codex",
            availableModels: [{ modelId: "gpt-5.3-codex", name: "GPT-5.3 Codex" }],
          },
          configOptions: [],
        };
      });
    mockAgent.onRequest(AGENT_METHODS.session_set_mode, async () => ({}));
    mockAgent.onRequest(AGENT_METHODS.session_prompt, async (ctx) => {
      prompts?.push(ctx.params);
      if (hold && ctx.params.sessionId === "sess_mcp_1") await hold.promise;
      const promptText = ctx.params.prompt.map((b) => b.text).join("");
      await ctx.client.notify(CLIENT_METHODS.session_update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Codex 回复：${promptText}` },
        },
      });
      return { stopReason: "end_turn" };
    });
    mockAgent.onRequest(AGENT_METHODS.session_close, async () => ({}));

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
}

test("MCP Server 暴露侧边栏 UI 资源、入口元信息及完整会话工具", async () => {
  const bridge = new CodexAcpBridge({
    defaultCwd: process.cwd(),
    createStream: createMockStreamFactory(),
  });
  const { server } = createCodexBridgeServer({ bridge, defaultCwd: process.cwd() });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-host", version: "1.0.0" });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const resources = await client.listResources();
    const uiRes = resources.resources.find((r) => r.uri === APP_URI);
    assert.ok(uiRes, "应注册 ui://codex-bridge/app.html 资源");
    assert.equal(uiRes.mimeType, "text/html;profile=mcp-app");

    const htmlRead = await client.readResource({ uri: APP_URI });
    assert.equal(htmlRead.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.ok(htmlRead.contents[0].text.includes("<script type=\"module\">"));
    assert.ok(htmlRead.contents[0].text.includes("swarmView"), "内置前端产物应包含 Swarm 看板容器");
    assert.ok(htmlRead.contents[0].text.includes("codex_app_swarm"), "内置前端产物应集成 Swarm 聚合接口");

    const tools = await client.listTools();
    const openTool = tools.tools.find((t) => t.name === "codex_open_panel");
    assert.ok(openTool);
    assert.equal(openTool._meta?.ui?.resourceUri, APP_URI);
    assert.equal(openTool._meta?.["ui/resourceUri"], APP_URI);
    assert.deepEqual(
      openTool._meta?.["com.google.antigravity/ui"]?.entrypoints?.map((e) => e.type),
      ["aux_pane", "global"],
    );

    // 模拟从侧边栏入口用空参数 {} 启动
    const openRes = await client.callTool({ name: "codex_open_panel", arguments: {} });
    assert.equal(openRes.structuredContent.sessions.length, 0);

    // 确认新增了 codex_worktree 工具
    assert.ok(tools.tools.some((t) => t.name === "codex_worktree"), "应注册 codex_worktree 工具");

    // 默认不传 wait 时走异步事件驱动派发，返回 turnId 与 waitCommand
    const asyncSendRes = await client.callTool({
      name: "codex_send_prompt",
      arguments: { prompt: "异步检查接口", author: "model" },
    });
    assert.equal(asyncSendRes.structuredContent.started, true);
    assert.ok(asyncSendRes.structuredContent.turnId);
    assert.match(asyncSendRes.structuredContent.waitCommand, /wait-turn\.mjs/);

    // 等待异步回合完成后再测试同步 wait: true
    for (let i = 0; i < 30; i++) {
      const snap = await client.callTool({
        name: "codex_get_session",
        arguments: { sessionId: asyncSendRes.structuredContent.sessionId },
      });
      if (snap.structuredContent.session?.status === "idle") break;
      await new Promise((r) => setTimeout(r, 20));
    }

    // 显式传 wait: true 时保留同步兼容返回
    const sendRes = await client.callTool({
      name: "codex_send_prompt",
      arguments: {
        sessionId: asyncSendRes.structuredContent.sessionId,
        prompt: "检查接口设计",
        author: "model",
        wait: true,
      },
    });
    assert.equal(sendRes.structuredContent.assistantText, "Codex 回复：检查接口设计");

    // UI 轮询共享状态可以看到模型刚创建的会话与消息
    const appSnap = await client.callTool({ name: "codex_app_snapshot", arguments: {} });
    assert.equal(appSnap.structuredContent.sessions.length, 1);
    assert.equal(appSnap.structuredContent.session.createdBy, "model");
  } finally {
    await bridge.close();
    await client.close();
    await server.close();
  }
});

test("record-workspace 钩子正确记录当前对话工作区并被 MCP Server 读取", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-ws-"));
  const pluginRoot = path.resolve(process.cwd());
  const hookScript = path.join(pluginRoot, "hooks", "record-workspace.mjs");
  const expectedWs = path.resolve("d:/HYProject/ReuseProtocol");

  try {
    const stdout = execFileSync(process.execPath, [hookScript], {
      input: JSON.stringify({
        conversationId: "conv_1",
        workspacePaths: [expectedWs],
        cwd: expectedWs,
      }),
      env: {
        ...process.env,
        PLUGIN_ROOT: pluginRoot,
        PLUGIN_DATA: dataDir,
      },
      encoding: "utf-8",
    });
    assert.deepEqual(JSON.parse(stdout.trim()), {});

    const bridge = new CodexAcpBridge({
      dataDir,
      defaultCwd: pluginRoot,
      createStream: createMockStreamFactory(),
    });
    const { server } = createCodexBridgeServer({ bridge, defaultCwd: pluginRoot });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-host", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const snap = await client.callTool({ name: "codex_app_snapshot", arguments: {} });
      assert.equal(snap.structuredContent.defaultCwd, expectedWs);
      assert.deepEqual(snap.structuredContent.workspaceRoots, [expectedWs]);

      const reconn = await client.callTool({ name: "codex_app_reconnect", arguments: {} });
      assert.equal(reconn.structuredContent.connected, true);

      const limits = await client.callTool({
        name: "codex_app_rate_limits",
        arguments: { forceRefresh: true },
      });
      assert.equal(limits.structuredContent.rateLimits?.primary?.leftPercent, 92);
      assert.equal(limits.structuredContent.rateLimits?.secondary?.leftPercent, 88);
      assert.equal(limits.structuredContent.rateLimits?.planType, "plus");

      const settingsUpdate = await client.callTool({
        name: "codex_app_settings",
        arguments: {
          action: "update",
          settings: { defaultModeId: "read-only", autoHandoffDefault: true, showQuota: false },
        },
      });
      assert.equal(settingsUpdate.structuredContent.pluginSettings.defaultModeId, "read-only");
      assert.equal(settingsUpdate.structuredContent.pluginSettings.autoHandoffDefault, true);
      assert.equal(settingsUpdate.structuredContent.pluginSettings.showQuota, false);

      const settingsReset = await client.callTool({
        name: "codex_app_settings",
        arguments: { action: "reset" },
      });
      assert.equal(settingsReset.structuredContent.pluginSettings.defaultModeId, "agent");
      assert.equal(settingsReset.structuredContent.pluginSettings.showQuota, true);

      const started = await client.callTool({
        name: "codex_start_session",
        arguments: { cwd: expectedWs, title: "交接测试会话" },
      });
      const sid = started.structuredContent.session.sessionId;
      await client.callTool({
        name: "codex_send_prompt",
        arguments: { sessionId: sid, prompt: "检查关卡生成逻辑", wait: true },
      });
      const handoverRes = await client.callTool({
        name: "codex_prepare_handover",
        arguments: { sessionId: sid },
      });
      assert.equal(handoverRes.structuredContent.handover.sessionId, sid);
      assert.match(handoverRes.content[0].text, /检查关卡生成逻辑/);
      assert.equal("rolloutPath" in handoverRes.structuredContent.handover, false);
      assert.equal("sourceAccountEmail" in handoverRes.structuredContent.handover, false);
      const full = await client.callTool({ name: "codex_prepare_handover", arguments: { sessionId: sid, mode: "full" } });
      assert.deepEqual(full.structuredContent.handover.originalGoals, ["检查关卡生成逻辑"]);

      await bridge.accountManager.load();
      bridge.accountManager.accounts.set("acct_test_1", {
        id: "acct_test_1",
        accountId: "acct_test_1",
        authMode: "chatgpt",
        email: "demo@example.com",
        planType: "plus",
        alias: "测试账号",
        lastRateLimits: {
          planType: "plus",
          primary: { leftPercent: 92, resetsAtMs: Date.now() + 2 * 3600_000 },
          secondary: { leftPercent: 88, resetsAtMs: Date.now() + 2 * 86400_000 },
          updatedAt: Date.now(),
        },
      });
      await bridge.accountManager.save();

      const acctsList = await client.callTool({
        name: "codex_list_accounts",
        arguments: { refreshRateLimits: true },
      });
      assert.equal(Array.isArray(acctsList.structuredContent.accounts), true);
      assert.equal(typeof acctsList.structuredContent.refreshedCount, "number");
      assert.match(acctsList.content[0].text, /5h=92%/);
      assert.match(acctsList.content[0].text, /周=88%/);
      assert.match(acctsList.content[0].text, /重置 /);
      assert.match(acctsList.content[0].text, /更新=/);

      const appAccts = await client.callTool({
        name: "codex_app_accounts",
        arguments: { action: "list" },
      });
      assert.equal(Array.isArray(appAccts.structuredContent.accountsData.accounts), true);

      const appAcctsRefresh = await client.callTool({
        name: "codex_app_accounts",
        arguments: { action: "refresh_rate_limits" },
      });
      assert.equal(typeof appAcctsRefresh.structuredContent.refreshedCount, "number");
      assert.equal(Array.isArray(appAcctsRefresh.structuredContent.accountsData.accounts), true);

      // 显式模式与调用者身份无关，未指定模式沿用默认值。
      const modelStart = await client.callTool({
        name: "codex_start_session",
        arguments: { cwd: expectedWs, title: "显式模式测试", modeId: "workspace-write" },
      });
      assert.equal(modelStart.structuredContent.session.modes.currentModeId, "workspace-write");
      assert.equal(modelStart.structuredContent.session.requestedMode, "workspace-write");
      assert.equal(modelStart.structuredContent.session.effectiveMode, "workspace-write");

      const modelReadOnly = await client.callTool({
        name: "codex_start_session",
        arguments: { cwd: expectedWs, title: "只读测试", modeId: "read-only" },
      });
      assert.equal(modelReadOnly.structuredContent.session.modes.currentModeId, "read-only");

      const userManual = await client.callTool({
        name: "codex_start_session",
        arguments: {
          cwd: expectedWs,
          title: "用户手选确认",
          modeId: "workspace-write",
          createdBy: "user",
        },
      });
      assert.equal(userManual.structuredContent.session.modes.currentModeId, "workspace-write");

      // 验证 codex_send_prompt 传入 title 时（即使已有活跃会话）也会一键新建独立会话并派发，省掉一轮 codex_start_session
      const oneShot = await client.callTool({
        name: "codex_send_prompt",
        arguments: {
          cwd: expectedWs,
          title: "一键派发任务",
          prompt: "检查打包脚本",
          wait: true,
        },
      });
      assert.notEqual(oneShot.structuredContent.sessionId, userManual.structuredContent.session.sessionId);
      const oneShotSnap = await client.callTool({
        name: "codex_get_session",
        arguments: { sessionId: oneShot.structuredContent.sessionId },
      });
      assert.equal(oneShotSnap.structuredContent.session.title, "一键派发任务");
      assert.equal(oneShotSnap.structuredContent.session.modes.currentModeId, "agent");
      const card = oneShotSnap.structuredContent.session;
      assert.match(card.card.RESULT, /检查打包脚本/);
      assert.equal(card.timeline, undefined);
      assert.equal(oneShot.structuredContent.effectiveMode, "agent");
      const stale = await client.callTool({ name: "codex_send_prompt", arguments: {
        sessionId: card.sessionId, expectedTurnId: card.turnId, intent: "steer_only", prompt: "迟到的纠偏",
      } });
      assert.equal(stale.structuredContent.status, "turn_already_finished");
      const history = await client.callTool({ name: "codex_get_session", arguments: {
        sessionId: card.sessionId, turnId: card.turnId, view: "timeline", afterEventSeq: 0, maxChars: 900,
      } });
      assert.deepEqual(history.structuredContent.session.timeline.map((i) => i.kind), ["user", "assistant"]);

      // 在同一批中混合成功、参数错误、重复请求，错误项仍保留在等待队列。
      const live = bridge.sessions.get(card.sessionId);
      live.activeTurn = { turnId: "batch", turnStartIndex: live.timeline.length };
      const pending = ["first", "second"].map((toolCallId) => bridge._handlePermissionRequest({
        sessionId: live.sessionId, toolCall: { toolCallId, kind: "execute" },
        options: [{ optionId: "once", kind: "allow_once" }],
      }));
      const [first, second] = live.pendingPermissions;
      const decision = { permissionId: first.permissionId, optionId: "once", turnId: "batch" };
      const batch = await client.callTool({ name: "codex_resolve_permissions", arguments: {
        decisions: [decision, { permissionId: second.permissionId, optionId: "invalid" }, decision],
      } });
      assert.equal(batch.structuredContent.resolved, 1);
      assert.deepEqual(batch.structuredContent.results.map((r) => r.outcome), ["selected", "error", "already_resolved"]);
      assert.deepEqual(live.pendingPermissions, [second]);
      await bridge.respondPermission({ permissionId: second.permissionId, cancel: true });
      assert.deepEqual((await Promise.all(pending)).map((p) => p.outcome.outcome), ["selected", "cancelled"]);
      const stats = await client.callTool({ name: "codex_permission_stats", arguments: {} });
      assert.equal(stats.structuredContent.counts.review_execution, 2);
    } finally {
      await bridge.close();
      await client.close();
      await server.close();
    }
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("三成员真实工作树和回环看板唤醒，主工具与面板均不暴露令牌", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"swarm-loop-"));
  const cwd = path.join(root,"repo");
  const dataDir = path.join(root,"data");
  const starts = [], prompts = [];
  const hold = Promise.withResolvers();
  const createStream = createMockStreamFactory({starts,prompts,hold});
  const bridge = new CodexAcpBridge({defaultCwd:cwd,dataDir,createStream});
  const {server} = createCodexBridgeServer({bridge,defaultCwd:cwd});
  const client = new Client({name:"host",version:"1"});
  const board = new Client({name:"reviewer",version:"1"});
  t.after(async () => {
    hold.resolve();
    await board.close();
    await client.close();
    await server.close();
    await bridge.close();
    await fs.rm(root,{recursive:true,force:true,maxRetries:5});
  });
  execFileSync("git",["clone","--local","--shared",process.cwd(),cwd],{windowsHide:true,stdio:"ignore"});
  const [a,b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a),client.connect(b)]);
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.find(x=>x.name==="codex_app_swarm")?._meta.ui.visibility,["app"]);
  assert.deepEqual(tools.find(x=>x.name==="codex_app_read_image")?._meta.ui.visibility,["app"]);
  assert.deepEqual(tools.find(x=>x.name==="codex_app_list_files")?._meta.ui.visibility,["app"]);
  assert.deepEqual(tools.find(x=>x.name==="codex_app_workspace_changes")?._meta.ui.visibility,["app"]);
  const appHtml = await fs.readFile(path.join(process.cwd(), "ui", "dist", "app.html"), "utf-8");
  assert.match(appHtml, /codex_app_read_image/);
  assert.match(appHtml, /codex_app_list_files/);
  assert.match(appHtml, /codex_app_workspace_changes/);
  assert.match(appHtml, /changesDrawer/);
  assert.match(appHtml, /fastModePill/);
  assert.match(appHtml, /timelineSearchBar/);
  assert.match(appHtml, /archiveSessionBtn/);
  assert.match(appHtml, /generated-images-grid/);
  assert.match(appHtml, /md-inline-img/);
  assert.match(appHtml, /swarmReqStrip/);
  assert.match(appHtml, /data-swarm-reply-to/);
  assert.match(appHtml, /data-swarm-nudge-worker/);
  assert.match(appHtml, /lastTurnSummary\?\.generatedImages/);
  assert.match(appHtml, /term-card/);
  assert.match(appHtml, /diff-card/);
  assert.match(appHtml, /usage-ring/);
  assert.match(appHtml, /compaction-divider/);
  assert.match(appHtml, /data-edit-prompt/);
  const imgTarget = path.join(cwd, "sample-output.png");
  await fs.writeFile(imgTarget, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
  const readImgRes = await client.callTool({ name: "codex_app_read_image", arguments: { path: imgTarget } });
  assert.match(readImgRes.structuredContent.image.dataUrl, /^data:image\/png;base64,/);
  const filesToolRes = await client.callTool({ name: "codex_app_list_files", arguments: { cwd, query: "sample-output" } });
  assert.equal(filesToolRes.structuredContent.files.some((f) => f.relPath === "sample-output.png"), true);
  const changesToolRes = await client.callTool({ name: "codex_app_workspace_changes", arguments: { cwd } });
  assert.equal(changesToolRes.structuredContent.isGitRepo, true);
  assert.equal(changesToolRes.structuredContent.files.some((f) => f.path === "sample-output.png"), true);
  await assert.rejects(bridge.getWorkspaceChanges({ cwd, file: "../outside.txt" }), /无权读取/);
  const call = async (name,args={}) => {
    const r = await client.callTool({name:"codex_"+name,arguments:args});
    assert.ok(!r.isError,r.content[0].text);
    for (const p of starts) assert.ok(!JSON.stringify(r).includes(p.mcpServers[0].headers[0].value));
    return r.structuredContent;
  };
  const {swarmId} = await call("swarm_create",{goal:"隔离审核",cwd,workers:[
    {name:"reviewer",workspace:"inherit"},
    {name:"builder",workspace:"branch",tasks:["甲","乙"]},
  ]});
  assert.ok(swarmId);
  const app = (action,args={})=>call("app_swarm",{swarmId,action,...args});
  const get = async () => (await app("get")).swarm;
  assert.equal(starts.length,3);
  const view = await get();
  assert.deepEqual(view.workers.map(w=>w.name),["reviewer","builder-1","builder-2"]);
  assert.equal(view.tasks.length,3);
  assert.deepEqual(view.pendingPermissions,[]);
  assert.equal(starts[0].cwd,cwd);
  assert.notEqual(starts[1].cwd,starts[2].cwd);
  await fs.writeFile(path.join(starts[1].cwd,"only.txt"),"隔离");
  for (const i of [0,2]) await assert.rejects(fs.access(path.join(starts[i].cwd,"only.txt")));
  const {url,headers} = starts[0].mcpServers[0];
  await board.connect(new StreamableHTTPClientTransport(new URL(url),{requestInit:{headers:{"x-swarm-token":headers[0].value}}}));
  const wait = await call("swarm_wait",{swarmId,mode:"any",timeoutSec:2,autoDelegateSec:15});
  assert.match(wait.waitCommand,/--auto-delegate-sec 15/);
  assert.match(wait.waitCommand,/--target .*sess_mcp_1@turn_/);
  const before = await get();
  assert.equal(before.workers[1].state,"waiting");
  const result = await board.callTool({name:"board_post",arguments:{to:"@builder-1",body:"请复核"}});
  assert.ok(!result.isError,result.content[0].text);
  const delta = await call("swarm_snapshot",{swarmId,sinceSeq:before.seq});
  assert.ok(delta.board.every(m=>m.seq>before.seq));
  assert.ok(delta.board.some(m=>m.from==="reviewer" && m.body==="请复核"));
  assert.equal(Array.isArray(delta.openRequests),true);
  assert.equal(typeof delta.coordinatorSeq,"number");
  const askRes = await board.callTool({name:"board_post",arguments:{to:"coordinator",type:"question",body:"需要确认输出路径？"}});
  assert.ok(!askRes.isError,askRes.content[0].text);
  const askMsg = JSON.parse(askRes.content[0].text);
  const snapWithAsk = await call("swarm_snapshot",{swarmId,actionableOnly:true});
  assert.equal(snapWithAsk.openRequests.some(r=>r.messageId===askMsg.messageId),true);
  await call("swarm_post",{swarmId,to:"reviewer",replyTo:askMsg.messageId,body:"放在 docs/ 下"});
  const snapAfterReply = await call("swarm_snapshot",{swarmId,ackCoordinatorSeq:snapWithAsk.coordinatorSeq});
  assert.equal(snapAfterReply.openRequests.some(r=>r.messageId===askMsg.messageId),false);
  assert.ok(snapAfterReply.coordinatorReadSeq>=snapWithAsk.coordinatorSeq);
  assert.equal(prompts.filter(p=>p.sessionId==="sess_mcp_2").length,2);
  assert.match(prompts.at(-1).prompt[0].text,/请复核/);
  assert.equal((await call("app_snapshot")).swarms[0].swarmId,swarmId);
  assert.equal((await app("list")).swarms.length,1);
  await app("post",{to:"all",body:"检查"});
  await call("swarm_post",{swarmId,to:"all",body:"收尾"});
  await call("swarm_spawn",{swarmId,workers:[{name:"helper"}]});
  await call("swarm_stop",{swarmId,workerName:"helper"});
  hold.resolve();
  await bridge.sessions.get("sess_mcp_1").activeTurn?.promise;
  const final = await call("swarm_finish",{swarmId});
  assert.equal(final.status,"completed");
  assert.match(final.card,/^RESULT .*\nCHANGES .*\nVERIFY .*\nRISKS .*\nNEXT /);
  assert.equal(final.worktreeDiffs.length,2);
  assert.match((await get()).worktreeDiffs[0].statusShort,/only.txt/);
  await app("cleanup_worktree",{workerName:"builder-2"});
  await assert.rejects(fs.access(starts[2].cwd));
  const other = await call("swarm_create",{goal:"停止",cwd,workers:[{name:"checker"}]});
  const stop = await app("stop_worker",{swarmId:other.swarmId,workerName:"checker"});
  assert.equal(stop.swarm.workers[0].state,"killed");
  assert.equal((await app("stop_swarm",{swarmId:other.swarmId})).swarm.status,"stopped");
  assert.equal((await app("finish",{swarmId:other.swarmId})).swarm.status,"completed");
  await bridge.close();
  await assert.rejects(fetch(url));
});
