import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { SwarmManager } from "../server/swarm-manager.mjs";

async function setup(t, opts = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "swarm-"));
  t.after(() => fs.rm(dataDir, { recursive:true, force:true }));
  const calls = [];
  const manager = new SwarmManager({
    dataDir,
    onWakeWorker: async (_, w, text) => {
      calls.push([w.name, text]);
      return {sessionId:w.name, turnId:"t"+calls.length};
    },
    onSteerWorker: async () => ({steered:true}),
  });
  const {swarmId:id} = await manager.create({goal:"审核", workers:[{name:"reviewer"},{name:"builder",tasks:["甲","乙"]}], ...opts});
  return {manager, id, calls, dataDir};
}

test("分片、并发槽、迟到回合和持久化序号", async t => {
  const {manager:m,id,calls,dataDir} = await setup(t,{maxConcurrent:1});
  assert.equal(calls.length,1);
  for (const name of ["reviewer","all","@bad!","coordinator","a"]) await assert.rejects(m.spawn(id,[{name}]));
  await m.spawn(id,[{name:"extra",n:2}]);
  await m.turn("reviewer","old","completed");
  assert.equal(calls.length,1);
  await m.turn("reviewer","t1","completed");
  assert.equal(calls[1][0],"builder-1");
  await Promise.all(Array.from({length:10},(_,i)=>m.post(id,{to:"all",body:String(i)})));
  const s = await m.get(id);
  assert.deepEqual(s.workers.map(w=>w.name),["reviewer","builder-1","builder-2","extra-1","extra-2"]);
  const lines = await fs.readFile(path.join(dataDir,"swarms",id,"board.jsonl"),"utf8");
  assert.deepEqual(lines.trim().split("\n").map(x=>JSON.parse(x).seq),s.board.map((_,i)=>i+1));
  assert.equal((await new SwarmManager({dataDir}).get(id)).status,"paused");
});

test("消息路由、严格插话、广播与自动往返限制", async t => {
  const {manager:m,id,calls} = await setup(t,{maxAutoHops:1});
  const post = (to,params={})=>m.post(id,{to,body:"反馈",...params},"reviewer");
  await m.turn("builder-1","t2","completed");
  assert.equal((await post("all")).wake,false);
  assert.equal(calls.length,3);
  assert.equal((await post("@builder-1")).delivery,"delivered");
  assert.equal(calls.length,4);
  assert.equal((await post("builder-1")).delivery,"queued");
  assert.equal((await m.post(id,{to:"builder-1",body:"紧急",steer:true,expectedTurnId:"t4"})).delivery,"steered");
  await m.turn("builder-1","t4","completed");
  await post("builder-1");
  assert.equal(calls.length,4);
  assert.match((await m.get(id)).board.at(-1).body,/上限/);
  await m.stop(id,"builder-1");
  await assert.rejects(post("builder-1"));
});

test("任务依赖、审批阻塞、全员等待及完成汇总", async t => {
  const {manager:m,id,calls} = await setup(t,{workers:[{name:"aa"},{name:"bb",dependsOn:["aa"]}]});
  assert.equal(calls.length,1);
  await m.turn("aa","t1","waiting_permission");
  assert.equal((await m.get(id)).workers[0].state,"waiting_permission");
  await m.turn("aa","t1","completed");
  assert.match((await m.get(id)).alert,/停滞/);
  await m.report(id,"aa",{status:"done",summary:"通过"});
  assert.equal(calls.length,2);
  await m.report(id,"bb",{status:"done",summary:"结束"});
  await m.turn("bb","t2","completed");
  assert.match((await m.get(id)).summary,/通过/);
});

test("循环依赖有告警，停组后不能投递，旧告警清除", async t => {
  const {manager:m,id,calls} = await setup(t,{workers:[
    {name:"aa",dependsOn:["bb"]},{name:"bb",dependsOn:["aa"]},
  ]});
  assert.equal(calls.length,0);
  assert.match((await m.get(id)).alert,/停滞/);
  const stopped = await m.stop(id);
  assert.equal(stopped.alert,null);
  await assert.rejects(m.post(id,{to:"aa",body:"继续"}));
});

