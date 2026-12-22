// 协作组状态机：支持任务/执行尝试(Dispatch)分离、失败重试复用工作区、Worker 复用接单、
// 独立释放、显式决策门(Decision Gate)、嵌套子 Worker 派生与级联停止、邮箱 FIFO Delivery Ack 及跨账号限流接力。
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const TERMINAL_WORKER_STATES = new Set(["killed", "stopped", "released"]);
const terminal = (w) => TERMINAL_WORKER_STATES.has(w.state);
const named = (s, name) => {
  const worker = s.workers.find((w) => w.name === name);
  if (!worker) throw Error("未知成员 " + name);
  return worker;
};
const taskById = (s, id) => s.tasks.find((t) => t.taskId === id);

/**
 * 获取某 Worker 当前绑定的任务（兼容旧数据，多任务场景优先取 currentTaskId 或未完成任务）。
 */
const taskFor = (s, w) => {
  if (w.currentTaskId) {
    const bound = taskById(s, w.currentTaskId);
    if (bound) return bound;
  }
  const owned = s.tasks.filter((t) => t.owner === w.name);
  return owned.find((t) => t.status !== "done") || owned.at(-1) || owned[0];
};

const addressed = (msg, name) => msg.to.includes(name) || msg.to.includes("all");
const COORDINATOR_ACTIONABLE_TYPES = new Set([
  "question",
  "escalation",
  "handoff",
  "review",
  "worker_done",
  "decision_gate",
]);
const REQUEST_TYPES = new Set(["question", "escalation"]);
const RATE_LIMIT_RE = /\b(429|rate[_\s-]?limit|usage[_\s-]?limit|quota[_\s-]?exceeded|insufficient[_\s-]?quota|too many requests)\b|额度已用尽|额度不足|限流/i;

/**
 * 判断某个任务是否被未决议的决策门阻塞。
 */
function hasOpenGate(s, taskId) {
  return (s.gates || []).some((g) => g.status === "open" && g.taskId === taskId);
}

/**
 * 判断任务是否满足调度条件：自身无未决议决策门，且全部上游依赖均已完成且无未决议门。
 */
function ready(s, task) {
  if (!task) return false;
  if (hasOpenGate(s, task.taskId)) return false;
  return (task.dependsOn || []).every((id) => {
    const dep = taskById(s, id);
    return dep && dep.status === "done" && !hasOpenGate(s, id);
  });
}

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
    const depTask = taskById(s, depId);
    if (!depTask) continue;
    const owner = s.workers.find((w) => w.name === depTask.owner);
    const parts = [`- [${depTask.taskId}] @${depTask.owner} (${depTask.status})`];
    if (owner?.worktree?.branch) parts.push(`分支: ${owner.worktree.branch}`);
    if (owner?.worktree?.worktreePath) parts.push(`目录: ${owner.worktree.worktreePath}`);
    if (depTask.summary) parts.push(`交付: ${depTask.summary}`);
    if (depTask.evidence) parts.push(`验证: ${depTask.evidence}`);
    if (Array.isArray(depTask.filesModified) && depTask.filesModified.length) {
      parts.push(`改动文件: ${depTask.filesModified.slice(0, 12).join(", ")}`);
    }
    if (depTask.nextStep) parts.push(`建议: ${depTask.nextStep}`);
    lines.push(parts.join(" | "));
  }
  if (!lines.length) return "";
  return "【上游依赖交接 Handoff】\n" + lines.join("\n");
}

/**
 * 查找某 Worker 的所有后代子 Worker（用于嵌套派生级联停止与释放检查）。
 */
function collectDescendants(s, rootName) {
  const result = [];
  const queue = [rootName];
  const seen = new Set([rootName]);
  while (queue.length) {
    const current = queue.shift();
    for (const w of s.workers) {
      if (w.parentWorker === current && !seen.has(w.name)) {
        seen.add(w.name);
        result.push(w);
        queue.push(w.name);
      }
    }
  }
  return result;
}

/**
 * 规范化 task 对象，兼容旧版本持久化数据。
 */
function normalizeTask(t) {
  t.dependsOn = Array.isArray(t.dependsOn) ? t.dependsOn : [];
  t.attempt = Number.isInteger(t.attempt) ? t.attempt : 0;
  t.activeDispatchId = t.activeDispatchId ?? null;
  t.outcome = t.outcome ?? null;
  t.filesModified = Array.isArray(t.filesModified) ? t.filesModified : [];
  t.dispatchHistory = Array.isArray(t.dispatchHistory) ? t.dispatchHistory : [];
  return t;
}

/**
 * 创建一条新的任务尝试(Dispatch)记录并激活为当前尝试。
 */
function startDispatch(task, worker, { sessionId = null, turnId = null, retryOf = null } = {}) {
  normalizeTask(task);
  const dispatchId = "dsp_" + randomUUID().slice(0, 12);
  const attempt = task.attempt + 1;
  task.attempt = attempt;
  task.activeDispatchId = dispatchId;
  task.outcome = null;
  const entry = {
    dispatchId,
    workerName: worker.name,
    accountId: worker.accountId ?? null,
    sessionId,
    turnId,
    attempt,
    retryOf: retryOf ?? null,
    startedAt: Date.now(),
    endedAt: null,
    outcome: null,
    stopReason: null,
    filesModified: [],
    summary: "",
    evidence: "",
    error: null,
  };
  task.dispatchHistory.push(entry);
  return entry;
}

function activeDispatchOf(task) {
  if (!task?.activeDispatchId) return null;
  return (task.dispatchHistory || []).find((d) => d.dispatchId === task.activeDispatchId) || null;
}

