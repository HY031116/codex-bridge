// 零 Token 异步回合等待脚本：监听 codex-bridge 写入的事件文件，在任务完成、需要权限审批或出错时立刻退出并输出结构化交接摘要。
import fs from "node:fs";
import { cardText, turnCard } from "../server/turn-card.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { claimDelegation, toSafeEventFileName } from "../server/acp-client.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, "..");

const TERMINAL_STATUSES = new Set(["completed", "waiting_permission", "error", "disconnected"]);

/**
 * 解析命令行参数。
 */
function parseArgs(argv) {
  const sessions = [];
  const turns = new Map();
  let swarm;
  let allBoardEvents = false;
  let autoDelegateSec = 0;
  const skipPermissions = [];
  let dataDir = path.join(PLUGIN_ROOT, ".data");
  let turnId = "";
  let mode = "any";
  let timeoutSec = 1800;
  let jsonOutput = false;
  let mergeMs = 250;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--auto-delegate-sec") {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) autoDelegateSec = n;
    } else if (arg === "--swarm") {
      const match = /^(swarm_[a-f0-9-]+)@(\d+)$/.exec(argv[++i]);
      if (!match) throw Error("协作组游标无效");
      swarm = { id: match[1], seq: Number(match[2]) };
    } else if (arg === "--all-board-events") {
      allBoardEvents = true;
    } else if (arg === "--target" || arg.startsWith("--target=")) {
      const pair = arg === "--target" ? argv[++i] : arg.slice(9);
      const split = pair?.lastIndexOf("@") ?? -1;
      if (split < 1 || split === pair.length - 1) throw Error("目标应为 sessionId@turnId");
      const id = pair.slice(0, split);
      sessions.push(id);
      turns.set(id, pair.slice(split + 1));
    } else if (arg === "--session" && argv[i + 1]) {
      for (const s of argv[++i].split(",")) {
        if (s.trim()) sessions.push(s.trim());
      }
    } else if (arg.startsWith("--session=")) {
      for (const s of arg.slice("--session=".length).split(",")) {
        if (s.trim()) sessions.push(s.trim());
      }
    } else if (arg === "--turn" && argv[i + 1]) {
      turnId = argv[++i].trim();
    } else if (arg.startsWith("--turn=")) {
      turnId = arg.slice("--turn=".length).trim();
    } else if (arg === "--skip-permission" && argv[i + 1]) {
      for (const p of argv[++i].split(",")) {
        if (p.trim()) skipPermissions.push(p.trim());
      }
    } else if (arg.startsWith("--skip-permission=")) {
      for (const p of arg.slice("--skip-permission=".length).split(",")) {
        if (p.trim()) skipPermissions.push(p.trim());
      }
    } else if (arg === "--mode" && argv[i + 1]) {
      mode = argv[++i].trim();
    } else if (arg.startsWith("--mode=")) {
      mode = arg.slice("--mode=".length).trim();
    } else if (arg === "--timeout" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) timeoutSec = n;
    } else if (arg.startsWith("--timeout=")) {
      const n = Number(arg.slice("--timeout=".length));
      if (Number.isFinite(n) && n > 0) timeoutSec = n;
    } else if (arg === "--merge-ms" || arg.startsWith("--merge-ms=")) {
      const n = Number(arg === "--merge-ms" ? argv[++i] : arg.slice("--merge-ms=".length));
      if (Number.isFinite(n)) mergeMs = Math.max(0, Math.min(2000, Math.round(n)));
    } else if (arg === "--json") {
      jsonOutput = true;
    }
  }

  return {
    dataDir: path.resolve(dataDir),
    swarm, allBoardEvents, turns, autoDelegateSec,
    sessions: Array.from(new Set(sessions)),
    skipPermissions: new Set(skipPermissions),
    turnId,
    mode: mode === "all" ? "all" : "any",
    timeoutSec,
    jsonOutput,
    mergeMs,
  };
}

/**
 * 安全读取单个会话事件文件；文件尚未创建或正在写入导致解析失败时返回 null。
 */