test("取消未退出前不超额启动，迟到终态只释放原槽位", async t => {
  const {manager:m,id,calls} = await setup(t,{maxConcurrent:1});
  m.cancel = async ()=>({cancelled:true});
  await m.stop(id,"reviewer");
  assert.equal(calls.length,1);
  await m.turn("reviewer","t1","completed");
  assert.equal(calls.length,2);
  assert.equal((await m.get(id)).workers[0].state,"killed");
});

test("协调者邮箱、replyTo 闭环、未报告停机检出与上游依赖自动 Handoff DAG", async t => {
  const { manager: m, id, calls } = await setup(t, {
    workers: [
      { name: "builder", role: "实现" },
      { name: "reviewer", role: "审查", dependsOn: ["builder"] },
    ],
  });
  assert.equal(calls.length, 1);

  // 1. 普通低噪 update 不应推进 coordinatorSeq
  const baseCoordSeq = (await m.get(id)).coordinatorSeq;
  await m.report(id, "builder", { status: "in_progress", summary: "正在修改模块" });
  assert.equal((await m.get(id)).coordinatorSeq, baseCoordSeq);

  // 2. Worker 发起 question 提问 -> 推进 coordinatorSeq 并进入 openRequests；本轮正常等待不误报停机未报告
  const ask = await m.post(id, { to: "coordinator", type: "question", body: "是否兼容旧参数？" }, "builder");
  const afterAsk = await m.get(id);
  assert.ok(afterAsk.coordinatorSeq > baseCoordSeq);
  assert.equal(afterAsk.openRequests.length, 1);
  assert.equal(afterAsk.openRequests[0].messageId, ask.messageId);
  await m.turn("builder", "t1", "completed");
  assert.equal((await m.get(id)).tasks[0].stoppedWithoutReport, false);

  // 3. 协调者带 replyTo 回复 -> 自动关闭 openRequests 并唤醒 builder
  await m.post(id, { to: "builder", replyTo: ask.messageId, body: "保持兼容。" });
  const afterReply = await m.get(id);
  assert.equal(afterReply.openRequests.length, 0);
  assert.equal(calls.length, 2);
  assert.match(calls[1][1], /保持兼容/);

  // 4. Worker 未调 task_report/worker_wait 直接停机 -> 检出 stoppedWithoutReport 并升级提醒
  const beforeSilentSeq = (await m.get(id)).coordinatorSeq;
  await m.turn("builder", "t2", "completed");
  const afterSilent = await m.get(id);
  assert.equal(afterSilent.tasks[0].stoppedWithoutReport, true);
  assert.ok(afterSilent.coordinatorSeq > beforeSilentSeq);

  // 5. 调 reportWait 不再被误判为未报告停机
  await m.post(id, { to: "builder", body: "再核对一下" });
  await m.reportWait(id, "builder", { summary: "等待外部构建" });
  await m.turn("builder", "t3", "completed");
  assert.equal((await m.get(id)).tasks[0].stoppedWithoutReport, false);

  // 6. 上游报告 done + evidence + nextStep -> 以 worker_done 通知协调者，并自动将 Handoff 注入下游 reviewer 唤醒 prompt
  await m.report(id, "builder", {
    status: "done",
    summary: "已实现兼容层",
    evidence: "npm test 53/53 通过",
    nextStep: "重点审查边界校验",
  });
  const afterDone = await m.get(id);
  assert.equal(afterDone.tasks[0].stoppedWithoutReport, false);
  assert.ok(afterDone.board.some((msg) => msg.type === "worker_done" && msg.from === "builder"));
  assert.equal(calls.length, 4);
  assert.equal(calls[3][0], "reviewer");
  assert.match(calls[3][1], /上游依赖交接 Handoff/);
  assert.match(calls[3][1], /已实现兼容层/);
  assert.match(calls[3][1], /npm test 53\/53 通过/);
  assert.match(calls[3][1], /重点审查边界校验/);

  // 7. 协调者读取收件箱并确认游标
  const inbox = await m.coordinatorInbox(id, { unreadOnly: true });
  assert.ok(inbox.messages.length >= 2);
  assert.equal(inbox.coordinatorReadSeq, afterDone.coordinatorSeq);
  const emptyInbox = await m.coordinatorInbox(id, { unreadOnly: true });
  assert.equal(emptyInbox.messages.length, 0);
});