function expand(specs, existing, { defaultParent = null, defaultDepth = 0 } = {}) {
  const names = new Set(existing.map((w) => w.name));
  const workers = [];
  for (const spec of specs) {
    const count = spec.tasks?.length ?? spec.n ?? 1;
    if (!Number.isInteger(count) || count < 1 || count > 100 || (spec.tasks && spec.n != null)) {
      throw Error("分片应指定 tasks 或 n，数量为 1 到 100");
    }
    for (let i = 0; i < count; i++) {
      const name = spec.tasks || spec.n ? spec.name + "-" + (i + 1) : spec.name;
      if (
        !/^[a-z0-9_-]{2,24}$/.test(spec.name) ||
        name.length > 24 ||
        names.has(name) ||
        ["all", "coordinator"].includes(name)
      ) {
        throw Error("成员名无效或重复 " + name);
      }
      names.add(name);
      const shard = spec.tasks?.[i];
      const brief = [spec.brief, typeof shard === "string" ? shard : shard?.brief].filter(Boolean).join("\n");
      const workspaceMode = spec.workspaceMode ?? spec.workspace ?? "inherit";
      if (!["inherit", "branch"].includes(workspaceMode)) throw Error("不支持的工作区");
      const taskId = shard?.taskId || name;
      workers.push({
        name,
        role: spec.role || spec.name,
        brief,
        workspaceMode,
        setupCommand: spec.setupCommand || null,
        modelId: spec.modelId ?? null,
        effort: spec.effort ?? null,
        accountId: spec.accountId ?? null,
        preferredAccountId: spec.accountId ?? null,
        accountFailoverCount: 0,
        parentWorker: spec.parentWorker ?? defaultParent,
        depth: Number.isInteger(spec.depth) ? spec.depth : defaultDepth,
        forkFromSessionId: spec.forkFromSessionId,
        sessionId: null,
        activeTurnId: null,
        currentTaskId: taskId,
        worktree: null,
        state: "starting",
        lastReadSeq: 0,
        autoWakeCount: 0,
        lastError: null,
        lastStopReason: null,
        task: {
          taskId,
          title: shard?.title || brief || name,
          owner: name,
          dependsOn: shard?.dependsOn || spec.dependsOn || [],
          status: "pending",
          summary: "",
          attempt: 0,
          activeDispatchId: null,
          outcome: null,
          filesModified: [],
          dispatchHistory: [],
          updatedAt: Date.now(),
        },
      });
    }
  }
  return workers;
}