function readEvent(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf-8");
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

// 监听者只能延长宽限期，不能提前委托或改变原审批策略。
function notifyAt(p) {
  return Math.max(p.delegateAt, (p.createdAt || 0) + opts.autoDelegateSec * 1000);
}

// 每条审批独立分类。旧事件没有实例标识时仍支持单次通知。
function classify(evt, p, now) {
  const id = p.permissionId;
  if (!id || opts.skipPermissions.has(id) || p.delegatedByHost ||
      fs.existsSync(markerPath(id))) return "alreadyNotified";
  if (evt.bridgeInstanceId && (p.bridgeInstanceId !== evt.bridgeInstanceId ||
      p.sessionId !== evt.sessionId || p.turnId !== evt.turnId ||
      !Number.isSafeInteger(p.eventSeq) || p.eventSeq < 1 || !(p.eventSeq <= evt.eventSeq))) {
    return "alreadyNotified";
  }
  if (p.holdAutoDelegate || !Number.isFinite(p.delegateAt) || !(p.delegateAfterMs > 0)) return "manual";
  return notifyAt(p) > now ? "gracePending" : "delegated";
}

function markerPath(id) {
  return path.join(watchesDir, "delegated_" + toSafeEventFileName(id));
}

// 独占创建标记，多个监听者同时到期也只通知一次；用户接管后继续等待其决定。
function selectPermissions(evt, now) {
  const groups = { delegated: [], manual: [], gracePending: [], alreadyNotified: [] };
  for (const p of evt.pendingPermissions || []) groups[classify(evt, p, now)].push(p);
  const delegated = groups.delegated.filter((p) => claimDelegation(watchesDir, p, now));
  const manual = groups.manual.filter((p) => !p.holdAutoDelegate);
  const pendingPermissions = delegated.length ? delegated : manual;
  if (!pendingPermissions.length) return null;
  return { ...evt, summary: undefined, pendingPermissions, permissionState: delegated.length ? "delegated" : "manual" };
}

function isReadyEvent(evt, expectedTurnId) {
  return evt && (!expectedTurnId || evt.turnId === expectedTurnId) &&
    TERMINAL_STATUSES.has(evt.status) && evt.status !== "waiting_permission";
}

/**
 * 构造报告审批后立即后台续听的 wait-turn 命令（确保侧边栏直接点放行也不会漏接完成通知）。
 */
function buildResumeWaitCommand(opts, permIds = []) {
  const normalizedDataDir = opts.dataDir.replace(/\\/g, "/");
  const allSkip = Array.from(new Set([...opts.skipPermissions, ...permIds.filter(Boolean)]));
  const parts = [
    `node "${__filename}"`,
    `--data-dir "${normalizedDataDir}"`,
    `--merge-ms ${opts.mergeMs}`,
    ...opts.sessions.map((s) => opts.turns.has(s) ? `--target "${s}@${opts.turns.get(s)}"` : `--session "${s}"`),
  ];
  if (opts.autoDelegateSec) parts.push("--auto-delegate-sec " + opts.autoDelegateSec);
  if (opts.swarm) parts.push("--swarm " + opts.swarm.id + "@" + opts.swarm.seq);
  if (opts.allBoardEvents) parts.push("--all-board-events");
  if (opts.sessions.length === 1 && opts.turnId) {
    parts.push(`--turn "${opts.turnId}"`);
  }
  if (opts.mode && opts.sessions.length > 1) {
    parts.push(`--mode ${opts.mode}`);
  }
  if (allSkip.length > 0) {
    parts.push(`--skip-permission "${allSkip.join(",")}"`);
  }
  return parts.join(" ");
}

/**
 * 安全读取 Swarm 看板新增的高优消息与未决提问摘要，唤醒时免去额外一轮查询往返。
 */
function buildSwarmBoardEvent(dataDir, id, sinceSeq, meta, allBoardEvents = false) {
  const dir = path.join(dataDir, "swarms", id);
  let board = [];
  try {
    const raw = fs.readFileSync(path.join(dir, "board.jsonl"), "utf-8");
    board = raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    board = [];
  }
  const tasks = readEvent(path.join(dir, "tasks.json"));
  const fresh = board.filter((m) => m.seq > sinceSeq && (allBoardEvents || m.priority === "actionable"));
  const repliedIds = new Set(
    board.filter((m) => m.from === "coordinator" && m.replyTo).map((m) => m.replyTo),
  );
  const openRequests = board
    .filter((m) =>
      m.from !== "coordinator" &&
      (m.type === "question" || m.type === "escalation") &&
      Array.isArray(m.to) && (m.to.includes("coordinator") || m.to.includes("all")) &&
      !repliedIds.has(m.messageId),
    )
    .map((m) => ({
      seq: m.seq,
      messageId: m.messageId,
      from: m.from,
      type: m.type,
      body: String(m.body || "").slice(0, 200),
    }));
  const silentStopped = Array.isArray(tasks)
    ? tasks.filter((t) => t.stoppedWithoutReport).map((t) => `@${t.owner}`)
    : [];
  const nextSeq = allBoardEvents ? (meta.seq ?? sinceSeq) : (meta.coordinatorSeq ?? meta.seq ?? sinceSeq);
  return {
    sessionId: id,
    status: "board_update",
    seq: nextSeq,
    boardSeq: meta.seq ?? nextSeq,
    title: meta.title || "协作组更新",
    alert: meta.alert || null,
    readyToFinish: Boolean(meta.readyToFinish),
    openRequests,
    silentStopped,
    items: fresh.slice(-6).map((m) => ({
      seq: m.seq,
      messageId: m.messageId,
      from: m.from,
      type: m.type,
      body: String(m.body || "").slice(0, 240),
    })),
  };
}

/**
 * 将单个或一组事件格式化为简洁可读的结构化交接报告。
 */
function formatEventReport(events, timedOut = false, opts = null) {
  const blocks = [];
  if (timedOut) {
    blocks.push("[Codex 通知] 等待超时，以下为当前会话状态快照（可继续挂起等待或调用 codex_get_session）：");
  }

  for (const evt of events) {
    if (!evt) continue;
    const lines = [];
    if (evt.status === "board_update") {
      lines.push(
        `[Swarm 协调者通知] ${evt.title || evt.sessionId} (${evt.sessionId}) | 游标: ${evt.seq}${evt.readyToFinish ? " | 状态: 全部完成待收尾" : ""}`,
      );
      if (evt.alert) lines.push(`告警: ${evt.alert}`);
      if (evt.silentStopped?.length) {
        lines.push(`停机未报告: ${evt.silentStopped.join("、")}（请核查其最后输出或要求补交 task_report）`);
      }
      if (evt.openRequests?.length) {
        lines.push("待回复请求（用 codex_swarm_post 传 replyTo 关闭并唤醒）:");
        for (const r of evt.openRequests.slice(0, 5)) {
          lines.push(`- [${r.type}] @${r.from} replyTo=${r.messageId}: ${r.body}`);
        }
      }
      if (evt.items?.length) {
        lines.push("新增关键动态:");
        for (const m of evt.items) {
          lines.push(`- #${m.seq} [${m.type || "update"}] @${m.from}: ${m.body}`);
        }
      } else {
        lines.push("看板已更新，可用 codex_swarm_snapshot 读取增量消息。");
      }
      lines.push(
        `处理后可用 codex_swarm_snapshot({ swarmId: "${evt.sessionId}", ackCoordinatorSeq: ${evt.seq} }) 确认已读并按需调用 codex_swarm_wait 续听。`,
      );
      blocks.push(lines.join("\n"));
      continue;
    }
    lines.push(
      `[Codex 通知] 会话 ${evt.title || evt.sessionId} (${evt.sessionId}) | 状态: ${evt.status}${evt.turnId ? ` | 回合: ${evt.turnId}` : ""}`,
    );
    if (evt.worktree?.branch) {
      lines.push(`隔离分支: ${evt.worktree.branch} | 目录: ${evt.worktree.worktreePath}`);
    } else if (evt.cwd) {
      lines.push(`目录: ${evt.cwd}`);
    }

    if (evt.status === "waiting_permission") {
      const perms = Array.isArray(evt.pendingPermissions) ? evt.pendingPermissions : [];
      const isAutoDelegated = evt.permissionState === "delegated";
      if (!perms.length) {
        lines.push("暂无需要主对话处理的审批，继续监听。");
        blocks.push(lines.join("\n"));
        continue;
      }
      lines.push(isAutoDelegated ? "[Codex 审批超时委托] 待审批请求:" : "待审批请求:");
      for (const p of perms) {
        const optText = (p.options || []).map((o) => o.optionId || o.id).join(", ");
        const raw = p.toolCall?.rawInput;
        const detail = typeof raw === "string" ? raw : raw?.command || raw?.cmd || raw?.path || raw?.file_path;
        const title = String(p.toolCall?.title || p.toolCall?.kind || "敏感操作").slice(0, 100);
        const suffix = detail ? " | 目标摘要 " + String(detail).slice(0, 240) : "";
        lines.push(`- [${p.permissionId}] ${title}${suffix} | 可选项 ${optText.slice(0, 160)}`);
      }
      if (isAutoDelegated) {
        lines.push(
          "核对完整操作及授权后用 codex_respond_permission 单次响应，多项可用 codex_resolve_permissions。信息不足查询 permissions 视图或交用户。",
        );
      } else {
        lines.push(
          "请向用户展示审批说明；无论用户可能在侧边栏直接点放行还是回复确认，请立刻在后台启动以下续听命令（防止侧边栏放行后失联）：",
        );
      }
    } else if (evt.status === "completed") {
      lines.push(cardText(turnCard(evt.summary, evt.error, evt.stopReason)));
    } else if (evt.status === "error" || evt.status === "disconnected") {
      lines.push(cardText(turnCard(evt.summary, evt.error || "连接中断或未知错误", evt.stopReason)));
    } else {
      lines.push(`当前状态仍在运行中，可通过 codex_get_session 查看实时进度。`);
    }

    blocks.push(lines.join("\n"));
  }

  // 一批通知只需一条续听命令，跳过已报告项，保留仍在宽限期内的请求。
  const ids = events.flatMap((e) => (e.pendingPermissions || []).map((p) => p.permissionId));
  if (ids.length && opts) blocks.push(buildResumeWaitCommand(opts, ids));
  return blocks.join("\n\n---\n\n");
}

const opts = parseArgs(process.argv.slice(2));
if (opts.sessions.length === 0) {
  console.error("缺少必填参数 --session <sessionId>");
  process.exit(1);
}

const eventsDir = path.join(opts.dataDir, "events");
const watchesDir = path.join(opts.dataDir, "watches");
const watchLockFile = path.join(watchesDir, `watch_${process.pid}.json`);
fs.mkdirSync(eventsDir, { recursive: true });
fs.mkdirSync(watchesDir, { recursive: true });
try {
  fs.writeFileSync(
    watchLockFile,
    JSON.stringify({
      pid: process.pid,
      sessions: opts.sessions,
      turnId: opts.turnId || null,
      startedAt: Date.now(),
    }),
    "utf-8",
  );
} catch {
  // 忽略监听标记写入失败
}

const targets = opts.sessions.map((sessionId) => ({
  sessionId,
  expectedTurn: opts.turns.get(sessionId) || (opts.sessions.length === 1 ? opts.turnId : ""),
  filePath: path.join(eventsDir, toSafeEventFileName(sessionId)),
}));


let finished = false;
let watcher = null;
let pollTimer = null;
let timeoutTimer = null;
let graceTimer = null;
let mergeDeadline = 0;

function cleanupWatchLock() {
  try {
    if (fs.existsSync(watchLockFile)) fs.unlinkSync(watchLockFile);
  } catch {
    // 忽略清理失败
  }
}

process.on("SIGINT", () => {
  cleanupWatchLock();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanupWatchLock();
  process.exit(0);
});

function finish(events, timedOut = false) {
  if (finished) return;
  finished = true;
  if (watcher) {
    try {
      watcher.close();
    } catch {
      // 忽略关闭异常
    }
  }
  if (pollTimer) clearInterval(pollTimer);
  if (timeoutTimer) clearTimeout(timeoutTimer);
  if (graceTimer) clearTimeout(graceTimer);
  cleanupWatchLock();

  if (opts.jsonOutput) {
    console.log(JSON.stringify({ timedOut, events }, null, 2));
  } else {
    console.log(formatEventReport(events, timedOut, opts));
  }
  process.exit(0);
}

function check() {
  if (finished) return;
  if (graceTimer) {
    clearTimeout(graceTimer);
    graceTimer = null;
  }
  const now = Date.now();
  const snapshots = targets.map((t) => {
    let event = readEvent(t.filePath);
    if (t.expectedTurn && event?.turnId !== t.expectedTurn) {
      event = readEvent(path.join(eventsDir, toSafeEventFileName(t.sessionId + "@" + t.expectedTurn)));
    }
    return { sessionId: t.sessionId, event: event?.sessionId === t.sessionId && (!t.expectedTurn || event.turnId === t.expectedTurn) ? event : null };
  });

  // 窗口从首个到期项开始，后续事件不延长。到期重新读取，期间用户处理的请求不再委托。
  let nextGraceMs = Infinity;
  const ready = [];
  for (const { event } of snapshots) {
    if (event?.status !== "waiting_permission") continue;
    for (const p of event.pendingPermissions || []) {
      const state = classify(event, p, now);
      if (state === "gracePending") nextGraceMs = Math.min(nextGraceMs, notifyAt(p) - now);
      if (state === "delegated" || (state === "manual" && !p.holdAutoDelegate)) {
        ready.push(event);
        break;
      }
    }
  }
  if (ready.length) {
    if (!mergeDeadline) mergeDeadline = now + opts.mergeMs;
    if (mergeDeadline > now) {
      graceTimer = setTimeout(check, mergeDeadline - now);
      return;
    }
    const batch = ready.map((evt) => selectPermissions(evt, now)).filter(Boolean);
    if (batch.length) return finish(batch, false);
  }
  mergeDeadline = 0;

  if (opts.mode === "any") {
    const hit = snapshots.find((s) => isReadyEvent(s.event));
    if (hit) {
      finish([hit.event], false);
      return;
    }
    if (opts.swarm) {
      const { id, seq } = opts.swarm;
      const meta = readEvent(path.join(opts.dataDir, "swarms", id, "swarm.json"));
      const currentCursor = opts.allBoardEvents
        ? meta?.seq
        : (Number.isInteger(meta?.coordinatorSeq) ? meta.coordinatorSeq : meta?.seq);
      if (meta?.swarmId === id && currentCursor > seq) {
        finish([buildSwarmBoardEvent(opts.dataDir, id, seq, meta, opts.allBoardEvents)], false);
        return;
      }
    }
  } else {
    const allDone = snapshots.every((s) => isReadyEvent(s.event));
    if (allDone) {
      finish(
        snapshots.map((s) => s.event),
        false,
      );
      return;
    }
  }

  // 若存在处于审批宽限期（如 10s 倒计时）的事件，精准预约到期后再检查一次
  if (Number.isFinite(nextGraceMs) && nextGraceMs > 0) {
    graceTimer = setTimeout(check, nextGraceMs + 40);
  }
}

// 启动时先检查一次，防止事件在监听前已秒级落盘
check();

if (!finished) {
  try {
    watcher = fs.watch(eventsDir, () => check());
    watcher.on("error", () => {});
  } catch {
    // 某些环境下 fs.watch 不可用时由定时兜底接管
  }

  // 轻量兜底检查，规避 Windows 下 fs.watch 偶发漏事件
  pollTimer = setInterval(check, 800);

  timeoutTimer = setTimeout(() => {
    // 等待进程超时不等同于审批到期，连 JSON 输出也不得泄露未委托项。
    const fallback = targets.map((t) => {
      const evt = readEvent(t.filePath);
      if (evt?.sessionId !== t.sessionId || (t.expectedTurn && evt.turnId !== t.expectedTurn)) return { sessionId: t.sessionId, status: "unknown" };
      return { ...evt, pendingPermissions: [] };
    });
    finish(fallback, true);
  }, opts.timeoutSec * 1000);
}
