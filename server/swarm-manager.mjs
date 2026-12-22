import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const terminal = w => ["killed", "stopped"].includes(w.state);
const named = (s, name) => {
  const worker = s.workers.find(w => w.name === name);
  if (!worker) throw Error("未知成员 " + name);
  return worker;
};
const taskFor = (s, w) => s.tasks.find(t => t.owner === w.name);
const addressed = (msg, name) => msg.to.includes(name) || msg.to.includes("all");
const ready = (s, task) => task.dependsOn.every(id =>
  s.tasks.some(t => t.taskId === id && t.status === "done"));
const COORDINATOR_ACTIONABLE_TYPES = new Set(["question", "escalation", "handoff", "review", "worker_done"]);
const REQUEST_TYPES = new Set(["question", "escalation"]);

/**
 * 判断一条看板消息是否需要作为高优事件推进协调者游标并唤醒主 Agent。
 */
function isActionableForCoordinator(msg) {
  if (!msg || typeof msg !== "object") return false;
  if (msg.priority === "actionable") return true;
  if (msg.from === "coordinator") return false;
  const targetsCoordinator = Array.isArray(msg.to) && (msg.to.includes("coordinator") || msg.to.includes("all"));
  return targetsCoordinator && COORDINATOR_ACTIONABLE_TYPES.has(msg.type);
}

/**
 * 计算所有面向 coordinator 且尚未被回复关闭的 question / escalation 请求。
 */
function computeOpenRequests(s) {
  const repliedIds = new Set();
  for (const m of s.board || []) {
    if (m.from === "coordinator" && m.replyTo) repliedIds.add(m.replyTo);
  }
  const open = [];
  for (const m of s.board || []) {
    if (m.from === "coordinator") continue;
    if (!REQUEST_TYPES.has(m.type)) continue;
    if (!Array.isArray(m.to) || (!m.to.includes("coordinator") && !m.to.includes("all"))) continue;
    if (repliedIds.has(m.messageId)) continue;
    open.push({
      seq: m.seq,
      messageId: m.messageId,
      from: m.from,
      type: m.type,
      taskId: m.taskId ?? null,
      body: m.body,
      createdAt: m.createdAt,
    });
  }
  return open;
}

/**
 * 汇总某任务所有上游依赖（dependsOn）的交付产物，供下游 Worker 醒来时直接接力。
 */
function buildUpstreamHandoffText(s, task) {
  if (!task?.dependsOn?.length) return "";
  const lines = [];
  for (const depId of task.dependsOn) {
    const depTask = s.tasks.find(t => t.taskId === depId);
    if (!depTask) continue;
    const owner = s.workers.find(w => w.name === depTask.owner);
    const parts = [`- [${depTask.taskId}] @${depTask.owner} (${depTask.status})`];
    if (owner?.worktree?.branch) parts.push(`分支: ${owner.worktree.branch}`);
    if (owner?.worktree?.worktreePath) parts.push(`目录: ${owner.worktree.worktreePath}`);
    if (depTask.summary) parts.push(`交付: ${depTask.summary}`);
    if (depTask.evidence) parts.push(`验证: ${depTask.evidence}`);
    if (depTask.nextStep) parts.push(`建议: ${depTask.nextStep}`);
    lines.push(parts.join(" | "));
  }
  if (!lines.length) return "";
  return "【上游依赖交接 Handoff】\n" + lines.join("\n");
}