export class SwarmManager {
  constructor({
    dataDir,
    onWakeWorker,
    onSteerWorker,
    onStopWorker,
    onEmitSwarmEvent,
    onReleaseWorker,
    onPickFailoverAccount,
    onCoordinatorNotify,
  } = {}) {
    this.root = dataDir && path.join(dataDir, "swarms");
    this.groups = new Map();
    this.wake = onWakeWorker;
    this.steer = onSteerWorker;
    this.cancel = onStopWorker;
    this.emit = onEmitSwarmEvent;
    this.releaseHook = onReleaseWorker;
    this.pickFailoverAccount = onPickFailoverAccount;
    this.coordinatorNotify = onCoordinatorNotify;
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
      const dirs = await fs.readdir(this.root).catch((e) => {
        if (e.code === "ENOENT") return [];
        throw e;
      });
      for (const id of dirs) {
        if (!/^swarm_[a-f0-9-]+$/.test(id)) continue;
        const read = (file) => fs.readFile(path.join(this.root, id, file), "utf8");
        try {
          const s = JSON.parse(await read("swarm.json"));
          if (s.swarmId !== id) continue;
          s.workers = JSON.parse(await read("workers.json"));
          s.tasks = JSON.parse(await read("tasks.json")).map(normalizeTask);
          s.gates = await read("gates.json").then((raw) => JSON.parse(raw)).catch(() => []);
          s.releasedArtifacts = Array.isArray(s.releasedArtifacts) ? s.releasedArtifacts : [];
          s.pendingDelivery = s.pendingDelivery ?? null;
          s.board = (await read("board.jsonl")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
          s.seq = s.board.at(-1)?.seq || 0;
          if (!Number.isInteger(s.coordinatorSeq)) {
            s.coordinatorSeq = s.board.filter(isActionableForCoordinator).at(-1)?.seq || 0;
          }
          if (!Number.isInteger(s.coordinatorReadSeq)) s.coordinatorReadSeq = 0;
          if (!Number.isInteger(s.maxWorkerDepth)) s.maxWorkerDepth = 2;
          s.accountStrategy = s.accountStrategy || "default";
          s.autoAccountFailover = Boolean(s.autoAccountFailover);
          s.openRequests = computeOpenRequests(s);
          // 进程重启后旧端口和身份已失效，禁止自动重放有副作用的任务，但保留工作树与重试能力。
          if (s.status === "active") {
            s.status = "paused";
            s.alert = "服务已重启，需人工核对后重新派单或重试";
            for (const w of s.workers) {
              w.activeTurnId = null;
              if (!terminal(w)) {
                w.state = "stopped";
                w.lastStopReason = "lost";
              }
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
    const newMsgs = s.board.slice(before);
    if (this.root) {
      const dir = path.join(this.root, s.swarmId);
      await fs.mkdir(dir, { recursive: true });
      const { workers, tasks, board, gates, ...meta } = s;
      const cursors = Object.fromEntries(workers.map((w) => [w.name, w.lastReadSeq]));
      if (newMsgs.length) {
        await fs.appendFile(
          path.join(dir, "board.jsonl"),
          newMsgs.map((m) => JSON.stringify(m) + "\n").join(""),
        );
      }
      for (const [file, data] of Object.entries({ workers, tasks, gates: gates || [], cursors, swarm: meta })) {
        const dest = path.join(dir, file + ".json");
        await fs.writeFile(dest + ".tmp", JSON.stringify(data));
        await fs.rename(dest + ".tmp", dest);
      }
    }
    await this.emit?.(s, newMsgs);
    if (this.coordinatorNotify) {
      const actionable = newMsgs.filter(isActionableForCoordinator);
      if (actionable.length) {
        void Promise.resolve(this.coordinatorNotify(s, actionable)).catch(() => {});
      }
    }
  }

  group(id) {
    const s = this.groups.get(id);
    if (!s) throw Error("协作组不存在");
    return s;
  }

  // 适配器在会话创建返回前就会握手，此处不得等待当前派发队列。
  accepts(id, name) {
    const s = this.groups.get(id);
    return Boolean(s?.status === "active" && s.workers.some((w) => w.name === name && !terminal(w) && w.state !== "error"));
  }

  get(id) {
    return this.run(() => structuredClone(this.group(id)));
  }

  list() {
    return this.run(() =>
      [...this.groups.values()]
        .map((s) => ({
          swarmId: s.swarmId,
          title: s.title,
          status: s.status,
          updatedAt: s.updatedAt,
          seq: s.seq,
          coordinatorSeq: s.coordinatorSeq ?? 0,
          coordinatorReadSeq: s.coordinatorReadSeq ?? 0,
          openRequestCount: (s.openRequests ?? computeOpenRequests(s)).length,
          openGateCount: (s.gates || []).filter((g) => g.status === "open").length,
          stoppedWithoutReportCount: s.tasks.filter((t) => t.stoppedWithoutReport).length,
          workerCount: s.workers.length,
          working: s.workers.filter((w) => w.activeTurnId).length,
          total: s.tasks.length,
          done: s.tasks.filter((t) => t.status === "done").length,
          alert: s.alert,
        }))
        .sort((a, b) => b.updatedAt - a.updatedAt),
    );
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

  create({
    title,
    goal,
    cwd = process.cwd(),
    maxConcurrent = 3,
    maxAutoHops = 6,
    maxWorkerDepth = 2,
    accountStrategy = "default",
    autoAccountFailover = false,
    notifyConversationId = null,
    setupCommand = null,
    workers = [],
  }) {
    return this.run(async () => {
      if (
        !Number.isInteger(maxConcurrent) ||
        maxConcurrent < 1 ||
        !Number.isInteger(maxAutoHops) ||
        maxAutoHops < 0 ||
        !Number.isInteger(maxWorkerDepth) ||
        maxWorkerDepth < 0 ||
        maxWorkerDepth > 4
      ) {
        throw Error("无效的并发、唤醒或嵌套深度上限");
      }
      if (!["default", "auto_balance"].includes(accountStrategy)) {
        throw Error("不支持的账号分配策略");
      }
      const s = {
        swarmId: "swarm_" + randomUUID(),
        title: title || goal,
        cwd,
        goal,
        status: "active",
        maxConcurrent,
        maxAutoHops,
        maxWorkerDepth,
        accountStrategy,
        autoAccountFailover: Boolean(autoAccountFailover),
        notifyConversationId: notifyConversationId || null,
        setupCommand: setupCommand ? String(setupCommand).trim() : null,
        hopCount: 0,
        seq: 0,
        coordinatorSeq: 0,
        coordinatorReadSeq: 0,
        pendingDelivery: null,
        openRequests: [],
        gates: [],
        releasedArtifacts: [],
        createdAt: Date.now(),
        workers: [],
        tasks: [],
        board: [],
      };
      return this.change(s, () => {
        this.add(s, workers);
        this.groups.set(s.swarmId, s);
      });
    });
  }

  spawn(id, specs) {
    return this.run(() =>
      this.change(this.group(id), (s) => {
        this.add(s, specs);
      }),
    );
  }

  /**
   * 允许运行中的 Worker 在 maxWorkerDepth 限制内派生子 Worker（停父将级联停止子孙）。
   */
  spawnHelper(id, parentName, spec) {
    return this.run(() =>
      this.change(this.group(id), (s) => {
        const parent = named(s, parentName);
        if (terminal(parent)) throw Error("父成员已停止，无法派生子成员");
        const nextDepth = (parent.depth || 0) + 1;
        if (nextDepth > (s.maxWorkerDepth ?? 2)) {
          throw Error(`已达到最大嵌套深度上限 (${s.maxWorkerDepth ?? 2})`);
        }
        const safeSpec = {
          ...spec,
          parentWorker: parentName,
          depth: nextDepth,
          workspaceMode: spec.workspaceMode ?? spec.workspace ?? "inherit",
        };
        const created = this.add(s, [safeSpec], { defaultParent: parentName, defaultDepth: nextDepth });
        return created[0];
      }),
    );
  }

  add(s, specs, expandOpts = {}) {
    const batch = expand(specs, s.workers, expandOpts);
    const ids = new Set(s.tasks.map((t) => t.taskId));
    for (const w of batch) {
      if (ids.has(w.task.taskId)) throw Error("重复的任务编号");
      ids.add(w.task.taskId);
    }
    for (const w of batch) {
      if (w.task.dependsOn.some((id) => !ids.has(id))) throw Error("依赖的任务不存在");
    }
    for (const w of batch) {
      if (!w.setupCommand && s.setupCommand && w.workspaceMode === "branch") {
        w.setupCommand = s.setupCommand;
      }
      const task = w.task;
      delete w.task;
      s.tasks.push(task);
      s.workers.push(w);
      this.log(s, {
        to: [w.name],
        body: w.brief || s.goal,
        taskId: task.taskId,
        type: "brief",
      });
    }
    return batch;
  }

  log(s, fields) {
    const msg = {
      seq: ++s.seq,
      messageId: randomUUID(),
      swarmId: s.swarmId,
      createdAt: Date.now(),
      from: "coordinator",
      to: ["coordinator"],
      type: "system",
      taskId: null,
      replyTo: null,
      wake: false,
      delivery: "delivered",
      ...fields,
    };
    if (isActionableForCoordinator(msg)) {
      msg.priority = "actionable";
      s.coordinatorSeq = msg.seq;
    }
    s.board.push(msg);
    return msg;
  }

  async schedule(s) {
    let slots = s.maxConcurrent - s.workers.filter((w) => w.activeTurnId).length;
    for (const w of s.workers) {
      if (slots <= 0) break;
      if (terminal(w) || w.activeTurnId || !(w.state === "starting" || w.pendingWake)) continue;
      const task = taskFor(s, w);
      if (!ready(s, task)) continue;
      const incoming = s.board.filter((m) => m.seq > w.lastReadSeq && addressed(m, w.name));
      const upstreamHandoff = buildUpstreamHandoffText(s, task);
      const sections = [];
      if (upstreamHandoff && !task.upstreamHandoffDelivered) sections.push(upstreamHandoff);
      if (w.pendingRetryNote) sections.push(w.pendingRetryNote);
      const msgText = incoming
        .map((m) => {
          const tag = m.type && m.type !== "update" ? `[${m.type}] ` : "";
          const reply = m.replyTo ? `(回复 ${m.replyTo}) ` : "";
          return `@${m.from} #${m.seq} ${tag}${reply}${m.body}`;
        })
        .join("\n");
      sections.push(msgText || task.brief || w.brief);
      const prompt = sections.filter(Boolean).join("\n\n");
      const retryOf = w.pendingRetryOf || null;
      w.pendingWake = false;
      w.pendingRetryNote = null;
      w.pendingRetryOf = null;
      const dispatch = startDispatch(task, w, { retryOf });
      try {
        const result = await this.wake(s, w, prompt, { task, dispatch });
        if (!result?.turnId || !result.sessionId) throw Error("未获得活动回合");
        w.sessionId = result.sessionId;
        w.activeTurnId = result.turnId;
        w.activeTurnStartSeq = s.seq;
        w.waitingExplicitly = false;
        w.state = "working";
        w.lastError = null;
        w.lastStopReason = null;
        if (result.accountId !== undefined) w.accountId = result.accountId;
        dispatch.sessionId = result.sessionId;
        dispatch.turnId = result.turnId;
        dispatch.accountId = w.accountId ?? dispatch.accountId;
        if (upstreamHandoff) task.upstreamHandoffDelivered = true;
        w.lastReadSeq = incoming.at(-1)?.seq ?? w.lastReadSeq;
        if (task.status !== "done") task.status = "in_progress";
        task.stoppedWithoutReport = false;
        task.updatedAt = Date.now();
        slots--;
      } catch (err) {
        const errMsg = String(err?.message || "派发失败，请检查模型、权限及工作区").slice(0, 240);
        dispatch.endedAt = Date.now();
        dispatch.outcome = "failed";
        dispatch.stopReason = "spawn_error";
        dispatch.error = errMsg;
        task.activeDispatchId = null;
        task.outcome = "failed";
        w.state = "error";
        w.lastError = errMsg;
        w.lastStopReason = "spawn_error";
        task.status = "failed";
        this.log(s, {
          from: w.name,
          type: "escalation",
          priority: "actionable",
          taskId: task.taskId,
          body: "@" + w.name + " " + w.lastError,
        });
      }
    }
  }

  monitor(s) {
    s.summary = s.tasks
      .map((t) => {
        const tag = t.stoppedWithoutReport ? "/未报告" : t.outcome ? `/${t.outcome}` : "";
        return "@" + t.owner + " [" + t.status + tag + "] " + t.summary;
      })
      .join("\n");
    s.openRequests = computeOpenRequests(s);
    if (s.status !== "active") {
      s.alert = null;
      s.readyToFinish = false;
      return;
    }
    const idle = !s.workers.some((w) => w.activeTurnId);
    const complete = s.tasks.length > 0 && s.tasks.every((t) => t.status === "done");
    const openGates = (s.gates || []).filter((g) => g.status === "open");
    const alert =
      idle && !complete && s.workers.length
        ? openGates.length
          ? `等待决策门：仍有 ${openGates.length} 项待决议，下游任务已阻塞`
          : "停滞：所有成员空闲，请检查未完成任务、失败项和循环依赖"
        : null;
    if (alert && !s.alert) this.log(s, { type: "system", priority: "actionable", body: alert });
    if (idle && complete && !s.readyToFinish) {
      this.log(s, { type: "system", priority: "actionable", body: "任务全部完成，等待协调者收尾" });
    }
    s.alert = alert;
    s.readyToFinish = idle && complete;
  }

  turn(sessionId, turnId, status, extra = {}) {
    return this.run(() => {
      for (const s of this.groups.values()) {
        const w = s.workers.find((w) => w.sessionId === sessionId && w.activeTurnId === turnId);
        if (!w) continue;
        if (terminal(w)) {
          if (["completed", "error", "disconnected"].includes(status)) {
            return this.change(
              s,
              () => {
                w.activeTurnId = null;
                w.lastStopReason = status === "completed" ? "exited" : "lost";
                return true;
              },
              true,
            );
          }
          continue;
        }
        return this.change(s, async () => {
          const task = taskFor(s, w);
          const dispatch = activeDispatchOf(task);
          if (status === "waiting_permission") {
            w.state = status;
          } else if (status === "running") {
            w.state = "working";
            w.waitingExplicitly = false;
          } else {
            const turnStartSeq = w.activeTurnStartSeq ?? 0;
            w.activeTurnId = null;
            w.state = status === "completed" ? "waiting" : "error";
            if (w.state === "error") {
              const errText = String(extra.error || "会话异常或连接断开").slice(0, 240);
              const stopReason = status === "disconnected" ? "lost" : "exited";
              if (dispatch) {
                dispatch.endedAt = Date.now();
                dispatch.outcome = "failed";
                dispatch.stopReason = stopReason;
                dispatch.error = errText;
              }
              w.lastStopReason = stopReason;

              // 跨账号自动限流接力：仅在组开启 autoAccountFailover 且命中限流关键词时切换新账号续跑同一 worktree。
              const isRateLimit = RATE_LIMIT_RE.test(errText);
              if (
                s.autoAccountFailover &&
                isRateLimit &&
                this.pickFailoverAccount &&
                (w.accountFailoverCount || 0) < 3
              ) {
                const nextAccount = await this.pickFailoverAccount({
                  swarm: s,
                  worker: w,
                  failedAccountId: w.accountId,
                  error: errText,
                }).catch(() => null);
                if (nextAccount?.accountId && nextAccount.accountId !== w.accountId) {
                  const prevAccount = w.accountId || "default";
                  w.accountFailoverCount = (w.accountFailoverCount || 0) + 1;
                  w.accountId = nextAccount.accountId;
                  w.sessionId = null;
                  w.state = "waiting";
                  w.pendingWake = true;
                  w.pendingRetryOf = dispatch?.dispatchId || null;
                  w.pendingRetryNote = `【跨账号限流接力】原账号遭遇限流，已切换到新账号并在同一工作区继续任务 [${task.taskId}]。原进展：${task.summary || "请先检查工作区 git status/diff"}`;
                  task.activeDispatchId = null;
                  task.stoppedWithoutReport = false;
                  this.log(s, {
                    from: w.name,
                    type: "handoff",
                    priority: "actionable",
                    taskId: task.taskId,
                    body: `@${w.name} 账号限流，已自动接力切换账号（${prevAccount} → ${nextAccount.accountId}）并在原工作区继续。`,
                  });
                  return true;
                }
              }

              task.status = "failed";
              task.outcome = "failed";
              task.activeDispatchId = null;
              task.stoppedWithoutReport = false;
              w.lastError = errText;
              task.updatedAt = Date.now();
              this.log(s, {
                from: w.name,
                type: "escalation",
                priority: "actionable",
                taskId: task.taskId,
                body: errText,
              });
            } else {
              w.lastStopReason = "exited";
              if (task.status === "blocked") w.state = "blocked";
              const reportedThisTurn = s.board.some(
                (m) =>
                  m.seq > turnStartSeq &&
                  m.from === w.name &&
                  ["worker_done", "question", "escalation"].includes(m.type),
              );
              if (!task.summary) task.summary = extra.summary?.assistantText?.slice(0, 1200) || "";
              task.updatedAt = Date.now();
              // 对标 Orca：回合结束却既没调 task_report 也没调 worker_wait/提问，显式升级为“未报告停机”
              const silentStop =
                !w.waitingExplicitly &&
                !reportedThisTurn &&
                (task.status === "pending" || task.status === "in_progress");
              if (silentStop) {
                task.stoppedWithoutReport = true;
                w.lastStopReason = "completed_unreported";
                if (dispatch && !dispatch.endedAt) {
                  dispatch.endedAt = Date.now();
                  dispatch.stopReason = "completed_unreported";
                }
                this.log(s, {
                  from: w.name,
                  type: "escalation",
                  priority: "actionable",
                  taskId: task.taskId,
                  body: `停机未报告：@${w.name} 回合已结束但未调用 task_report 提交状态${task.summary ? "（最后回复：" + task.summary.slice(0, 160) + "）" : ""}`,
                });
              } else {
                task.stoppedWithoutReport = false;
                if (dispatch && !dispatch.endedAt) {
                  dispatch.endedAt = Date.now();
                  dispatch.stopReason = w.waitingExplicitly ? "waiting" : "exited";
                }
                this.log(s, {
                  from: w.name,
                  type: "update",
                  taskId: task.taskId,
                  body: task.summary || "回合结束",
                });
              }
            }
          }
          return true;
        });
      }
    });
  }

  post(id, { to, body, type = "update", taskId, replyTo, wake, steer, expectedTurnId }, from = "coordinator") {
    return this.run(() =>
      this.change(this.group(id), async (s) => {
        if (from !== "coordinator" && terminal(named(s, from))) throw Error("发送者已停止");
        const recipients = [...new Set([to].flat().map((n) => n.replace(/^@/, "")))];
        const broadcast = recipients.includes("all");
        const targets = broadcast
          ? s.workers.filter((w) => !terminal(w) && w.name !== from)
          : recipients.filter((n) => n !== "coordinator").map((n) => named(s, n));
        if (targets.some(terminal)) throw Error("接收者已停止");
        if (
          steer &&
          (from !== "coordinator" ||
            targets.length !== 1 ||
            !expectedTurnId ||
            targets[0].activeTurnId !== expectedTurnId)
        ) {
          throw Error("插话回合已变化");
        }
        const needsReply =
          from !== "coordinator" && REQUEST_TYPES.has(type) && (recipients.includes("coordinator") || broadcast);
        const msg = this.log(s, {
          from,
          to: recipients,
          body,
          type,
          taskId: taskId ?? null,
          replyTo: replyTo ?? null,
          wake: wake ?? !broadcast,
          ...(needsReply ? { needsReply: true } : {}),
        });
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
              this.log(s, {
                type: "system",
                priority: "actionable",
                body: "已达自动唤醒上限，请协调者介入",
              });
              break;
            }
            if (!w.pendingWake && from !== "coordinator") {
              s.hopCount++;
              w.autoWakeCount++;
            }
            w.pendingWake = true;
            if (!ready(s, taskFor(s, w)) || s.workers.filter((v) => v.activeTurnId).length >= s.maxConcurrent) {
              msg.delivery = "queued";
            }
          } else {
            msg.delivery = "queued";
          }
        }
        return msg;
      }),
    );
  }

  /**
   * 协调者收件箱：支持 FIFO 投递标识(deliveryId)、显式 ackDeliveryId/ackUpToSeq 确认与 peek 只读查看。
   * 兼容旧调用：默认 autoAck=true 时直接推进 coordinatorReadSeq；传 autoAck=false 时必须显式确认。
   */
  coordinatorInbox(
    id,
    { unreadOnly = true, limit = 30, ackUpToSeq, ackDeliveryId, peek = false, autoAck = true } = {},
  ) {
    return this.run(() =>
      this.change(
        this.group(id),
        (s) => {
          if (ackDeliveryId) {
            if (s.pendingDelivery?.deliveryId === ackDeliveryId) {
              s.coordinatorReadSeq = Math.max(s.coordinatorReadSeq ?? 0, s.pendingDelivery.upToSeq);
              s.pendingDelivery = null;
            } else if (s.pendingDelivery) {
              throw Error("确认编号与当前待确认投递不匹配");
            }
          }
          if (ackUpToSeq != null) {
            s.coordinatorReadSeq = Math.max(s.coordinatorReadSeq ?? 0, Math.min(s.seq, ackUpToSeq));
            if (s.pendingDelivery && s.pendingDelivery.upToSeq <= s.coordinatorReadSeq) {
              s.pendingDelivery = null;
            }
          }
          const ackOnly = (ackDeliveryId != null || ackUpToSeq != null) && peek === false && limit === 0;
          if (ackOnly) {
            return {
              messages: [],
              deliveryId: null,
              pendingDelivery: s.pendingDelivery,
              openRequests: computeOpenRequests(s),
              openGates: (s.gates || []).filter((g) => g.status === "open"),
              coordinatorSeq: s.coordinatorSeq ?? 0,
              coordinatorReadSeq: s.coordinatorReadSeq ?? 0,
            };
          }
          const actionable = s.board.filter(isActionableForCoordinator);
          const rows = unreadOnly ? actionable.filter((m) => m.seq > (s.coordinatorReadSeq ?? 0)) : actionable;
          const messages = ackUpToSeq != null && !peek ? [] : unreadOnly ? rows.slice(0, limit) : rows.slice(-limit);
          let deliveryId = null;
          if (!peek && messages.length) {
            const upToSeq = messages.at(-1).seq;
            if (autoAck) {
              s.coordinatorReadSeq = Math.max(s.coordinatorReadSeq ?? 0, upToSeq);
              if (s.pendingDelivery && s.pendingDelivery.upToSeq <= s.coordinatorReadSeq) {
                s.pendingDelivery = null;
              }
            } else {
              deliveryId = "dlv_" + randomUUID().slice(0, 12);
              s.pendingDelivery = { deliveryId, upToSeq, count: messages.length, createdAt: Date.now() };
            }
          }
          return {
            messages,
            deliveryId,
            pendingDelivery: s.pendingDelivery,
            openRequests: computeOpenRequests(s),
            openGates: (s.gates || []).filter((g) => g.status === "open"),
            coordinatorSeq: s.coordinatorSeq ?? 0,
            coordinatorReadSeq: s.coordinatorReadSeq ?? 0,
          };
        },
        true,
      ),
    );
  }

  inbox(id, name, { unreadOnly = true, limit = 30, upToSeq } = {}) {
    return this.run(() =>
      this.change(this.group(id), (s) => {
        const w = named(s, name);
        if (terminal(w)) throw Error("成员已停止");
        const rows = s.board.filter((m) => addressed(m, name) && (!unreadOnly || m.seq > w.lastReadSeq));
        const messages = upToSeq != null ? [] : unreadOnly ? rows.slice(0, limit) : rows.slice(-limit);
        w.lastReadSeq = Math.max(w.lastReadSeq, Math.min(s.seq, upToSeq ?? messages.at(-1)?.seq ?? 0));
        return { messages, lastReadSeq: w.lastReadSeq };
      }),
    );
  }

  report(id, name, { taskId, dispatchId, status, outcome, summary, evidence, filesModified, nextStep }) {
    return this.run(() =>
      this.change(this.group(id), (s) => {
        const w = named(s, name);
        const task = taskId ? taskById(s, taskId) : taskFor(s, w);
        if (!task || terminal(w) || task.owner !== name) throw Error("不可修改该任务");
        normalizeTask(task);
        if (dispatchId && task.activeDispatchId && dispatchId !== task.activeDispatchId) {
          throw Error(`过期回报：dispatchId ${dispatchId} 与当前活动尝试 ${task.activeDispatchId} 不符`);
        }
        const dispatch = activeDispatchOf(task);
        const normalizedOutcome =
          outcome === "succeeded" || outcome === "failed"
            ? outcome
            : status === "done"
              ? "succeeded"
              : status === "failed"
                ? "failed"
                : null;
        if (status) {
          task.status = status === "done" && normalizedOutcome === "failed" ? "failed" : status;
        }
        if (normalizedOutcome) task.outcome = normalizedOutcome;
        if (summary) task.summary = summary;
        if (evidence !== undefined) task.evidence = evidence;
        if (nextStep !== undefined) task.nextStep = nextStep;
        if (Array.isArray(filesModified)) {
          task.filesModified = [...new Set(filesModified.map((f) => String(f).trim()).filter(Boolean))].slice(0, 60);
        }
        task.stoppedWithoutReport = false;
        task.updatedAt = Date.now();

        if (dispatch) {
          if (summary) dispatch.summary = summary;
          if (evidence !== undefined) dispatch.evidence = evidence;
          if (Array.isArray(filesModified)) dispatch.filesModified = [...task.filesModified];
          if (status === "done" || status === "failed") {
            dispatch.endedAt = Date.now();
            dispatch.outcome = normalizedOutcome;
            dispatch.stopReason = status === "done" ? "reported_done" : "reported_failed";
            task.activeDispatchId = null;
          }
        }

        const msgType =
          status === "done"
            ? "worker_done"
            : status === "blocked" || status === "failed"
              ? "escalation"
              : "update";
        const parts = [summary || status || "进度更新"];
        if (normalizedOutcome) parts.push("结果: " + normalizedOutcome);
        if (evidence) parts.push("验证: " + evidence);
        if (task.filesModified.length) parts.push("改动: " + task.filesModified.slice(0, 6).join(", "));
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
      }),
    );
  }

  reportWait(id, name, { summary } = {}) {
    return this.run(() =>
      this.change(this.group(id), (s) => {
        const w = named(s, name);
        const task = taskFor(s, w);
        if (terminal(w)) throw Error("成员已停止");
        w.waitingExplicitly = true;
        if (task) {
          task.stoppedWithoutReport = false;
          if (summary) task.summary = summary;
          task.updatedAt = Date.now();
        }
        this.log(s, { from: name, taskId: task?.taskId ?? null, type: "update", body: summary || "等待后续指令" });
        return task;
      }),
    );
  }

  /**
   * 对失败、阻塞或停机未报告的任务发起新一轮尝试(Dispatch)，默认复用原有工作区与分支。
   */
  retry(id, { taskId, workerName, brief, accountId, modelId, effort } = {}) {
    return this.run(() =>
      this.change(this.group(id), async (s) => {
        const task = taskId ? taskById(s, taskId) : workerName ? taskFor(s, named(s, workerName)) : null;
        if (!task) throw Error("未找到可重试的任务");
        normalizeTask(task);
        const w = named(s, task.owner);
        if (w.activeTurnId) throw Error("成员仍在运行中，请先停止或等待当前回合结束");
        const prevDispatch = task.dispatchHistory.at(-1) || null;
        // 复用原工作树，仅在更换账号或原成员已彻底释放时重置 sessionId 以便用新会话续跑。
        const switchingAccount = Boolean(accountId && accountId !== w.accountId);
        if (switchingAccount || terminal(w)) {
          w.sessionId = null;
        }
        if (accountId !== undefined) {
          w.accountId = accountId;
          w.preferredAccountId = accountId;
        }
        if (modelId !== undefined) {
          w.modelId = modelId;
          if (switchingAccount) w.sessionId = null;
        }
        if (effort !== undefined) w.effort = effort;
        w.state = "waiting";
        w.lastError = null;
        w.currentTaskId = task.taskId;
        w.pendingWake = true;
        w.pendingRetryOf = prevDispatch?.dispatchId || null;
        const note = brief
          ? `【重试尝试 #${task.attempt + 1}】${brief}`
          : `【重试尝试 #${task.attempt + 1}】请继续完成任务 [${task.taskId}]，优先检查当前工作区进度与未提交改动。`;
        w.pendingRetryNote = note;
        task.status = "pending";
        task.outcome = null;
        task.stoppedWithoutReport = false;
        task.activeDispatchId = null;
        task.updatedAt = Date.now();
        this.log(s, {
          to: [w.name],
          type: "brief",
          taskId: task.taskId,
          body: note,
        });
        return { taskId: task.taskId, workerName: w.name, retryOf: w.pendingRetryOf, attempt: task.attempt + 1 };
      }),
    );
  }

  /**
   * 复用已空闲 Worker 承接一张新任务（保留热会话与工作区，避免重复冷启动）。
   */
  assignTask(id, { workerName, taskId, title, brief, dependsOn = [] } = {}) {
    return this.run(() =>
      this.change(this.group(id), (s) => {
        const w = named(s, workerName);
        if (terminal(w)) throw Error("成员已终止，无法复用接单");
        if (w.activeTurnId) throw Error("成员当前忙，请等待回合结束后再派新任务");
        const nextTaskId = taskId || `${workerName}-t${s.tasks.length + 1}`;
        if (taskById(s, nextTaskId)) throw Error("重复的任务编号: " + nextTaskId);
        if (dependsOn.some((dep) => !taskById(s, dep))) throw Error("依赖的任务不存在");
        const newTask = normalizeTask({
          taskId: nextTaskId,
          title: title || brief || nextTaskId,
          brief: brief || "",
          owner: workerName,
          dependsOn,
          status: "pending",
          summary: "",
          updatedAt: Date.now(),
        });
        s.tasks.push(newTask);
        w.currentTaskId = nextTaskId;
        w.pendingWake = true;
        w.state = "waiting";
        this.log(s, {
          to: [workerName],
          type: "brief",
          taskId: nextTaskId,
          body: brief || title || s.goal,
        });
        return newTask;
      }),
    );
  }

  /**
   * 归档可检视摘要并释放指定 Worker 资源，不篡改已完成任务的结果。
   */
  release(id, name) {
    return this.run(() =>
      this.change(
        this.group(id),
        async (s) => {
          const w = named(s, name);
          if (w.activeTurnId) throw Error("成员仍在运行，请先等待完成或停止");
          const activeChild = collectDescendants(s, name).find((c) => !terminal(c) && c.activeTurnId);
          if (activeChild) throw Error(`存在活动子成员 @${activeChild.name}，请先等待或停止`);
          const owned = s.tasks.filter((t) => t.owner === name);
          const artifact = {
            workerName: w.name,
            sessionId: w.sessionId,
            accountId: w.accountId ?? null,
            worktree: w.worktree ? { branch: w.worktree.branch, worktreePath: w.worktree.worktreePath } : null,
            tasks: owned.map((t) => ({
              taskId: t.taskId,
              status: t.status,
              outcome: t.outcome,
              summary: t.summary,
              evidence: t.evidence,
              filesModified: t.filesModified,
              attempts: t.attempt,
            })),
            releasedAt: Date.now(),
          };
          s.releasedArtifacts = Array.isArray(s.releasedArtifacts) ? s.releasedArtifacts : [];
          s.releasedArtifacts.push(artifact);
          if (this.releaseHook) {
            await this.releaseHook(s, w).catch(() => {});
          }
          w.state = "released";
          w.pendingWake = false;
          w.lastStopReason = "released";
          this.log(s, { body: `已归档并释放 @${name}（任务结果已保留）` });
          return artifact;
        },
        true,
      ),
    );
  }

  /**
   * 创建显式决策门(Decision Gate)，在未决议前阻塞目标任务及其下游调度。
   */
  createGate(id, { taskId, question, options = [] } = {}) {
    return this.run(() =>
      this.change(this.group(id), (s) => {
        if (!taskId || !taskById(s, taskId)) throw Error("决策门必须关联有效 taskId");
        if (!question || !String(question).trim()) throw Error("决策门问题不能为空");
        s.gates = Array.isArray(s.gates) ? s.gates : [];
        const gate = {
          gateId: "gate_" + randomUUID().slice(0, 12),
          taskId,
          question: String(question).trim(),
          options: Array.isArray(options) ? options.map((o) => String(o).trim()).filter(Boolean) : [],
          status: "open",
          resolution: null,
          note: null,
          createdAt: Date.now(),
          resolvedAt: null,
        };
        s.gates.push(gate);
        this.log(s, {
          from: "coordinator",
          to: ["coordinator"],
          type: "decision_gate",
          priority: "actionable",
          taskId,
          body: `决策门 [${gate.gateId}] 阻塞任务 [${taskId}]：${gate.question}${gate.options.length ? `（选项：${gate.options.join(" / ")}）` : ""}`,
        });
        return gate;
      }),
    );
  }

  /**
   * 决议决策门：首次决议生效；重复同值幂等成功；异值返回 answer_conflict 防止竞态篡改。
   */
  resolveGate(id, { gateId, resolution, note = "" } = {}) {
    return this.run(() =>
      this.change(this.group(id), (s) => {
        const gate = (s.gates || []).find((g) => g.gateId === gateId);
        if (!gate) throw Error("决策门不存在: " + gateId);
        const clean = String(resolution ?? "").trim();
        if (!clean) throw Error("决议内容不能为空");
        if (gate.status === "resolved") {
          if (gate.resolution === clean) return { ...gate, idempotent: true };
          throw Error(`answer_conflict: 决策门 ${gateId} 已被决议为「${gate.resolution}」`);
        }
        if (gate.options.length && !gate.options.includes(clean)) {
          throw Error(`决议「${clean}」不在预设选项 [${gate.options.join(", ")}] 内`);
        }
        gate.status = "resolved";
        gate.resolution = clean;
        gate.note = note ? String(note).trim() : null;
        gate.resolvedAt = Date.now();
        // 解锁目标任务以及依赖该任务的下游成员（若原本就在等待）
        const target = taskById(s, gate.taskId);
        if (target) {
          const owner = s.workers.find((w) => w.name === target.owner);
          if (owner && !terminal(owner) && !owner.activeTurnId && target.status !== "done") {
            owner.pendingWake = true;
          }
        }
        this.log(s, {
          from: "coordinator",
          to: ["all"],
          type: "update",
          taskId: gate.taskId,
          body: `决策门 [${gateId}] 已决议为「${clean}」${gate.note ? `（说明：${gate.note}）` : ""}，任务已解锁。`,
        });
        return gate;
      }),
    );
  }

  stop(id, name) {
    return this.run(() =>
      this.change(this.group(id), async (s) => {
        const targets = name
          ? [named(s, name), ...collectDescendants(s, name)]
          : s.workers;
        for (const w of targets) {
          // 取消请求返回时底层回合可能还在运行，等终态通知后才复用槽位。
          if (w.activeTurnId && !terminal(w)) {
            const pending = await this.cancel?.(s, w);
            if (!pending?.cancelled) w.activeTurnId = null;
          }
          if (!terminal(w)) {
            w.state = "killed";
            w.lastStopReason = "cancelled";
          }
          w.pendingWake = false;
          for (const task of s.tasks.filter((t) => t.owner === w.name)) {
            if (task.status !== "done") {
              task.status = "failed";
              task.outcome = "failed";
              const d = activeDispatchOf(task);
              if (d) {
                d.endedAt = Date.now();
                d.outcome = "failed";
                d.stopReason = "cancelled";
              }
              task.activeDispatchId = null;
            }
          }
        }
        if (!name) s.status = "stopped";
        const cascadeCount = name ? targets.length - 1 : 0;
        this.log(s, {
          body: name
            ? `已停止 @${name}${cascadeCount > 0 ? `（含级联子成员 ${cascadeCount} 名）` : ""}`
            : "协作组已停止",
        });
      }),
    );
  }

  finish(id) {
    return this.run(() =>
      this.change(
        this.group(id),
        (s) => {
          if (s.workers.some((w) => w.activeTurnId || w.pendingWake || w.state === "starting")) {
            throw Error("仍有活动或排队任务，请先等待或停止");
          }
          s.status = "completed";
          s.alert = null;
          for (const w of s.workers) if (!terminal(w)) w.state = "stopped";
          this.log(s, { body: "协作组已收尾，保留所有分支" });
        },
        true,
      ),
    );
  }

  cleanup(id, name, remove) {
    return this.run(() =>
      this.change(
        this.group(id),
        async (s) => {
          const w = named(s, name);
          if (!terminal(w) || !w.worktree || w.worktree.cleanedAt) {
            throw Error("请先停止有独立工作区的成员");
          }
          await remove(w);
          w.worktree.cleanedAt = Date.now();
        },
        true,
      ),
    );
  }
}
