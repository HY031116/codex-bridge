// 零 Token 异步回合等待脚本：监听 codex-bridge 写入的事件文件，在任务完成、需要权限审批或出错时立刻退出并输出结构化交接摘要。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { toSafeEventFileName } from "../server/acp-client.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, "..");

const TERMINAL_STATUSES = new Set(["completed", "waiting_permission", "error", "disconnected"]);

/**
 * 解析命令行参数。
 */
function parseArgs(argv) {
  const sessions = [];
  const skipPermissions = [];
  let dataDir = path.join(PLUGIN_ROOT, ".data");
  let turnId = "";
  let mode = "any";
  let timeoutSec = 1800;
  let jsonOutput = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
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
    } else if (arg === "--json") {
      jsonOutput = true;
    }
  }

  return {
    dataDir: path.resolve(dataDir),
    sessions: Array.from(new Set(sessions)),
    skipPermissions: new Set(skipPermissions),
    turnId,
    mode: mode === "all" ? "all" : "any",
    timeoutSec,
    jsonOutput,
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

function getActivePendingPermissions(evt, skipPermissions = new Set()) {
  const perms = Array.isArray(evt?.pendingPermissions) ? evt.pendingPermissions : [];
  if (skipPermissions.size === 0) return perms;
  return perms.filter((p) => !p?.permissionId || !skipPermissions.has(p.permissionId));
}

/**
 * 计算审批宽限倒计时剩余毫秒数；若已有到期或无需等待的审批则返回 0，仍在宽限期内则返回正数毫秒。
 */
function getPermissionGraceRemainingMs(evt, skipPermissions = new Set(), now = Date.now()) {
  if (!evt || evt.status !== "waiting_permission") return 0;
  const activePerms = getActivePendingPermissions(evt, skipPermissions);
  if (activePerms.length === 0) return 0;
  let minRemaining = Infinity;
  for (const p of activePerms) {
    if (p?.holdAutoDelegate || !Number.isFinite(p?.delegateAt) || p.delegateAt <= now) {
      return 0;
    }
    minRemaining = Math.min(minRemaining, p.delegateAt - now);
  }
  return Number.isFinite(minRemaining) ? Math.max(0, minRemaining) : 0;
}

/**
 * 判断事件是否已到达可唤醒主 Agent 的终态或中断态。
 */
function isReadyEvent(evt, expectedTurnId, skipPermissions = new Set(), now = Date.now()) {
  if (!evt || !TERMINAL_STATUSES.has(evt.status)) return false;
  if (expectedTurnId && evt.turnId && evt.turnId !== expectedTurnId) {
    return false;
  }
  if (evt.status === "waiting_permission") {
    const activePerms = getActivePendingPermissions(evt, skipPermissions);
    if (activePerms.length === 0) {
      return false;
    }
    // 审批处于用户处理宽限期内（如 10s 倒计时）时先不唤醒主对话，等超时后再委托 Antigravity
    if (getPermissionGraceRemainingMs(evt, skipPermissions, now) > 0) {
      return false;
    }
  }
  return true;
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
    ...opts.sessions.map((s) => `--session "${s}"`),
  ];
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
      const activePerms = getActivePendingPermissions(evt, opts?.skipPermissions || new Set());
      const now = Date.now();
      const isAutoDelegated = activePerms.some(
        (p) =>
          !p?.holdAutoDelegate &&
          Number(p?.delegateAfterMs) > 0 &&
          Number.isFinite(p?.delegateAt) &&
          now >= p.delegateAt,
      );
      lines.push(isAutoDelegated ? "[Codex 审批超时委托] 待审批请求:" : "待审批请求:");
      if (perms.length === 0) {
        lines.push("- 会话处于等待审批状态，请调用 codex_get_session 查看详情。");
      } else {
        for (const p of perms) {
          const optText = (p.options || [])
            .map((o) => `${o.optionId || o.id}(${o.name || o.kind || ""})`)
            .join(", ");
          const rawInput = p.toolCall?.rawInput;
          const cmdOrPath =
            rawInput && typeof rawInput === "object"
              ? rawInput.command || rawInput.cmd || rawInput.path || rawInput.file_path || ""
              : typeof rawInput === "string"
                ? rawInput
                : "";
          const detailSuffix = cmdOrPath ? ` | 目标: ${String(cmdOrPath).slice(0, 240)}` : "";
          lines.push(
            `- [${p.permissionId}] ${p.toolCall?.title || p.toolCall?.kind || "敏感操作"}${detailSuffix}${optText ? ` | 可选项: ${optText}` : ""}`,
          );
        }
      }
      const permIds = perms.map((p) => p.permissionId).filter(Boolean);
      const resumeCmd = opts ? buildResumeWaitCommand(opts, permIds) : "";
      if (isAutoDelegated) {
        lines.push(
          "用户在倒计时内未手动处理，现已自动委托给 Antigravity 代理审批：",
          "1. 若属于常规安全开发操作（读写工作区文件、编译、跑测试、只读检查等），请直接调用 `codex_respond_permission` 批准放行（优先选择 `allow_once`），并立刻在后台重新挂起 `wait-turn.mjs` 继续等待任务完成；",
          "2. 若涉及不可逆删除、强推 Git 或访问敏感凭据等高危操作，请勿私自放行，向用户告警并在后台挂起下方续听命令：",
        );
      } else {
        lines.push(
          "请向用户展示审批说明；无论用户可能在侧边栏直接点放行还是回复确认，请立刻在后台启动以下续听命令（防止侧边栏放行后失联）：",
        );
      }
      if (resumeCmd) lines.push(resumeCmd);
    } else if (evt.status === "completed") {
      const summary = evt.summary || {};
      const files = Array.isArray(summary.modifiedFiles) ? summary.modifiedFiles : [];
      const cmds = Array.isArray(summary.commandsRun) ? summary.commandsRun : [];
      if (files.length > 0) {
        lines.push(`改动文件 (${files.length}): ${files.join(", ")}`);
      }
      if (cmds.length > 0) {
        lines.push(`执行命令 (${cmds.length}): ${cmds.join(" ; ")}`);
      }
      if (typeof summary.toolCallsCount === "number" && summary.toolCallsCount > 0) {
        lines.push(`工具调用数: ${summary.toolCallsCount}`);
      }
      const text = String(summary.assistantText || "").trim();
      if (text) {
        const maxLen = 3500;
        const body =
          text.length > maxLen
            ? `${text.slice(0, maxLen)}\n...(输出已截断，完整内容请调用 codex_get_session 查看)`
            : text;
        lines.push(`回复摘要:\n${body}`);
      } else {
        lines.push(`回合已完成（stopReason=${evt.stopReason || "end_turn"}）。`);
      }
    } else if (evt.status === "error" || evt.status === "disconnected") {
      lines.push(`错误信息: ${evt.error || "连接中断或未知错误"}`);
      const partial = String(evt.summary?.assistantText || "").trim();
      if (partial) {
        lines.push(`中断前已输出:\n${partial.slice(0, 1200)}`);
      }
    } else {
      lines.push(`当前状态仍在运行中，可通过 codex_get_session 查看实时进度。`);
    }

    blocks.push(lines.join("\n"));
  }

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
  filePath: path.join(eventsDir, toSafeEventFileName(sessionId)),
}));
const expectedTurn = targets.length === 1 ? opts.turnId : "";

