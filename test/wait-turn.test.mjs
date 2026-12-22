// scripts/wait-turn.mjs 单元测试：验证单会话事件唤醒、权限中断唤醒、turnId 过滤以及多会话 Fan-in (any/all) 行为。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { toSafeEventFileName } from "../server/acp-client.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WAIT_SCRIPT = path.resolve(__dirname, "..", "scripts", "wait-turn.mjs");

async function writeEvent(dataDir, sessionId, payload) {
  const eventsDir = path.join(dataDir, "events");
  await fs.mkdir(eventsDir, { recursive: true });
  const filePath = path.join(eventsDir, toSafeEventFileName(sessionId));
  await fs.writeFile(filePath, JSON.stringify({ sessionId, ...payload }, null, 2), "utf-8");
}

function runWaitScript(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WAIT_SCRIPT, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf-8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf-8");
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

test("并发监听只委托到期项一次，隔离人工、未到期、已跳过和错误归属", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-wait-mixed-"));
  try {
    const identity = { bridgeInstanceId: "instance", sessionId: "s", turnId: "t", eventSeq: 9 };
    const base = { ...identity, delegateAt: Date.now() - 10, delegateAfterMs: 100 };
    await writeEvent(dataDir, "s", { ...identity, status: "waiting_permission", pendingPermissions: [
      { ...base, permissionId: "due" },
      { ...base, permissionId: "held", holdAutoDelegate: true },
      { ...base, permissionId: "future", delegateAt: Date.now() + 30000 },
      { ...base, permissionId: "skipped" },
      { ...base, permissionId: "wrong", turnId: "other" },
    ] });
    const args = ["--session", "s", "--data-dir", dataDir, "--json", "--timeout", "0.4", "--skip-permission", "skipped"];
    const results = await Promise.all([runWaitScript(args), runWaitScript(args)]);
    const packets = results.map((res) => JSON.parse(res.stdout));
    assert.equal(packets.filter((p) => p.timedOut).length, 1);
    const requests = packets.flatMap((p) => p.events[0].pendingPermissions);
    assert.deepEqual(requests.map((p) => p.permissionId), ["due"]);
    assert.equal(packets.find((p) => !p.timedOut).events[0].permissionState, "delegated");
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("合并窗口重读最新状态，跨会话仅生成一条续听命令", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-merge-"));
  try {
    const write = (id, held = false) => writeEvent(dataDir, id, {
      status: "waiting_permission", pendingPermissions: [
        { permissionId: "perm_" + id, delegateAt: Date.now() - 1, delegateAfterMs: 10, holdAutoDelegate: held },
      ],
    });
    await write("a");
    await write("b");
    const proc = runWaitScript(["--data-dir", dataDir, "--session", "a,b,c", "--merge-ms", "450", "--timeout", "4"]);
    await new Promise((resolve) => setTimeout(resolve, 260));
    await write("b", true);
    await write("c");
    const result = await proc;
    assert.equal(result.code, 0);
    assert.match(result.stdout, /--skip-permission "perm_a,perm_c"/);
    assert.doesNotMatch(result.stdout, /perm_b/);
    assert.equal(result.stdout.match(/--skip-permission/g).length, 1);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("wait-turn.mjs 监听到 completed 后立即唤醒并输出结构化摘要", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-wait-single-"));
  try {
    await writeEvent(dataDir, "sess_w1", {
      turnId: "turn_2",
      title: "审查模块",
      status: "running",
    });

    const waitPromise = runWaitScript([
      "--data-dir",
      dataDir,
      "--session",
      "sess_w1",
      "--turn",
      "turn_2",
      "--timeout",
      "10",
    ]);

    setTimeout(() => {
      void writeEvent(dataDir, "sess_w1", {
        turnId: "turn_2",
        title: "审查模块",
        status: "completed",
        summary: {
          assistantText: "发现 1 个边界空指针风险",
          modifiedFiles: ["src/index.js"],
          commandsRun: ["npm test"],
          toolCallsCount: 2,
        },
      });
    }, 120);

    const res = await waitPromise;
    assert.equal(res.code, 0);
    assert.match(res.stdout, /状态: completed/);
    assert.match(res.stdout, /src\/index\.js/);
    assert.match(res.stdout, /发现 1 个边界空指针风险/);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("wait-turn.mjs 遇到旧回合残留的 completed 时会过滤并等待新回合完成", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-wait-turn-"));
  try {
    // 写入旧回合 turn_1 的完成状态
    await writeEvent(dataDir, "sess_turn", {
      turnId: "turn_1",
      title: "多回合会话",
      status: "completed",
      summary: { assistantText: "旧回合结果" },
    });

    const waitPromise = runWaitScript([
      "--data-dir",
      dataDir,
      "--session",
      "sess_turn",
      "--turn",
      "turn_2",
      "--timeout",
      "10",
    ]);

    setTimeout(() => {
      void writeEvent(dataDir, "sess_turn", {
        turnId: "turn_2",
        title: "多回合会话",
        status: "waiting_permission",
        pendingPermissions: [
          {
            permissionId: "perm_9",
            toolCall: { title: "rm -rf dist", kind: "execute" },
            options: [{ optionId: "allow_once", name: "允许一次" }],
          },
        ],
      });
    }, 120);

    const res = await waitPromise;
    assert.equal(res.code, 0);
    assert.match(res.stdout, /回合: turn_2/);
    assert.match(res.stdout, /状态: waiting_permission/);
    assert.match(res.stdout, /perm_9/);
    assert.doesNotMatch(res.stdout, /旧回合结果/);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("wait-turn.mjs 支持多会话 Fan-in (--mode any 与 --mode all)", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-wait-multi-"));
  try {
    await writeEvent(dataDir, "s_a", { turnId: "t1", title: "A", status: "running" });
    await writeEvent(dataDir, "s_b", { turnId: "t1", title: "B", status: "running" });

    // 先验证 mode=all：仅 A 完成时继续等待，B 也完成后才汇总退出
    const allPromise = runWaitScript([
      "--data-dir",
      dataDir,
      "--session",
      "s_a",
      "--session",
      "s_b",
      "--mode",
      "all",
      "--timeout",
      "10",
    ]);

    setTimeout(() => {
      void writeEvent(dataDir, "s_a", {
        turnId: "t1",
        title: "A",
        status: "completed",
        summary: { assistantText: "A 完成" },
      });
    }, 80);

    setTimeout(() => {
      void writeEvent(dataDir, "s_b", {
        turnId: "t1",
        title: "B",
        status: "completed",
        summary: { assistantText: "B 完成" },
      });
    }, 240);

    const allRes = await allPromise;
    assert.equal(allRes.code, 0);
    assert.match(allRes.stdout, /A 完成/);
    assert.match(allRes.stdout, /B 完成/);

    // 再验证 mode=any：C 完成即刻返回
    await writeEvent(dataDir, "s_c", {
      turnId: "t1",
      title: "C",
      status: "completed",
      summary: { assistantText: "C 秒回" },
    });
    await writeEvent(dataDir, "s_d", { turnId: "t1", title: "D", status: "running" });

    const anyRes = await runWaitScript([
      "--data-dir",
      dataDir,
      "--session",
      "s_c,s_d",
      "--mode",
      "any",
      "--timeout",
      "10",
    ]);
    assert.equal(anyRes.code, 0);
    assert.match(anyRes.stdout, /C 秒回/);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("wait-turn.mjs 支持 --skip-permission 审批续听并在运行期注册 watches 锁文件", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-wait-perm-"));
  try {
    // 1. 首次 waiting_permission 立即返回并输出 --skip-permission 续听命令
    await writeEvent(dataDir, "s_perm", {
      turnId: "t_perm",
      title: "审批测试",
      status: "waiting_permission",
      pendingPermissions: [
        {
          permissionId: "perm_old_1",
          toolCall: { title: "Run npm test", kind: "execute" },
          options: [{ optionId: "allow_once", name: "允许" }],
        },
      ],
    });

    const firstRes = await runWaitScript([
      "--data-dir",
      dataDir,
      "--session",
      "s_perm",
      "--turn",
      "t_perm",
      "--timeout",
      "5",
    ]);
    assert.equal(firstRes.code, 0);
    assert.match(firstRes.stdout, /perm_old_1/);
    assert.match(firstRes.stdout, /--skip-permission "perm_old_1"/);

    // 2. 带上 --skip-permission perm_old_1 续听：跳过旧审批，运行期间存在 watches/*.json，直到 completed 才返回并清理锁文件
    const resumePromise = runWaitScript([
      "--data-dir",
      dataDir,
      "--session",
      "s_perm",
      "--turn",
      "t_perm",
      "--skip-permission",
      "perm_old_1",
      "--timeout",
      "10",
    ]);

    // 轮询等待子进程启动并写入 watches 锁文件（避免 Windows 冷启动耗时抖动）
    let watchFilesWhileRunning = [];
    for (let i = 0; i < 40; i++) {
      try {
        watchFilesWhileRunning = await fs.readdir(path.join(dataDir, "watches"));
        if (watchFilesWhileRunning.length === 1) break;
      } catch {
        // 忽略目录尚未创建
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(watchFilesWhileRunning.length, 1);

    await writeEvent(dataDir, "s_perm", {
      turnId: "t_perm",
      title: "审批测试",
      status: "completed",
      summary: { assistantText: "侧边栏放行后顺利完成" },
    });

    const resumeRes = await resumePromise;
    assert.equal(resumeRes.code, 0);
    assert.match(resumeRes.stdout, /侧边栏放行后顺利完成/);

    const watchFilesAfterExit = await fs.readdir(path.join(dataDir, "watches"));
    assert.equal(watchFilesAfterExit.length, 0);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("wait-turn.mjs 支持审批宽限期（未到期不打扰，到期自动输出 [Codex 审批超时委托]）", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-wait-grace-"));
  try {
    // 1. 宽限期内用户手动放行 -> 不应触发 waiting_permission 唤醒，直到 completed 才返回
    const futureDelegateAt = Date.now() + 800;
    await writeEvent(dataDir, "s_grace_user", {
      turnId: "t_g1",
      title: "宽限内放行",
      status: "waiting_permission",
      pendingPermissions: [
        {
          permissionId: "perm_g1",
          delegateAfterMs: 800,
          delegateAt: futureDelegateAt,
          holdAutoDelegate: false,
          toolCall: { title: "Run npm test", kind: "execute" },
          options: [{ optionId: "allow_once", name: "允许" }],
        },
      ],
    });

    const userHandledPromise = runWaitScript([
      "--data-dir",
      dataDir,
      "--session",
      "s_grace_user",
      "--turn",
      "t_g1",
      "--timeout",
      "10",
    ]);

    setTimeout(() => {
      void writeEvent(dataDir, "s_grace_user", {
        turnId: "t_g1",
        title: "宽限内放行",
        status: "completed",
        summary: { assistantText: "用户在宽限期内放行后完成" },
      });
    }, 200);

    const userHandledRes = await userHandledPromise;
    assert.equal(userHandledRes.code, 0);
    assert.match(userHandledRes.stdout, /用户在宽限期内放行后完成/);
    assert.doesNotMatch(userHandledRes.stdout, /审批超时委托/);

    // 2. 宽限期满仍未处理 -> 唤醒并输出 [Codex 审批超时委托]
    await writeEvent(dataDir, "s_grace_timeout", {
      turnId: "t_g2",
      title: "超时委托测试",
      status: "waiting_permission",
      pendingPermissions: [
        {
          permissionId: "perm_g2",
          delegateAfterMs: 250,
          delegateAt: Date.now() + 250,
          holdAutoDelegate: false,
          toolCall: { title: "Run build", kind: "execute", rawInput: { command: "npm run build:ui" } },
          options: [{ optionId: "allow_once", name: "允许一次" }],
        },
      ],
    });

    const delegatedRes = await runWaitScript([
      "--data-dir",
      dataDir,
      "--session",
      "s_grace_timeout",
      "--turn",
      "t_g2",
      "--timeout",
      "10",
    ]);
    assert.equal(delegatedRes.code, 0);
    assert.match(delegatedRes.stdout, /\[Codex 审批超时委托\]/);
    assert.match(delegatedRes.stdout, /npm run build:ui/);
    assert.match(delegatedRes.stdout, /--skip-permission "perm_g2"/);

    // 到期触发委托后应落盘防重标记，避免前端与后台双发通知
    const watchFilesAfterDelegate = await fs.readdir(path.join(dataDir, "watches"));
    assert.equal(watchFilesAfterDelegate.includes("delegated_perm_g2.json"), true);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("多目标等待过滤各自旧回合，超时不返回旧内容", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wait-target-"));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  for (const [id,turnId] of [["A","a"],["B","old"]]) await writeEvent(dir,id,{turnId,status:"completed"});
  const args = ["--target","A@a","--target=B@b","--mode","all","--data-dir",dir,"--timeout","0.2","--json"];
  const first = JSON.parse((await runWaitScript(args)).stdout);
  assert.equal(first.timedOut,true);
  assert.equal(first.events[1].status,"unknown");
  await writeEvent(dir,"B",{turnId:"b",status:"completed"});
  assert.equal(JSON.parse((await runWaitScript(args)).stdout).timedOut,false);
});

test("快速唤醒后仍可等待已归档的上个回合，任一模式也能响应看板消息", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),"swarm-watch-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  await writeEvent(dir,"A",{turnId:"new",status:"running"});
  await writeEvent(dir,"A@old",{sessionId:"A",turnId:"old",status:"completed"});
  const args = ["--json","--data-dir",dir,"--timeout","0.3"];
  const old = await runWaitScript([...args,"--target","A@old"]);
  assert.equal(JSON.parse(old.stdout).events[0].status,"completed");
  const base = path.join(dir,"swarms","swarm_abc");
  await fs.mkdir(base,{recursive:true});
  await fs.writeFile(path.join(base,"swarm.json"),JSON.stringify({swarmId:"swarm_abc",seq:3}));
  const board = await runWaitScript([...args,"--target","A@new","--swarm","swarm_abc@2"]);
  assert.equal(JSON.parse(board.stdout).events[0].status,"board_update");
});

test("等待者可以延后通知但不能提前原有审批委托期限", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),"swarm-grace-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const p = {permissionId:"p",createdAt:Date.now()-500,delegateAfterMs:100,delegateAt:Date.now()-400};
  await writeEvent(dir,"A",{turnId:"t",status:"waiting_permission",pendingPermissions:[p]});
  const args = ["--target","A@t","--data-dir",dir,"--json","--timeout","0.3","--merge-ms","0"];
  assert.equal(JSON.parse((await runWaitScript([...args,"--auto-delegate-sec","30"])).stdout).timedOut,true);
  p.delegateAt = Date.now()+30000;
  await writeEvent(dir,"A",{turnId:"t",status:"waiting_permission",pendingPermissions:[p]});
  assert.equal(JSON.parse((await runWaitScript([...args,"--auto-delegate-sec","1"])).stdout).timedOut,true);
});

test("Swarm 等待仅因高优协作事件唤醒并内联输出待回复请求摘要", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "swarm-actionable-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await writeEvent(dir, "W1", { turnId: "t1", status: "running" });
  const base = path.join(dir, "swarms", "swarm_001");
  await fs.mkdir(base, { recursive: true });

  // 1. 低噪 update 仅推进 seq 不推进 coordinatorSeq -> 默认不应误唤醒协调者
  await fs.writeFile(
    path.join(base, "swarm.json"),
    JSON.stringify({ swarmId: "swarm_001", title: "联调组", seq: 4, coordinatorSeq: 1, alert: null }),
  );
  await fs.writeFile(
    path.join(base, "board.jsonl"),
    [
      JSON.stringify({ seq: 4, messageId: "m4", from: "builder", to: ["coordinator"], type: "update", body: "正在读文件" }),
    ].join("\n") + "\n",
  );
  const quiet = await runWaitScript([
    "--json", "--data-dir", dir, "--timeout", "0.25", "--target", "W1@t1", "--swarm", "swarm_001@1",
  ]);
  assert.equal(JSON.parse(quiet.stdout).timedOut, true);

  // 显式传 --all-board-events 时则按全量 seq 唤醒
  const verbose = await runWaitScript([
    "--json", "--data-dir", dir, "--timeout", "0.3", "--target", "W1@t1", "--swarm", "swarm_001@1", "--all-board-events",
  ]);
  assert.equal(JSON.parse(verbose.stdout).events[0].status, "board_update");

  // 2. 新增高优 question 推进 coordinatorSeq -> 立即唤醒并内联输出 replyTo、未报告成员与确认命令
  await fs.writeFile(
    path.join(base, "swarm.json"),
    JSON.stringify({ swarmId: "swarm_001", title: "联调组", seq: 5, coordinatorSeq: 5, alert: null }),
  );
  await fs.writeFile(
    path.join(base, "tasks.json"),
    JSON.stringify([{ taskId: "reviewer", owner: "reviewer", status: "in_progress", stoppedWithoutReport: true }]),
  );
  await fs.writeFile(
    path.join(base, "board.jsonl"),
    [
      JSON.stringify({ seq: 4, messageId: "m4", from: "builder", to: ["coordinator"], type: "update", body: "正在读文件" }),
      JSON.stringify({ seq: 5, messageId: "msg_q_5", from: "builder", to: ["coordinator"], type: "question", priority: "actionable", body: "是否允许改动接口？" }),
    ].join("\n") + "\n",
  );
  const woke = await runWaitScript([
    "--data-dir", dir, "--timeout", "2", "--target", "W1@t1", "--swarm", "swarm_001@1",
  ]);
  assert.match(woke.stdout, /Swarm 协调者通知/);
  assert.match(woke.stdout, /replyTo=msg_q_5/);
  assert.match(woke.stdout, /是否允许改动接口/);
  assert.match(woke.stdout, /@reviewer/);
  assert.match(woke.stdout, /ackCoordinatorSeq: 5/);
});
