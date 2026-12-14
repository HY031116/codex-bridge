// 使用普通临时文件验证策略匹配，不执行待审批的命令。
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PermissionPolicy } from "../server/permission-policy.mjs";
import { CodexAcpBridge } from "../server/acp-client.mjs";

test("默认只观察，匿名统计不记录传入的路径、命令和任意字段", () => {
  const policy = new PermissionPolicy();
  const session = { modes: { currentModeId: "read-only" } };
  for (const kind of ["execute", "edit", "private"]) {
    assert.equal(policy.evaluate(session, { toolCall: { kind, title: "hidden", rawInput: { private: "sensitive" } } }), null);
  }
  assert.deepEqual(policy.snapshot(), { mode: "observe", counts: { review_execution: 1, deny_write: 1, review_shape: 1 } });
  const off = new PermissionPolicy({ mode: "off" });
  assert.equal(off.evaluate(session, { toolCall: { kind: "edit" } }), null);
  assert.deepEqual(off.snapshot().counts, {});
});

test("执行模式只放行明确授权的单文件读取，拒绝只读写入，其他请求继续审批", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "permission-rule-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cwd = await fs.realpath(root);
  const file = path.join(cwd, "example.js");
  const hidden = path.join(cwd, ".env");
  await fs.writeFile(file, "example");
  await fs.writeFile(hidden, "example");
  const bridge = new CodexAcpBridge({ permissionPolicy: { mode: "enforce", readFiles: [file, hidden] } });
  t.after(() => bridge.close());
  const session = bridge._createSessionRecord({ sessionId: "s", cwd, modes: { currentModeId: "read-only" } });
  session.activeTurn = { turnId: "turn" };
  const read = (target) => ({ toolCallId: "id", kind: "read", name: "read_file",
    locations: [{ path: target }], rawInput: { path: target } });
  const options = [{ kind: "allow_once", optionId: "allow_once" }, { kind: "reject_once", optionId: "reject_once" }];
  const ask = (toolCall) => bridge._handlePermissionRequest({ sessionId: "s", toolCall, options });
  assert.equal((await ask(read(file))).outcome.optionId, "allow_once");
  assert.equal((await ask({ kind: "edit" })).outcome.optionId, "reject_once");
  assert.equal(bridge.permissionWaiters.size, 0);
  const policy = bridge.permissionPolicy;
  for (const toolCall of [read(hidden), read(path.join(cwd, "..", "other")), { ...read(file), locations: [] },
    { ...read(file), rawInput: { path: file, extra: true } }, { ...read(file), _meta: { extra: true } },
    { kind: "execute", rawInput: { command: "npm test" } }]) {
    assert.equal(policy.evaluate(session, { toolCall, options }), null);
  }
  assert.equal(policy.evaluate(session, { toolCall: read(file),
    options: [{ kind: "allow_once", optionId: "allow_session" }] }), null);
  const waiting = ask({ toolCallId: "unknown" });
  assert.equal(session.pendingPermissions.length, 1);
  await bridge.respondPermission({ permissionId: session.pendingPermissions[0].permissionId, cancel: true });
  assert.equal((await waiting).outcome.outcome, "cancelled");
  assert.doesNotMatch(JSON.stringify(policy.snapshot()), /example|npm|\.env/);
});
