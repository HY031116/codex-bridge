// 协调者主动唤醒通知器单元测试：覆盖会话 ID 解析、防重、合并节流与降级状态。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CoordinatorNotifier } from "../server/coordinator-notifier.mjs";

test("CoordinatorNotifier 识别目标会话 ID、防重与合并冷却", async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "coord-notify-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dataDir, "workspace-context.json"),
    JSON.stringify({ conversationId: "conv_from_hook_123" }),
    "utf-8",
  );

  const sent = [];
  const notifier = new CoordinatorNotifier({
    dataDir,
    env: {},
    cooldownMs: 80,
    execSend: async (params) => {
      sent.push(params);
      return { ok: true };
    },
  });
  t.after(() => notifier.close());

  const status = await notifier.getStatus();
  assert.equal(status.mode, "agentapi");
  assert.equal(status.targetConversationId, "conv_from_hook_123");

  const r1 = await notifier.notify({ dedupeKey: "k1", title: "事件一", body: "完成 A", urgent: true });
  assert.equal(r1.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].conversationId, "conv_from_hook_123");

  // 同 dedupeKey 必须去重
  const rDup = await notifier.notify({ dedupeKey: "k1", title: "事件一", body: "重复", urgent: true });
  assert.equal(rDup.deduped, true);
  assert.equal(sent.length, 1);

  // 冷却窗口内两条非紧急事件应合并成一次推送
  const q1 = await notifier.notify({ dedupeKey: "k2", title: "事件二", body: "完成 B" });
  const q2 = await notifier.notify({ dedupeKey: "k3", title: "事件三", body: "完成 C" });
  assert.equal(q1.queued, true);
  assert.equal(q2.queued, true);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(sent.length, 2);
  assert.match(sent[1].title, /合并通知 \(2 项\)/);
  assert.match(sent[1].body, /完成 B/);
  assert.match(sent[1].body, /完成 C/);
});

test("CoordinatorNotifier 缺少 launcher 时安全降级为 wait_script", async () => {
  const notifier = new CoordinatorNotifier({ env: {} });
  const status = await notifier.getStatus("conv_manual_456");
  assert.equal(status.mode, "wait_script");
  assert.equal(status.available, false);
  const res = await notifier.notify({ conversationId: "conv_manual_456", body: "测试" });
  assert.equal(res.skipped, true);
  assert.equal(res.reason, "no_launcher");
});
