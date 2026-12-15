// 验证模型视图的输出上限、跨回合隔离和有效纠偏筛选。
import assert from "node:assert/strict";
import test from "node:test";
import { cardText, compactHandover, sessionView, turnCard } from "../server/turn-card.mjs";

test("提取完整卡片，普通长回复保留末尾的结论、验证与风险", () => {
  const explicit = "RESULT 完成\nCHANGES 改动两项\nVERIFY 编译通过\nRISKS 尚未联调\nNEXT 联调";
  assert.equal(cardText(turnCard({ assistantText: "调查中\n" + explicit })), explicit);
  const card = turnCard({ assistantText: "草稿".repeat(5000) +
    "\n最终结论：完成修复\n测试 8/8 通过\n风险：尚未联调\n下一步：复核" });
  assert.match(card.RESULT, /完成修复/);
  assert.match(card.VERIFY, /8\/8/);
  assert.match(card.RISKS, /尚未联调/);
  assert.match(card.NEXT, /复核/);
  assert.equal(cardText(card).split("\n").length, 5);
  assert.equal(turnCard({ commandsRun: ["npm test"] }).VERIFY, "未提供验证证据");
  assert.match(turnCard({ assistantText: explicit }, "连接中断").RISKS, /连接中断/);
});

test("八种视图具有独立字段、游标和回合边界，截断不改变原始数据", () => {
  const snap = {
    sessionId: "s", lastTurnId: "new", eventSeq: 6, status: "idle",
    effectiveMode: "read-only", accountEmail: "private@example.org",
    timeline: [
      { kind: "assistant", turnId: "old", eventSeq: 1, text: "旧结论" },
      { kind: "user", turnId: "new", eventSeq: 2, text: "第二轮", images: [{ dataUrl: "绝密" }] },
      { kind: "assistant", turnId: "new", eventSeq: 5, text: "内容".repeat(5000) + "新结论" },
    ],
    pendingPermissions: [{ permissionId: "p", toolCall: { rawInput: "完整目标" } }],
    lastTurnSummary: { assistantText: "测试通过\n新结论", modifiedFiles: ["a.js"] },
  };
  const get = (view, options) => sessionView(snap, { view, ...options });
  assert.equal(get("card").card.RESULT, "新结论");
  assert.equal(get("status").pendingPermissionCount, 1);
  assert.deepEqual(get("files").modifiedFiles, ["a.js"]);
  assert.equal(get("verification").verification, "测试通过");
  assert.deepEqual(get("permissions").pendingPermissions, snap.pendingPermissions);
  assert.equal(get("final", { turnId: "old" }).assistantText, "旧结论");
  assert.equal(get("card", { turnId: "unknown" }).status, "turn_not_found");
  assert.deepEqual(get("permissions", { turnId: "old" }).pendingPermissions, []);
  assert.equal(get("timeline", { afterEventSeq: 2 }).timeline.length, 1);
  assert.equal(get("timeline", { afterEventSeq: 6 }).unchanged, true);
  assert.deepEqual(get("full").timeline, snap.timeline);
  for (const view of ["card", "timeline", "final", "status", "full"]) {
    const payload = JSON.stringify(get(view, { maxChars: 600 }));
    assert.ok(payload.length <= 600, view);
    assert.doesNotMatch(payload, /private@example|绝密/);
  }
  assert.match(get("final", { maxChars: 600 }).assistantText, /新结论$/);
  assert.equal(snap.timeline[2].text.length, 10003);
});

test("精简交接仅保留当前任务及已送达修订", () => {
  const snap = { sessionId: "s", status: "error", cwd: "work", accountEmail: "private", rolloutPath: "secret",
    timeline: [
      { kind: "user", text: "历史任务" }, { kind: "user", text: "新目标\n范围：仅模块A" },
      ...["delivered", "failed", "pending"].map((deliveryStatus) =>
        ({ kind: "user", steering: true, deliveryStatus, text: deliveryStatus })),
    ] };
  const h = compactHandover(snap, [], ["测试通过"], [], "额度耗尽", "m");
  assert.match(h.handoverText, /新目标.*仅模块A[\s\S]*delivered[\s\S]*测试通过[\s\S]*额度耗尽/);
  assert.doesNotMatch(JSON.stringify(h), /历史任务|failed|pending|private|secret/);
});

test("生图产物正确反映在交接卡 CHANGES 与 files/final 按需视图", () => {
  const snap = {
    sessionId: "img-s",
    lastTurnId: "t1",
    eventSeq: 3,
    status: "idle",
    effectiveMode: "agent",
    timeline: [
      {
        kind: "tool_call",
        turnId: "t1",
        eventSeq: 1,
        title: "Image generation",
        status: "completed",
        content: [{ type: "image", name: "hero.png", path: "D:/tmp/hero.png", mimeType: "image/png" }],
      },
      { kind: "assistant", turnId: "t1", eventSeq: 2, text: "已生成海报。" },
    ],
    pendingPermissions: [],
  };
  const cardRes = sessionView(snap, { view: "card" });
  assert.match(cardRes.card.CHANGES, /生成 1 张图片/);
  assert.equal(sessionView(snap, { view: "files" }).generatedImages[0].path, "D:/tmp/hero.png");
  assert.equal(sessionView(snap, { view: "final" }).generatedImages[0].name, "hero.png");
});