function expand(specs, existing) {
  const names = new Set(existing.map(w => w.name));
  const workers = [];
  for (const spec of specs) {
    const count = spec.tasks?.length ?? spec.n ?? 1;
    if (!Number.isInteger(count) || count < 1 || count > 100 || (spec.tasks && spec.n != null))
      throw Error("分片应指定 tasks 或 n，数量为 1 到 100");
    for (let i = 0; i < count; i++) {
      const name = spec.tasks || spec.n ? spec.name + "-" + (i + 1) : spec.name;
      if (!/^[a-z0-9_-]{2,24}$/.test(spec.name) || name.length > 24 ||
          names.has(name) || ["all", "coordinator"].includes(name)) throw Error("成员名无效或重复 " + name);
      names.add(name);
      const shard = spec.tasks?.[i];
      const brief = [spec.brief, typeof shard === "string" ? shard : shard?.brief].filter(Boolean).join("\n");
      const workspaceMode = spec.workspaceMode ?? spec.workspace ?? "inherit";
      if (!["inherit", "branch"].includes(workspaceMode)) throw Error("不支持的工作区");
      workers.push({
        name, role: spec.role || spec.name, brief, workspaceMode, modelId: spec.modelId ?? null,
        forkFromSessionId: spec.forkFromSessionId, sessionId: null, activeTurnId: null,
        worktree: null, state: "starting", lastReadSeq: 0, autoWakeCount: 0, lastError: null,
        task: { taskId: shard?.taskId || name, title: shard?.title || brief || name, owner: name,
          dependsOn: shard?.dependsOn || spec.dependsOn || [], status: "pending", summary: "", updatedAt: Date.now() },
      });
    }
  }
  return workers;
}

export class SwarmManager {
  constructor({ dataDir, onWakeWorker, onSteerWorker, onStopWorker, onEmitSwarmEvent }) {
    this.root = dataDir && path.join(dataDir, "swarms");
    this.groups = new Map();
    this.wake = onWakeWorker;
    this.steer = onSteerWorker;
    this.cancel = onStopWorker;
    this.emit = onEmitSwarmEvent;
    this.tail = Promise.resolve();
  }

  // 所有回调及游标更新走同一队列，失败的请求不会阻塞后续操作。
  run(fn) {
    const result = this.tail.then(async () => {
      if (!this.loaded) await this.load();
      return fn();
    });
    this.tail = result.catch(() => {});
    return result;
  }

  async load() {
    if (this.root) {
      const dirs = await fs.readdir(this.root).catch(e => {
        if (e.code === "ENOENT") return [];
        throw e;
      });
      for (const id of dirs) {
        if (!/^swarm_[a-f0-9-]+$/.test(id)) continue;
        const read = file => fs.readFile(path.join(this.root, id, file), "utf8");
        try {
          const s = JSON.parse(await read("swarm.json"));
          if (s.swarmId !== id) continue;
          s.workers = JSON.parse(await read("workers.json"));
          s.tasks = JSON.parse(await read("tasks.json"));
          s.board = (await read("board.jsonl")).split("\n").filter(Boolean).map(line => JSON.parse(line));
          s.seq = s.board.at(-1)?.seq || 0;
          if (!Number.isInteger(s.coordinatorSeq)) {
            s.coordinatorSeq = s.board.filter(isActionableForCoordinator).at(-1)?.seq || 0;
          }
          if (!Number.isInteger(s.coordinatorReadSeq)) s.coordinatorReadSeq = 0;
          s.openRequests = computeOpenRequests(s);
          // 进程重启后旧端口和身份已失效，禁止自动重放有副作用的任务。
          if (s.status === "active") {
            s.status = "paused";
            s.alert = "服务已重启，需人工核对后重新派单";
            for (const w of s.workers) {
              w.activeTurnId = null;
              if (!terminal(w)) w.state = "stopped";
            }
          }
          this.groups.set(id, s);
        } catch (e) {
          console.error("无法恢复协作组", id, e.code || "数据不完整");
        }
      }
    }
    this.loaded = true;
  }

  async save(s, before) {
    s.updatedAt = Date.now();
    if (this.root) {
      const dir = path.join(this.root, s.swarmId);
      await fs.mkdir(dir, { recursive: true });
      const { workers, tasks, board, ...meta } = s;
      const cursors = Object.fromEntries(workers.map(w => [w.name, w.lastReadSeq]));
      await fs.appendFile(path.join(dir, "board.jsonl"), board.slice(before).map(m => JSON.stringify(m) + "\n").join(""));
      for (const [file, data] of Object.entries({ workers, tasks, cursors, swarm: meta })) {
        const dest = path.join(dir, file + ".json");
        await fs.writeFile(dest + ".tmp", JSON.stringify(data));
        await fs.rename(dest + ".tmp", dest);
      }
    }
    await this.emit?.(s, s.board.slice(before));
  }

