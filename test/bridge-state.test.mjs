// 直接控制内存会话及请求时序，验证并发决议和迟到回调。
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CodexAcpBridge } from "../server/acp-client.mjs";

async function setup(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-state-"));
  const bridge = new CodexAcpBridge({ dataDir });
  await bridge.loadPersistedIndex();
  t.after(async () => {
    await bridge.close();
    await Promise.all(bridge._eventWriteTails.values());
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const session = bridge._createSessionRecord({ sessionId: "s", cwd: process.cwd() });
  session.activeTurn = { turnId: "t", turnStartIndex: 0 };
  session.lastTurnId = "t";
  session.status = "running";
  const ask = (toolCallId) => bridge._handlePermissionRequest({ sessionId: "s",
    toolCall: { toolCallId }, options: [{ optionId: "once", kind: "allow_once", name: "一次" }] });
  return { bridge, session, ask, dataDir };
}

test("多项审批逐条校验、原子消费、重发快照，重复决议不改变状态", async (t) => {
  const { bridge, session, ask } = await setup(t);
  const first = ask("a");
  const second = ask("b");
  const [a, b] = session.pendingPermissions;
  assert.notEqual(a.permissionId, b.permissionId);
  assert.match(a.permissionId, /^perm_[0-9a-f-]{36}$/);
  assert.ok(b.eventSeq > a.eventSeq);
  const valid = { permissionId: a.permissionId, bridgeInstanceId: a.bridgeInstanceId,
    sessionId: "s", turnId: "t", eventSeq: a.eventSeq, optionId: "once" };
  for (const invalid of [{ optionId: undefined }, { optionId: "fake" }, { cancel: true },
    { cancel: "yes" }, { bridgeInstanceId: "x" }, { sessionId: "x" }, { turnId: "x" }, { eventSeq: b.eventSeq }]) {
    await assert.rejects(bridge.respondPermission({ ...valid, ...invalid }), /归属|optionId/);
    assert.equal(bridge.permissionWaiters.size, 2);
    assert.equal(session.pendingPermissions.length, 2);
  }
  const results = await Promise.all([bridge.respondPermission(valid), bridge.respondPermission(valid)]);
  assert.deepEqual(results.map((i) => i.outcome), ["selected", "already_resolved"]);
  assert.deepEqual(await first, { outcome: { outcome: "selected", optionId: "once" } });
  const event = JSON.parse(await fs.readFile(bridge.getTurnEventFilePath("s"), "utf8"));
  assert.equal(event.status, "waiting_permission");
  assert.equal(event.bridgeInstanceId, b.bridgeInstanceId);
  assert.ok(event.eventSeq > b.eventSeq);
  assert.deepEqual(event.pendingPermissions, [b]);
  await bridge.respondPermission({ permissionId: b.permissionId, cancel: true });
  assert.equal((await second).outcome.outcome, "cancelled");
  assert.equal(session.status, "running");
  assert.equal(bridge.permissionWaiters.size, 0);
});

test("委托标记跨快照保留，接管后禁止代理处理，结束请求不能重用", async (t) => {
  const { bridge, ask, session, dataDir } = await setup(t);
  const done = ask("a");
  const p = session.pendingPermissions[0];
  assert.equal(bridge.claimPanelDelegation(p.permissionId), false);
  p.delegateAt = Date.now() - 1;
  assert.equal(bridge.claimPanelDelegation(p.permissionId), true);
  assert.equal(bridge.claimPanelDelegation(p.permissionId), false);
  await bridge.getActiveWatchedSessionIds();
  const marker = JSON.parse(await fs.readFile(path.join(dataDir, "watches", "delegated_" + p.permissionId + ".json")));
  assert.equal(marker.eventSeq, p.eventSeq);
  await bridge.holdPermissionAutoDelegate(p);
  assert.equal(bridge.claimPanelDelegation(p.permissionId), false);
  bridge._cancelPendingPermissions(session);
  assert.equal((await done).outcome.outcome, "cancelled");
  assert.equal((await bridge.respondPermission({ permissionId: p.permissionId, cancel: true })).status, "already_resolved");
});

test("取消回合立即释放未决审批并拒绝迟到请求", async (t) => {
  const { bridge, session, ask } = await setup(t);
  const pending = ask("a");
  const { permissionId } = session.pendingPermissions[0];
  bridge.ensureConnected = async () => ({ agent: { notify: async () => {
    assert.equal(bridge.permissionWaiters.size, 0);
    assert.equal((await pending).outcome.outcome, "cancelled");
  } } });
  await bridge.cancelTurn("s");
  assert.equal((await ask("late")).outcome.outcome, "cancelled");
  assert.equal((await bridge.respondPermission({ permissionId, cancel: true })).status, "already_resolved");
});

test("长会话滚动裁剪不丢本轮结论，增量查询能识别流式更新与复用的工具编号", async (t) => {
  const { bridge, session } = await setup(t);
  const { buildTurnSummary } = await import("../server/acp-client.mjs");
  session.timeline = Array.from({ length: 400 }, () => ({ kind: "assistant", text: "历史", turnId: "old" }));
  session.activeTurn.turnStartIndex = 400;
  const emit = (update) => bridge._handleSessionUpdate({ sessionId: "s", update });
  const text = (value) => emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } });
  text("完成");
  const seq = session.timeline.at(-1).eventSeq;
  text("验证");
  assert.ok(session.timeline.at(-1).eventSeq > seq);
  assert.equal(buildTurnSummary(session, 400).assistantText, "完成验证");
  emit({ sessionUpdate: "tool_call", toolCallId: "same", title: "原工具" });
  session.activeTurn.turnId = "new";
  emit({ sessionUpdate: "tool_call_update", toolCallId: "same", title: "新工具" });
  assert.deepEqual(session.timeline.slice(-2).map((i) => i.title), ["原工具", "新工具"]);
});

