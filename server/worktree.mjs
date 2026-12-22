// Git Worktree 隔离管理模块：为并行多 Agent 编码任务创建独立分支与工作目录，并在验收后检视或清理。
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

/**
 * 执行 Git 子命令并返回去除末尾换行的输出，失败时抛出包含 stderr 的中文异常。
 */
function runGit(args, cwd) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf-8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd();
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : "";
    const stdout = err?.stdout ? String(err.stdout).trim() : "";
    const detail = stderr || stdout || err?.message || String(err);
    throw new Error(`Git 命令失败 (git ${args.join(" ")}): ${detail}`);
  }
}

/**
 * 生成短随机 Worktree 标识（YYYYMMDD-HHmmss-<4位hex>）。
 */
function buildWorktreeSlug() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
  ].join("") +
    "-" +
    [pad(now.getHours()), pad(now.getMinutes()), pad(now.getSeconds())].join("");
  const rand = crypto.randomBytes(2).toString("hex");
  return `${stamp}-${rand}`;
}

/**
 * 清理分支名中不合法字符，确保符合 Git 分支命名规则。
 */
function sanitizeBranchName(raw) {
  return String(raw || "")
    .trim()
    .replace(/[\s~^:?*\[\\]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * 在隔离 Worktree 目录内执行可选初始化命令（仅由协调者显式传入，不接受来自不可信消息的注入）。
 */
export async function runWorktreeSetup({ worktreePath, setupCommand, timeoutMs = 5 * 60 * 1000 } = {}) {
  const command = typeof setupCommand === "string" ? setupCommand.trim() : "";
  if (!command) return null;
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    throw new Error("Worktree 目录不存在，无法执行初始化命令");
  }
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const isWin = process.platform === "win32";
    const shell = isWin ? process.env.ComSpec || "cmd.exe" : "/bin/sh";
    const shellArgs = isWin ? ["/d", "/s", "/c", command] : ["-lc", command];
    const child = spawn(shell, shellArgs, {
      cwd: worktreePath,
      env: process.env,
      windowsHide: true,
      windowsVerbatimArguments: isWin,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // 忽略超时终止异常
      }
    }, timeoutMs);
    timer.unref?.();
    const appendCap = (cur, chunk, limit = 4000) => {
      const next = cur + chunk.toString("utf-8");
      return next.length > limit ? next.slice(next.length - limit) : next;
    };
    child.stdout?.on("data", (c) => {
      stdout = appendCap(stdout, c);
    });
    child.stderr?.on("data", (c) => {
      stderr = appendCap(stderr, c);
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        command,
        exitCode: null,
        timedOut,
        output: String(err?.message || err).slice(0, 1200),
        durationMs: Date.now() - startedAt,
      });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n").slice(-1200);
      resolve({
        ok: !timedOut && code === 0,
        command,
        exitCode: timedOut ? null : code,
        timedOut,
        output: combined,
        durationMs: Date.now() - startedAt,
      });
    });
  });
}

/**
 * 为指定仓库创建隔离的 Git Worktree 目录与新分支。
 */