  group(id) {
    const s = this.groups.get(id);
    if (!s) throw Error("协作组不存在");
    return s;
  }

  // 适配器在会话创建返回前就会握手，此处不得等待当前派发队列。
  accepts(id, name) {
    const s = this.groups.get(id);
    return s?.status === "active" && s.workers.some(w => w.name === name && !terminal(w) && w.state !== "error");
  }

  get(id) { return this.run(() => structuredClone(this.group(id))); }

  list() {
    return this.run(() => [...this.groups.values()].map(s => ({
      swarmId: s.swarmId, title: s.title, status: s.status, updatedAt: s.updatedAt, seq: s.seq,
      coordinatorSeq: s.coordinatorSeq ?? 0, coordinatorReadSeq: s.coordinatorReadSeq ?? 0,
      openRequestCount: (s.openRequests ?? computeOpenRequests(s)).length,
      stoppedWithoutReportCount: s.tasks.filter(t => t.stoppedWithoutReport).length,
      workerCount: s.workers.length, working: s.workers.filter(w => w.activeTurnId).length,
      total: s.tasks.length, done: s.tasks.filter(t => t.status === "done").length, alert: s.alert,
    })).sort((a,b) => b.updatedAt - a.updatedAt));
  }

  async change(s, fn, allowClosed = false) {
    if (s.status !== "active" && !allowClosed) throw Error("协作组未运行");
    const before = s.board.length;
    const value = await fn(s);
    if (s.status === "active") await this.schedule(s);
    this.monitor(s);
    await this.save(s, before);
    return structuredClone(value ?? s);
  }