let finished = false;
let watcher = null;
let pollTimer = null;
let timeoutTimer = null;
let graceTimer = null;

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
  const snapshots = targets.map((t) => ({
    sessionId: t.sessionId,
    event: readEvent(t.filePath),
  }));

  // 任何会话触发未跳过且已过宽限期的 waiting_permission 时立刻唤醒，避免多任务等待死锁
  const waiting = snapshots.find(
    (s) =>
      isReadyEvent(s.event, expectedTurn, opts.skipPermissions, now) &&
      s.event.status === "waiting_permission",
  );
  if (waiting) {
    const nowCheck = Date.now();
    for (const p of waiting.event?.pendingPermissions || []) {
      if (
        p?.permissionId &&
        !opts.skipPermissions.has(p.permissionId) &&
        !p.holdAutoDelegate &&
        Number(p.delegateAfterMs) > 0 &&
        Number.isFinite(p.delegateAt) &&
        nowCheck >= p.delegateAt
      ) {
        try {
          const marker = path.join(watchesDir, `delegated_${toSafeEventFileName(p.permissionId)}`);
          fs.writeFileSync(marker, JSON.stringify({ permissionId: p.permissionId, delegatedAt: nowCheck }), "utf-8");
        } catch {
          // 忽略防重标记写入失败
        }
      }
    }
    const out = opts.mode === "all" ? snapshots.map((s) => s.event || { sessionId: s.sessionId, status: "running" }) : [waiting.event];
    finish(out, false);
    return;
  }

  if (opts.mode === "any") {
    const hit = snapshots.find((s) => isReadyEvent(s.event, expectedTurn, opts.skipPermissions, now));
    if (hit) {
      finish([hit.event], false);
      return;
    }
  } else {
    const allDone = snapshots.every((s) => isReadyEvent(s.event, expectedTurn, opts.skipPermissions, now));
    if (allDone) {
      finish(
        snapshots.map((s) => s.event),
        false,
      );
      return;
    }
  }

  // 若存在处于审批宽限期（如 10s 倒计时）的事件，精准预约到期后再检查一次
  let nextGraceMs = Infinity;
  for (const s of snapshots) {
    if (expectedTurn && s.event?.turnId && s.event.turnId !== expectedTurn) continue;
    const rem = getPermissionGraceRemainingMs(s.event, opts.skipPermissions, now);
    if (rem > 0) nextGraceMs = Math.min(nextGraceMs, rem);
  }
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
    const fallback = targets.map(
      (t) => readEvent(t.filePath) || { sessionId: t.sessionId, status: "unknown" },
    );
    finish(fallback, true);
  }, opts.timeoutSec * 1000);
}