export async function createIsolatedWorktree({
  repoDir,
  dataDir,
  title,
  branch,
  setupCommand,
  setupTimeoutMs,
} = {}) {
  if (!repoDir) {
    throw new Error("创建 Worktree 必须提供仓库目录 repoDir");
  }
  if (!dataDir) {
    throw new Error("创建 Worktree 必须提供数据目录 dataDir");
  }

  let repoRoot;
  try {
    repoRoot = path.resolve(runGit(["rev-parse", "--show-toplevel"], repoDir));
  } catch {
    throw new Error("当前目录不是 Git 仓库，无法开启 Worktree 隔离");
  }

  let baseRef = "";
  try {
    const branchRef = runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoRoot);
    baseRef =
      branchRef && branchRef !== "HEAD"
        ? branchRef
        : runGit(["rev-parse", "--short", "HEAD"], repoRoot);
  } catch {
    throw new Error("当前 Git 仓库尚未有任何提交（HEAD 无效），无法创建 Worktree");
  }

  // 固定创建时的提交，避免分支移动改变对比基线。逐文件统计未跟踪文件，重命名按一项计算。
  const baseCommit = runGit(["rev-parse", "HEAD"], repoRoot);
  const records = runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], repoRoot).split("\0");
  let sourceUncommittedFilesCount = 0;
  for (let i = 0; i < records.length; i++) {
    if (!records[i]) continue;
    sourceUncommittedFilesCount++;
    if (/[RC]/.test(records[i].slice(0, 2))) i++;
  }
  const slug = buildWorktreeSlug();
  const safeCustom = sanitizeBranchName(branch);
  const targetBranch = safeCustom || `codex/${slug}`;
  const worktreesRoot = path.join(path.resolve(dataDir), "worktrees");
  await fsp.mkdir(worktreesRoot, { recursive: true });

  const worktreePath = path.join(worktreesRoot, slug);
  runGit(["worktree", "add", "-b", targetBranch, worktreePath, baseCommit], repoRoot);

  const setupResult = setupCommand
    ? await runWorktreeSetup({ worktreePath, setupCommand, timeoutMs: setupTimeoutMs })
    : null;

  return {
    repoRoot,
    worktreePath,
    branch: targetBranch,
    baseRef,
    baseCommit,
    sourceDirty: sourceUncommittedFilesCount > 0,
    sourceUncommittedFilesCount,
    title: title ? String(title).trim() : "",
    setupCommand: setupCommand ? String(setupCommand).trim() : "",
    setupResult,
    createdAt: Date.now(),
  };
}

/**
 * 查询隔离 Worktree 的工作区改动状态、提交差异与 Diff 统计。
 */
export async function getWorktreeStatus({ repoRoot, worktreePath, branch, baseRef,
  baseCommit, sourceDirty, sourceUncommittedFilesCount } = {}) {
  const baseline = { baseCommit, sourceDirty, sourceUncommittedFilesCount };
  const compareRef = baseCommit || baseRef;
  const exists = Boolean(worktreePath && fs.existsSync(worktreePath));
  if (!exists) {
    return {
      ...baseline,
      exists: false,
      repoRoot: repoRoot || "",
      worktreePath: worktreePath || "",
      branch: branch || "",
      baseRef: baseRef || "",
      statusShort: "",
      workingDiffStat: "",
      stagedDiffStat: "",
      commitsAhead: "",
      branchDiffStat: "",
    };
  }

  const statusShort = runGit(["status", "--short"], worktreePath);
  const workingDiffStat = runGit(["diff", "--stat"], worktreePath);
  const stagedDiffStat = runGit(["diff", "--cached", "--stat"], worktreePath);

  let commitsAhead = "";
  let branchDiffStat = "";
  if (compareRef) {
    try {
      commitsAhead = runGit(["log", "--oneline", `${compareRef}..HEAD`], worktreePath);
      branchDiffStat = runGit(["diff", "--stat", `${compareRef}...HEAD`], worktreePath);
    } catch {
      // 基线分支若已被删除或改名则跳过对比
    }
  }

  return {
    ...baseline,
    exists: true,
    repoRoot: repoRoot || "",
    worktreePath,
    branch: branch || "",
    baseRef: baseRef || "",
    statusShort,
    workingDiffStat,
    stagedDiffStat,
    commitsAhead,
    branchDiffStat,
  };
}

/**
 * 清理隔离 Worktree 目录，并按需删除临时分支。
 */
export async function cleanupWorktree({
  repoRoot,
  worktreePath,
  branch,
  deleteBranch = false,
  force = false,
} = {}) {
  if (!repoRoot) {
    throw new Error("清理 Worktree 必须提供 repoRoot");
  }

  if (worktreePath && fs.existsSync(worktreePath)) {
    const args = ["worktree", "remove"];
    if (force) args.push("--force");
    args.push(worktreePath);
    runGit(args, repoRoot);
  }

  // 清理残余的 Git worktree 管理元数据
  try {
    runGit(["worktree", "prune"], repoRoot);
  } catch {
    // 忽略 prune 非致命错误
  }

  let branchDeleted = false;
  if (deleteBranch && branch) {
    try {
      runGit(["branch", force ? "-D" : "-d", branch], repoRoot);
      branchDeleted = true;
    } catch (err) {
      const msg = err?.message || "";
      if (!/not found/i.test(msg)) {
        throw err;
      }
    }
  }

  return {
    removed: true,
    worktreePath: worktreePath || "",
    branchDeleted,
  };
}