test("绑定回合的引导记录三种投递状态，不将旧引导发到下一回合", async (t) => {
  const { bridge, session } = await setup(t);
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  bridge.ensureConnected = async () => ({ agent: { request: async () => {
    if (++calls === 2) throw new Error("投递被拒");
    await waiting;
  } } });
  const args = { sessionId: "s", intent: "steer_only", expectedTurnId: "t", prompt: "限定范围" };
  const sent = bridge.sendPrompt(args);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.timeline.at(-1)?.deliveryStatus, "pending");
  release();
  assert.equal((await sent).steered, true);
  assert.equal(session.timeline.at(-1).deliveryStatus, "delivered");
  await assert.rejects(bridge.sendPrompt(args), /投递被拒/);
  assert.equal(session.timeline.at(-1).deliveryStatus, "failed");
  session.activeTurn.turnId = "next";
  assert.equal((await bridge.sendPrompt(args)).status, "turn_already_finished");
  session.activeTurn = null;
  assert.equal((await bridge.sendPrompt({ ...args, expectedTurnId: undefined })).status, "turn_already_finished");
  assert.equal(calls, 2);
  assert.equal(session.timeline.length, 2);
});

test("冷加载与已有时间线重连均恢复之前实际模式", async (t) => {
  const { bridge } = await setup(t);
  const modes = [];
  bridge.ensureConnected = async () => ({ agent: { request: async (method, args) => {
    if (method === "session/set_mode") modes.push(args.modeId);
    return { modes: { currentModeId: "agent", availableModes: [] } };
  } } });
  bridge.persistedIndex.set("saved", { sessionId: "saved", currentModeId: "read-only", eventSeq: 35 });
  const [restored, other] = await Promise.all([bridge.ensureLiveSession("saved"), bridge.ensureLiveSession("saved")]);
  assert.equal(other, restored);
  assert.equal(restored.modes.currentModeId, "read-only");
  assert.equal(restored.eventSeq, 35);
  restored.live = false;
  restored.timeline.push({ kind: "user", text: "历史" });
  await bridge.ensureLiveSession("saved");
  assert.deepEqual(modes, ["read-only", "read-only"]);
  assert.equal(restored.requestedMode, "read-only");
});