  create({ title, goal, cwd = process.cwd(), maxConcurrent = 3, maxAutoHops = 6, workers = [] }) {
    return this.run(async () => {
      if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 ||
          !Number.isInteger(maxAutoHops) || maxAutoHops < 0) throw Error("无效的并发或唤醒上限");
      const s = { swarmId: "swarm_" + randomUUID(), title: title || goal, cwd, goal,
        status: "active", maxConcurrent, maxAutoHops, hopCount: 0, seq: 0,
        coordinatorSeq: 0, coordinatorReadSeq: 0, openRequests: [], createdAt: Date.now(),
        workers: [], tasks: [], board: [] };
      return this.change(s, () => {
        this.add(s, workers);
        this.groups.set(s.swarmId, s);
      });
    });
  }

  spawn(id, specs) { return this.run(() => this.change(this.group(id), s => this.add(s, specs))); }

  add(s, specs) {
    const batch = expand(specs, s.workers);
    const ids = new Set(s.tasks.map(t => t.taskId));
    for (const w of batch) {
      if (ids.has(w.task.taskId)) throw Error("重复的任务编号");
      ids.add(w.task.taskId);
    }
    for (const w of batch) {
      if (w.task.dependsOn.some(id => !ids.has(id))) throw Error("依赖的任务不存在");
    }
    for (const w of batch) {
      s.tasks.push(w.task);
      delete w.task;
      s.workers.push(w);
      this.log(s, { to: [w.name], body: w.brief || s.goal, taskId: taskFor(s,w).taskId, type: "brief" });
    }
  }

  log(s, fields) {
    const msg = { seq: ++s.seq, messageId: randomUUID(), swarmId: s.swarmId, createdAt: Date.now(),
      from: "coordinator", to: ["coordinator"], type: "system", taskId: null, replyTo: null,
      wake: false, delivery: "delivered", ...fields };
    if (isActionableForCoordinator(msg)) {
      msg.priority = "actionable";
      s.coordinatorSeq = msg.seq;
    }
    s.board.push(msg);
    return msg;
  }

  async schedule(s) {
    let slots = s.maxConcurrent - s.workers.filter(w => w.activeTurnId).length;
    for (const w of s.workers) {
      if (!slots) break;
      if (terminal(w) || w.activeTurnId || !(w.state === "starting" || w.pendingWake)) continue;
      const task = taskFor(s, w);
      if (!ready(s, task)) continue;
      const incoming = s.board.filter(m => m.seq > w.lastReadSeq && addressed(m,w.name));
      const upstreamHandoff = buildUpstreamHandoffText(s, task);
      const sections = [];
      if (upstreamHandoff && !w.upstreamHandoffDelivered) sections.push(upstreamHandoff);
      const msgText = incoming.map(m => {
        const tag = m.type && m.type !== "update" ? `[${m.type}] ` : "";
        const reply = m.replyTo ? `(回复 ${m.replyTo}) ` : "";
        return `@${m.from} #${m.seq} ${tag}${reply}${m.body}`;
      }).join("\n");
      sections.push(msgText || w.brief);
      const prompt = sections.filter(Boolean).join("\n\n");
      w.pendingWake = false;
      try {
        const result = await this.wake(s, w, prompt);
        if (!result?.turnId || !result.sessionId) throw Error("未获得活动回合");
        w.sessionId = result.sessionId;
        w.activeTurnId = result.turnId;
        w.activeTurnStartSeq = s.seq;
        w.waitingExplicitly = false;
        w.state = "working";
        w.lastError = null;
        if (upstreamHandoff) w.upstreamHandoffDelivered = true;
        w.lastReadSeq = incoming.at(-1)?.seq ?? w.lastReadSeq;
        if (task.status !== "done") task.status = "in_progress";
        task.stoppedWithoutReport = false;
        task.updatedAt = Date.now();
        slots--;
      } catch {
        w.state = "error";
        w.lastError = "派发失败，请检查模型、权限及工作区";
        task.status = "failed";
        this.log(s, { from: w.name, type: "escalation", priority: "actionable", taskId: task.taskId, body: "@" + w.name + " " + w.lastError });
      }
    }
  }

  monitor(s) {
    s.summary = s.tasks.map(t => "@" + t.owner + " [" + t.status + (t.stoppedWithoutReport ? "/未报告" : "") + "] " + t.summary).join("\n");
    s.openRequests = computeOpenRequests(s);
    if (s.status !== "active") {
      s.alert = null;
      s.readyToFinish = false;
      return;
    }
    const idle = !s.workers.some(w => w.activeTurnId);
    const complete = s.tasks.length > 0 && s.tasks.every(t => t.status === "done");
    const alert = idle && !complete && s.workers.length ? "停滞：所有成员空闲，请检查未完成任务和循环依赖" : null;
    if (alert && !s.alert) this.log(s, { type: "system", priority: "actionable", body: alert });
    if (idle && complete && !s.readyToFinish) this.log(s, { type: "system", priority: "actionable", body: "任务全部完成，等待协调者收尾" });
    s.alert = alert;
    s.readyToFinish = idle && complete;
  }

  turn(sessionId, turnId, status, extra = {}) {
    return this.run(() => {
      for (const s of this.groups.values()) {
        const w = s.workers.find(w => w.sessionId === sessionId && w.activeTurnId === turnId);
        if (!w) continue;
        if (terminal(w)) {
          if (["completed","error","disconnected"].includes(status)) {
            return this.change(s, () => { w.activeTurnId = null; return true; }, true);
          }
          continue;
        }
        return this.change(s, () => {
          const task = taskFor(s, w);
          if (status === "waiting_permission") w.state = status;
          else if (status === "running") {
            w.state = "working";
            w.waitingExplicitly = false;
          } else {
            const turnStartSeq = w.activeTurnStartSeq ?? 0;
            w.activeTurnId = null;
            w.state = status === "completed" ? "waiting" : "error";
            if (w.state === "error") {
              task.status = "failed";
              task.stoppedWithoutReport = false;
              w.lastError = "会话异常或连接断开";
              task.updatedAt = Date.now();
              this.log(s, { from: w.name, type: "escalation", priority: "actionable", taskId: task.taskId, body: w.lastError });
            } else {
              if (task.status === "blocked") w.state = "blocked";
              const reportedThisTurn = s.board.some(m =>
                m.seq > turnStartSeq &&
                m.from === w.name &&
                (["worker_done", "question", "escalation"].includes(m.type)));
              if (!task.summary) task.summary = extra.summary?.assistantText?.slice(0, 1200) || "";
              task.updatedAt = Date.now();
              // 对标 Orca：回合结束却既没调 task_report 也没调 worker_wait/提问，显式升级为“未报告停机”
              const silentStop =
                !w.waitingExplicitly &&
                !reportedThisTurn &&
                (task.status === "pending" || task.status === "in_progress");
              if (silentStop) {
                task.stoppedWithoutReport = true;
                this.log(s, {
                  from: w.name,
                  type: "escalation",
                  priority: "actionable",
                  taskId: task.taskId,
                  body: `停机未报告：@${w.name} 回合已结束但未调用 task_report 提交状态${task.summary ? "（最后回复：" + task.summary.slice(0, 160) + "）" : ""}`,
                });
              } else {
                task.stoppedWithoutReport = false;
                this.log(s, { from: w.name, type: "update", taskId: task.taskId, body: task.summary || "回合结束" });
              }
            }
          }
          return true;
        });
      }
    });
  }

  post(id, { to, body, type = "update", taskId, replyTo, wake, steer, expectedTurnId }, from = "coordinator") {
    return this.run(() => this.change(this.group(id), async s => {
      if (from !== "coordinator" && terminal(named(s, from))) throw Error("发送者已停止");
      const recipients = [...new Set([to].flat().map(n => n.replace(/^@/, "")))];
      const broadcast = recipients.includes("all");
      const targets = broadcast ? s.workers.filter(w => !terminal(w) && w.name !== from)
        : recipients.filter(n => n !== "coordinator").map(n => named(s, n));
      if (targets.some(terminal)) throw Error("接收者已停止");
      if (steer && (from !== "coordinator" || targets.length !== 1 || !expectedTurnId ||
          targets[0].activeTurnId !== expectedTurnId)) throw Error("插话回合已变化");
      const needsReply = from !== "coordinator" && REQUEST_TYPES.has(type) &&
        (recipients.includes("coordinator") || broadcast);
      const msg = this.log(s, { from, to: recipients, body, type, taskId: taskId ?? null,
        replyTo: replyTo ?? null, wake: wake ?? !broadcast, ...(needsReply ? { needsReply: true } : {}) });
      for (const w of targets) {
        if (w.state === "waiting_permission") {
          msg.delivery = "pending_approval";
        } else if (w.activeTurnId) {
          msg.delivery = "queued";
          if (steer) {
            const result = await this.steer(s, w, body, expectedTurnId).catch(() => null);
            if (result?.steered) msg.delivery = "steered";
          }
        } else if (msg.wake && w.state !== "starting") {
          if (from !== "coordinator" && s.hopCount >= s.maxAutoHops) {
            msg.delivery = "queued";
            msg.wake = false;
            this.log(s, { type: "system", priority: "actionable", body: "已达自动唤醒上限，请协调者介入" });
            break;
          }
          if (!w.pendingWake && from !== "coordinator") {
            s.hopCount++;
            w.autoWakeCount++;
          }
          w.pendingWake = true;
          if (!ready(s, taskFor(s,w)) || s.workers.filter(v => v.activeTurnId).length >= s.maxConcurrent)
            msg.delivery = "queued";
        } else msg.delivery = "queued";
      }
      return msg;
    }));
  }

  coordinatorInbox(id, { unreadOnly = true, limit = 30, ackUpToSeq } = {}) {
    return this.run(() => this.change(this.group(id), s => {
      const actionable = s.board.filter(isActionableForCoordinator);
      const rows = unreadOnly ? actionable.filter(m => m.seq > (s.coordinatorReadSeq ?? 0)) : actionable;
      const messages = ackUpToSeq != null ? [] : unreadOnly ? rows.slice(0, limit) : rows.slice(-limit);
      if (ackUpToSeq != null) {
        s.coordinatorReadSeq = Math.max(s.coordinatorReadSeq ?? 0, Math.min(s.seq, ackUpToSeq));
      } else if (messages.length) {
        s.coordinatorReadSeq = Math.max(s.coordinatorReadSeq ?? 0, messages.at(-1).seq);
      }
      return {
        messages,
        openRequests: computeOpenRequests(s),
        coordinatorSeq: s.coordinatorSeq ?? 0,
        coordinatorReadSeq: s.coordinatorReadSeq ?? 0,
      };
    }, true));
  }

  inbox(id, name, { unreadOnly = true, limit = 30, upToSeq } = {}) {
    return this.run(() => this.change(this.group(id), s => {
      const w = named(s,name);
      if (terminal(w)) throw Error("成员已停止");
      const rows = s.board.filter(m => addressed(m,name) && (!unreadOnly || m.seq > w.lastReadSeq));
      const messages = upToSeq != null ? [] : unreadOnly ? rows.slice(0,limit) : rows.slice(-limit);
      w.lastReadSeq = Math.max(w.lastReadSeq, Math.min(s.seq, upToSeq ?? messages.at(-1)?.seq ?? 0));
      return { messages, lastReadSeq: w.lastReadSeq };
    }));
  }

  report(id, name, { taskId, status, summary, evidence, nextStep }) {
    return this.run(() => this.change(this.group(id), s => {
      const w = named(s,name);
      const task = taskFor(s,w);
      if (terminal(w) || (taskId && task.taskId !== taskId)) throw Error("不可修改该任务");
      if (status) task.status = status;
      if (summary) task.summary = summary;
      if (evidence !== undefined) task.evidence = evidence;
      if (nextStep !== undefined) task.nextStep = nextStep;
      task.stoppedWithoutReport = false;
      task.updatedAt = Date.now();
      const msgType =
        status === "done"
          ? "worker_done"
          : status === "blocked" || status === "failed"
            ? "escalation"
            : "update";
      const parts = [summary || status || "进度更新"];
      if (evidence) parts.push("验证: " + evidence);
      if (nextStep) parts.push("建议: " + nextStep);
      const isActionable = msgType !== "update";
      this.log(s, {
        from: name,
        taskId: task.taskId,
        type: msgType,
        ...(isActionable ? { priority: "actionable" } : {}),
        body: parts.join(" | "),
      });
      return task;
    }));
  }

  reportWait(id, name, { summary } = {}) {
    return this.run(() => this.change(this.group(id), s => {
      const w = named(s, name);
      const task = taskFor(s, w);
      if (terminal(w)) throw Error("成员已停止");
      // 等待声明不释放槽位，但可避免回合结束时被误判为“未报告停机”
      w.waitingExplicitly = true;
      task.stoppedWithoutReport = false;
      if (summary) task.summary = summary;
      task.updatedAt = Date.now();
      this.log(s, { from: name, taskId: task.taskId, type: "update", body: summary || "等待后续指令" });
      return task;
    }));
  }

  stop(id, name) {
    return this.run(() => this.change(this.group(id), async s => {
      for (const w of name ? [named(s,name)] : s.workers) {
        // 取消请求返回时底层回合可能还在运行，等终态通知后才复用槽位。
        if (w.activeTurnId && !terminal(w)) {
          const pending = await this.cancel?.(s,w);
          if (!pending?.cancelled) w.activeTurnId = null;
        }
        w.state = "killed";
        w.pendingWake = false;
        const task = taskFor(s,w);
        if (task.status !== "done") task.status = "failed";
      }
      if (!name) s.status = "stopped";
      this.log(s, { body: name ? "已停止 @" + name : "协作组已停止" });
    }));
  }

  finish(id) {
    return this.run(() => this.change(this.group(id), s => {
      if (s.workers.some(w => w.activeTurnId || w.pendingWake || w.state === "starting"))
        throw Error("仍有活动或排队任务，请先等待或停止");
      s.status = "completed";
      s.alert = null;
      for (const w of s.workers) if (!terminal(w)) w.state = "stopped";
      this.log(s, { body: "协作组已收尾，保留所有分支" });
    }, true));
  }

  cleanup(id, name, remove) {
    return this.run(() => this.change(this.group(id), async s => {
      const w = named(s,name);
      if (!terminal(w) || !w.worktree || w.worktree.cleanedAt) throw Error("请先停止有独立工作区的成员");
      await remove(w);
      w.worktree.cleanedAt = Date.now();
    }, true));
  }
}
