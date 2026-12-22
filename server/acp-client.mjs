// ACP 客户端管理器：负责启动并维护 codex-acp 子进程、共享会话池、事件流归并以及权限审批队列。
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  client as createAcpClient,
  ndJsonStream,
} from "@agentclientprotocol/sdk";
import { compactHandover } from "./turn-card.mjs";
import { hostPolicy, PermissionPolicy } from "./permission-policy.mjs";
import { SwarmManager } from "./swarm-manager.mjs";
import { SwarmBoardMcpServer } from "./swarm-board-mcp.mjs";
import { createIsolatedWorktree } from "./worktree.mjs";
import { AccountManager } from "./account-manager.mjs";
import { CoordinatorNotifier } from "./coordinator-notifier.mjs";
import { WorkerAccountPool } from "./worker-pool.mjs";

/**
 * 规范化工作区路径（Windows 下统一大写盘符并去除末尾斜杠），避免同目录重复分组。
 */
function normalizeWorkspacePath(p) {
  const resolved = path.resolve(String(p || ""));
  if (process.platform === "win32" && /^[a-z]:/.test(resolved)) {
    return resolved[0].toUpperCase() + resolved.slice(1);
  }
  return resolved;
}

/**
 * 规范化附带图片列表（提取 base64 与 mimeType，过滤非法数据并限制数量）。
 */
function normalizeImageAttachments(images = []) {
  if (!Array.isArray(images)) return [];
  const out = [];
  for (const img of images) {
    if (!img || typeof img !== "object") continue;
    let mimeType = typeof img.mimeType === "string" ? img.mimeType.trim() : "";
    let data = typeof img.data === "string" ? img.data.trim() : "";
    if ((!data || !mimeType) && typeof img.dataUrl === "string") {
      const m = img.dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/);
      if (m) {
        mimeType = m[1];
        data = m[2];
      }
    }
    if (!mimeType.startsWith("image/") || !data) continue;
    out.push({
      name: typeof img.name === "string" ? img.name.slice(0, 80) : `image_${out.length + 1}.png`,
      mimeType,
      data,
    });
    if (out.length >= 4) break;
  }
  return out;
}

/**
 * 规范化 @ 文件引用列表，生成安全的 ACP resource_link 内容块与展示元信息。
 */
function normalizeFileMentions(mentions = [], baseCwd = "") {
  if (!Array.isArray(mentions)) return [];
  const out = [];
  const seen = new Set();
  for (const m of mentions) {
    if (!m || typeof m !== "object") continue;
    const rawPath = typeof m.path === "string" && m.path.trim()
      ? m.path.trim()
      : typeof m.uri === "string"
        ? uriToLocalPath(m.uri)
        : "";
    if (!rawPath) continue;
    const absPath = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : baseCwd
        ? path.resolve(baseCwd, rawPath)
        : "";
    if (!absPath) continue;
    const normKey = normalizeWorkspacePath(absPath).toLowerCase();
    if (seen.has(normKey)) continue;
    seen.add(normKey);
    const name = typeof m.name === "string" && m.name.trim()
      ? m.name.trim().slice(0, 120)
      : path.basename(absPath);
    out.push({
      name,
      path: absPath,
      relPath: baseCwd && isSubPathOf(absPath, baseCwd)
        ? path.relative(baseCwd, absPath).replace(/\\/g, "/")
        : name,
      uri: pathToFileURL(absPath).toString(),
    });
    if (out.length >= 10) break;
  }
  return out;
}

/**
 * 构造发送给 ACP session/prompt 或 _session/steering 的多模态内容块。
 */
function buildPromptBlocks(prompt, images = [], mentions = []) {
  const blocks = [];
  const text = String(prompt ?? "").trim();
  blocks.push({ type: "text", text: text || (images.length > 0 ? "请查看附带图片。" : "请查看引用的文件。") });
  for (const m of mentions) {
    blocks.push({ type: "resource_link", name: m.name, uri: m.uri });
  }
  for (const img of images) {
    blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
  }
  return blocks;
}

const IMAGE_EXT_BY_MIME = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};

const IMAGE_MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
};

function guessImageMimeType(target, fallback = "image/png") {
  const clean = String(target || "").split(/[?#]/)[0].trim().toLowerCase();
  const ext = path.extname(clean);
  return IMAGE_MIME_BY_EXT[ext] || fallback;
}

function isImageFilePath(target) {
  const clean = String(target || "").split(/[?#]/)[0].trim().toLowerCase();
  return Boolean(IMAGE_MIME_BY_EXT[path.extname(clean)]);
}

function uriToLocalPath(uri) {
  if (typeof uri !== "string") return "";
  const trimmed = uri.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return trimmed.replace(/^file:\/\/\/?/, "");
    }
  }
  if (/^https?:\/\//i.test(trimmed) || /^data:/i.test(trimmed)) return "";
  return trimmed;
}

function isSubPathOf(targetPath, rootPath) {
  if (!targetPath || !rootPath) return false;
  const rel = path.relative(path.resolve(rootPath), path.resolve(targetPath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isReadOnlyViewImageTool(item) {
  if (!item) return false;
  if (item.toolKind === "read") return true;
  return /^view\s+image\b/i.test(String(item.title || "").trim());
}

/**
 * 裁剪工具原始输出中过大的 base64 图片负载，防止事件与快照膨胀。
 */
function applyToolCallMeta(target, meta) {
  if (!target || !meta || typeof meta !== "object") return;
  const maxLen = 16000;
  const clipTail = (str) => (str.length > maxLen ? `... [前段已省略]\n${str.slice(-maxLen)}` : str);
  if (typeof meta.terminal_output_delta?.data === "string") {
    target.terminalOutput = clipTail(`${target.terminalOutput || ""}${meta.terminal_output_delta.data}`);
  } else if (typeof meta.terminal_output?.data === "string") {
    target.terminalOutput = clipTail(meta.terminal_output.data);
  }
  if (typeof meta.mcp_output_delta?.data === "string" && meta.mcp_output_delta.data.trim()) {
    target.mcpProgress = meta.mcp_output_delta.data.trim().slice(0, 500);
  }
  if (meta.terminal_exit && typeof meta.terminal_exit === "object") {
    if (typeof meta.terminal_exit.exit_code === "number") {
      target.exitCode = meta.terminal_exit.exit_code;
    } else if (meta.terminal_exit.exit_code === null) {
      target.exitCode = null;
    }
    if (meta.terminal_exit.signal != null) target.signal = meta.terminal_exit.signal;
  }
}

function sanitizeToolRawOutput(rawOutput, hasExtractedImage = false) {
  if (!rawOutput || typeof rawOutput !== "object" || Array.isArray(rawOutput)) {
    if (typeof rawOutput === "string" && rawOutput.length > 16000) {
      return `${rawOutput.slice(0, 4000)}... [truncated]`;
    }
    return rawOutput ?? null;
  }
  const cloned = { ...rawOutput };
  if (
    typeof cloned.result === "string" &&
    cloned.result.length > 1024 &&
    (hasExtractedImage || /^[A-Za-z0-9+/=\r\n]+$/.test(cloned.result.slice(0, 256)))
  ) {
    cloned.result = `[image base64 omitted; ${cloned.result.length} chars]`;
  }
  if (Array.isArray(cloned.content)) {
    cloned.content = cloned.content.map((entry) => {
      if (entry && entry.type === "image" && typeof entry.data === "string" && entry.data.length > 512) {
        return { ...entry, data: `[omitted ${entry.data.length} chars]` };
      }
      return entry;
    });
  }
  return cloned;
}

/**
 * 解析本机可用的 codex-acp 入口脚本或可执行文件。
 */
export function resolveCodexAcpLaunch() {
  if (process.env.CODEX_ACP_SCRIPT) {
    return { command: process.execPath, args: [process.env.CODEX_ACP_SCRIPT] };
  }
  const appData = process.env.APPDATA || "";
  const candidates = [
    path.join(appData, "npm", "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js"),
    "/usr/local/lib/node_modules/@agentclientprotocol/codex-acp/dist/index.js",
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return { command: process.execPath, args: [candidate] };
    }
  }
  if (process.platform === "win32") {
    return { command: "codex-acp.cmd", args: [] };
  }
  return { command: "codex-acp", args: [] };
}

/**
 * 解析 Codex 配置目录（优先 CODEX_HOME，否则回退到 ~/.codex）。
 */
function resolveCodexHomeDir() {
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

/**
 * 读取磁盘中 Codex 账号与全局状态非敏感指纹，用于检测外部（如 Codex Desktop / CLI）切号。
 * 注意：仅计算摘要与读取 account_id/auth_mode，绝不保存或输出明文凭据。
 */
export function readDiskAuthFingerprint(codexHome = resolveCodexHomeDir()) {
  const parts = [];
  let accountId = null;
  let authMode = null;

  try {
    const authPath = path.join(codexHome, "auth.json");
    if (fs.existsSync(authPath)) {
      const buf = fs.readFileSync(authPath);
      const hash = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
      parts.push(`auth:${hash}`);
      try {
        const parsed = JSON.parse(buf.toString("utf-8"));
        const apiKey =
          typeof parsed?.OPENAI_API_KEY === "string" ? parsed.OPENAI_API_KEY.trim() : "";
        authMode = parsed?.auth_mode || (apiKey ? "api_key" : null);
        accountId = parsed?.tokens?.account_id ?? null;
        if (!accountId && apiKey) {
          const keyHash = crypto.createHash("sha256").update(apiKey).digest("hex").slice(0, 12);
          accountId = `apikey:${keyHash}`;
        }
      } catch {
        // 忽略损坏 JSON，仅保留文件内容哈希
      }
    }
  } catch {
    // 不可读时忽略
  }

  // 仅当 auth.json 未提供有效账号标识时才回退读取 .codex-global-state.json，
  // 避免常驻 Codex Desktop App 遗留的旧 local-document-identity 引发误报切号
  if (parts.length === 0 || (!accountId && authMode !== "api_key")) {
    try {
      const gsPath = path.join(codexHome, ".codex-global-state.json");
      if (fs.existsSync(gsPath)) {
        const gs = JSON.parse(fs.readFileSync(gsPath, "utf-8"));
        const owner = gs?.["electron-renderer-content-owner"] || "";
        const gsAccountId =
          (owner && gs?.[`electron-owner-atoms:${owner}`]?.["local-document-identity"]?.accountId) ||
          "";
        if (owner || gsAccountId) {
          parts.push(`gs:${owner}:${gsAccountId}`);
          if (!accountId && gsAccountId) accountId = gsAccountId;
        }
      }
    } catch {
      // 忽略全局状态读取失败
    }
  }

  if (parts.length === 0) return null;
  return {
    fingerprint: parts.join("|"),
    accountId,
    authMode,
  };
}

/**
 * 读取文件首行（用于快速扫描 Codex rollout JSONL 的 session_meta 头）。
 */
function readFirstLineSync(filePath, maxBytes = 65536) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    if (bytesRead <= 0) return "";
    const text = buf.toString("utf-8", 0, bytesRead);
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(0, nl) : text;
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭失败
      }
    }
  }
}

/**
 * 扫描本地 Codex sessions / archived_sessions 目录中的 rollout 元数据，建立 sessionId -> 账号归属与文件路径映射。
 */
export function scanCodexRolloutMetaMap(codexHome = resolveCodexHomeDir()) {
  const map = new Map();
  if (!codexHome) return map;
  const roots = [path.join(codexHome, "sessions"), path.join(codexHome, "archived_sessions")];

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(fullPath);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        const firstLine = readFirstLineSync(fullPath);
        if (!firstLine) continue;
        try {
          const parsed = JSON.parse(firstLine);
          if (parsed?.type !== "session_meta" || !parsed?.payload) continue;
          const sid = parsed.payload.session_id || parsed.payload.id;
          if (!sid) continue;
          map.set(sid, {
            sessionId: sid,
            rolloutPath: fullPath,
            creatorAccountId: parsed.payload.creator_account_id || null,
            accountScoped: Boolean(parsed.payload.account_scoped),
            cwd: parsed.payload.cwd || null,
          });
        } catch {
          // 忽略损坏的首行
        }
      }
    }
  };

  for (const root of roots) {
    walk(root);
  }
  return map;
}

/**
 * 判断 rollout 用户消息块是否属于系统自动注入的 AGENTS.md 或环境上下文包裹块。
 */
function isInjectedContextText(text) {
  const s = String(text || "").trimStart();
  return (
    s.startsWith("# AGENTS.md instructions for ") ||
    s.startsWith("<environment_context>") ||
    s.startsWith("<INSTRUCTIONS>")
  );
}

/**
 * 从 apply_patch 等补丁文本中提取涉及修改的文件路径。
 */
function extractPatchPaths(patchText) {
  const files = [];
  const regex = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm;
  let m;
  while ((m = regex.exec(String(patchText || ""))) !== null) {
    const p = m[1].trim();
    if (p) files.push(p);
  }
  return files;
}

/**
 * 从本地 Codex rollout JSONL 文件中提取高保真的交接上下文与轻量时间线预览。
 */
export function extractRolloutHandoverContext(rolloutPath) {
  if (!rolloutPath || !fs.existsSync(rolloutPath)) return null;
  let raw = "";
  try {
    raw = fs.readFileSync(rolloutPath, "utf-8");
  } catch {
    return null;
  }

  let creatorAccountId = null;
  let cwd = null;
  const userPrompts = [];
  const assistantMessages = [];
  const modifiedFiles = new Set();
  const commandsRun = [];
  const previewTimeline = [];
  let lastError = null;
  let seq = 0;

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = obj.timestamp ? Date.parse(obj.timestamp) : Date.now();
    const pl = obj.payload;
    if (!pl || typeof pl !== "object") continue;

    if (obj.type === "session_meta") {
      if (pl.creator_account_id) creatorAccountId = pl.creator_account_id;
      if (pl.cwd) cwd = pl.cwd;
      continue;
    }

    if (obj.type === "response_item") {
      if (pl.type === "message" && (pl.role === "user" || pl.role === "assistant")) {
        const parts = [];
        for (const c of pl.content || []) {
          if (c && typeof c.text === "string" && c.text.trim()) {
            if (pl.role === "user" && isInjectedContextText(c.text)) continue;
            parts.push(c.text.trim());
          }
        }
        const joined = parts.join("\n\n").trim();
        if (!joined) continue;
        if (pl.role === "user") {
          userPrompts.push(joined);
          previewTimeline.push({
            id: `rollout_u_${++seq}`,
            kind: "user",
            author: "user",
            text: joined,
            createdAt: ts,
            updatedAt: ts,
          });
        } else {
          assistantMessages.push(joined);
          previewTimeline.push({
            id: `rollout_a_${++seq}`,
            kind: "assistant",
            text: joined,
            streaming: false,
            createdAt: ts,
            updatedAt: ts,
          });
        }
      } else if (pl.type === "custom_tool_call") {
        if (pl.name === "apply_patch") {
          for (const fp of extractPatchPaths(pl.input)) {
            modifiedFiles.add(fp);
          }
        } else if (typeof pl.input === "string" && pl.input.trim()) {
          commandsRun.push(pl.input.trim().slice(0, 200));
        }
      } else if (pl.type === "function_call") {
        try {
          const args = typeof pl.arguments === "string" ? JSON.parse(pl.arguments) : pl.arguments;
          if (args && typeof args === "object") {
            const cmd = args.cmd || args.command;
            if (typeof cmd === "string" && cmd.trim()) {
              commandsRun.push(cmd.trim());
            }
            const fp = args.path || args.file_path;
            if (typeof fp === "string" && fp.trim() && /write|edit|patch/i.test(pl.name || "")) {
              modifiedFiles.add(fp.trim());
            }
          }
        } catch {
          // 忽略非 JSON 工具参数
        }
      } else if (pl.type === "image_generation_call") {
        // 兼容 Responses API 原生生图记录：提取保存路径与修订提示词到轻量预览时间线
        const savedPath = typeof pl.saved_path === "string" ? pl.saved_path.trim() : "";
        const revisedPrompt = typeof pl.revised_prompt === "string" ? pl.revised_prompt.trim() : "";
        const imgName = savedPath ? path.basename(savedPath) : "generated_image.png";
        const content = [];
        if (revisedPrompt) content.push({ type: "text", text: `Revised prompt: ${revisedPrompt}` });
        if (savedPath) {
          content.push({
            type: "image",
            name: imgName,
            mimeType: guessImageMimeType(savedPath, "image/png"),
            path: savedPath,
            revisedPrompt,
          });
        }
        previewTimeline.push({
          id: `rollout_img_${++seq}`,
          kind: "tool_call",
          toolKind: "other",
          title: "Image generation",
          status: pl.status === "failed" ? "failed" : "completed",
          content,
          locations: savedPath ? [{ path: savedPath }] : [],
          rawInput: null,
          rawOutput: savedPath ? { savedPath, revisedPrompt } : { revisedPrompt },
          createdAt: ts,
          updatedAt: ts,
        });
      }
      continue;
    }

    if (obj.type === "event_msg") {
      if (pl.type === "task_complete" && pl.error?.message) {
        lastError = pl.error.message;
      } else if (pl.type === "error" && (pl.message || pl.error?.message)) {
        lastError = pl.message || pl.error?.message;
      } else if (pl.type === "turn_aborted" && pl.reason) {
        lastError = `回合中断：${pl.reason}`;
      }
    }
  }

  return {
    creatorAccountId,
    cwd,
    userPrompts,
    assistantMessages,
    modifiedFiles: Array.from(modifiedFiles),
    commandsRun,
    lastError,
    previewTimeline: previewTimeline.slice(-60),
  };
}

/**
 * 从 ~/.codex/config.toml 中提取 Codex Desktop 记录的 CODEX_CLI_PATH。
 */
function readCodexCliPathFromConfig(codexHome = resolveCodexHomeDir()) {
  try {
    const configPath = path.join(codexHome, "config.toml");
    if (!fs.existsSync(configPath)) return undefined;
    const raw = fs.readFileSync(configPath, "utf-8");
    const m = raw.match(/^\s*CODEX_CLI_PATH\s*=\s*(['"])([^'"]+)\1/m);
    if (m && m[2] && fs.existsSync(m[2])) {
      return m[2];
    }
  } catch {
    // 忽略读取失败
  }
  return undefined;
}

/**
 * 通过 PowerShell Get-AppxPackage 查询微软商店版 Codex Desktop 内置 codex.exe 路径（WindowsApps 不可 scandir 时尤为重要）。
 */
function findWindowsStoreCodexBinary() {
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty InstallLocation)",
      ],
      { encoding: "utf-8", timeout: 2500, windowsHide: true },
    ).trim();
    if (out) {
      const exe = path.join(out, "app", "resources", "codex.exe");
      if (fs.existsSync(exe)) return exe;
    }
  } catch {
    // 忽略 Appx 查询失败
  }
  return undefined;
}

/**
 * 读取 codex --version 输出中的主次修订号，用于在多份本机二进制中选出最新版。
 */
function readCodexBinaryVersion(exePath) {
  try {
    const out = execFileSync(exePath, ["--version"], {
      encoding: "utf-8",
      timeout: 2500,
      windowsHide: true,
    });
    const m = out.match(/(\d+)\.(\d+)\.(\d+)/);
    if (m) {
      return [Number(m[1]), Number(m[2]), Number(m[3])];
    }
  } catch {
    // 读取版本失败时返回 [0, 0, 0]
  }
  return [0, 0, 0];
}

/**
 * 将版本号元组格式化为可读字符串。
 */
function formatCodexVersion(tuple) {
  if (!Array.isArray(tuple) || tuple.every((n) => !n)) return null;
  return tuple.join(".");
}

/**
 * 扁平化 ACP configOption 中的可用选项值列表（兼容分组 options）。
 */
function extractConfigOptionValues(configOptions, idOrCategory) {
  if (!Array.isArray(configOptions)) return [];
  const opt = configOptions.find(
    (item) => item?.id === idOrCategory || item?.category === idOrCategory,
  );
  if (!opt || !Array.isArray(opt.options)) return [];
  const values = [];
  for (const entry of opt.options) {
    if (Array.isArray(entry?.options)) {
      for (const sub of entry.options) {
        if (sub?.value !== undefined) values.push(sub.value);
      }
    } else if (entry?.value !== undefined) {
      values.push(entry.value);
    }
  }
  return values;
}

/**
 * 将底层认证状态结构规范化为统一展示与指纹对象。
 */
function normalizeAuthStatus(raw) {
  if (!raw || typeof raw !== "object") return null;

  // 兼容 _auth/status_update 推送结构（使用 kind / account / label）与 authentication/status 结构（使用 type / email / name）
  let type = "unknown";
  let email = null;
  let name = null;
  let plan = null;

  if (typeof raw.kind === "string") {
    if (raw.kind === "account") {
      type = "chat-gpt";
      email =
        typeof raw.account?.email === "string" && raw.account.email.trim()
          ? raw.account.email.trim()
          : null;
      plan =
        typeof raw.account?.plan === "string" && raw.account.plan.trim()
          ? raw.account.plan.trim()
          : null;
      name = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : null;
    } else if (raw.kind === "api_key") {
      type = "api-key";
    } else if (raw.kind === "gateway" || raw.kind === "external") {
      type = "gateway";
      name =
        (typeof raw.detail === "string" && raw.detail.trim()) ||
        (typeof raw.label === "string" && raw.label.trim()) ||
        null;
    } else if (raw.kind === "none") {
      type = "unauthenticated";
    }
  } else {
    type = String(raw.type || "unknown");
    email = typeof raw.email === "string" && raw.email.trim() ? raw.email.trim() : null;
    name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : null;
  }

  let label = "未知认证";
  if (type === "chat-gpt" || type === "chatgpt") {
    const prefix = name && name.startsWith("ChatGPT") ? name : "ChatGPT";
    label = email ? `${prefix} (${email})` : `${prefix} 已登录`;
  } else if (type === "api-key" || type === "apiKey") {
    label = "API Key";
  } else if (type === "gateway") {
    label = name ? `网关 (${name})` : "自定义网关";
  } else if (type === "unauthenticated" || type === "none") {
    label = "未登录";
  }

  return {
    type,
    email,
    name,
    plan,
    label,
    fingerprint: `${type}:${email || name || ""}`,
  };
}

/**
 * 格式化时间窗口标签（如 300 分钟 -> "5h"，10080 分钟 -> "周"）。
 */
function formatRateLimitWindowLabel(mins) {
  if (typeof mins !== "number" || !Number.isFinite(mins) || mins <= 0) return "额度";
  if (mins < 60) return `${Math.round(mins)}m`;
  if (mins < 1440) return `${Math.round(mins / 60)}h`;
  if (mins < 10080) return `${Math.round(mins / 1440)}d`;
  return "周";
}

/**
 * 规范化单个速率限制窗口字段（统一输出剩余百分比与毫秒级重置时间）。
 */
function normalizeRateLimitWindow(win) {
  if (!win || typeof win !== "object") return null;
  const usedRaw = Number(win.usedPercent);
  const usedPercent = Number.isFinite(usedRaw) ? Math.max(0, Math.min(100, Math.round(usedRaw))) : 0;
  const leftPercent = Math.max(0, Math.min(100, 100 - usedPercent));
  const mins = typeof win.windowDurationMins === "number" ? win.windowDurationMins : null;
  const rawResets = typeof win.resetsAt === "number" && Number.isFinite(win.resetsAt) ? win.resetsAt : null;
  const resetsAtMs = rawResets !== null ? (rawResets < 1e12 ? rawResets * 1000 : rawResets) : null;

  return {
    usedPercent,
    leftPercent,
    windowDurationMins: mins,
    windowLabel: formatRateLimitWindowLabel(mins),
    resetsAtMs,
  };
}

/**
 * 将 codex app-server 的 account/rateLimits/read 响应规范化为前端可直接渲染的额度结构。
 */
export function normalizeRateLimits(raw) {
  if (!raw || typeof raw !== "object") return null;
  const byId = raw.rateLimitsByLimitId && typeof raw.rateLimitsByLimitId === "object"
    ? Object.entries(raw.rateLimitsByLimitId).filter(([, v]) => v && typeof v === "object")
    : [];
  const entries = byId.length > 0
    ? byId
    : raw.rateLimits && typeof raw.rateLimits === "object"
      ? [[raw.rateLimits.limitId || "codex", raw.rateLimits]]
      : [];

  if (entries.length === 0) return null;

  const buckets = entries.map(([fallbackId, snap]) => {
    const limitId = snap.limitId || fallbackId || "codex";
    const limitName = snap.limitName || (limitId === "codex" ? "Codex" : limitId);
    const primary = normalizeRateLimitWindow(snap.primary);
    const secondary = normalizeRateLimitWindow(snap.secondary);
    const credits = snap.credits && typeof snap.credits === "object"
      ? {
          hasCredits: Boolean(snap.credits.hasCredits),
          unlimited: Boolean(snap.credits.unlimited),
          balance: snap.credits.balance != null ? String(snap.credits.balance) : null,
        }
      : null;
    const individualLimit = snap.individualLimit && typeof snap.individualLimit === "object"
      ? {
          used: snap.individualLimit.used ?? null,
          limit: snap.individualLimit.limit ?? null,
          remainingPercent:
            typeof snap.individualLimit.remainingPercent === "number"
              ? Math.max(0, Math.min(100, Math.round(snap.individualLimit.remainingPercent)))
              : null,
          resetsAtMs:
            typeof snap.individualLimit.resetsAt === "number"
              ? (snap.individualLimit.resetsAt < 1e12
                  ? snap.individualLimit.resetsAt * 1000
                  : snap.individualLimit.resetsAt)
              : null,
        }
      : null;

    return {
      limitId,
      limitName,
      planType: snap.planType || null,
      primary,
      secondary,
      credits,
      individualLimit,
      spendControlReached: Boolean(snap.spendControlReached),
      rateLimitReachedType: snap.rateLimitReachedType || null,
    };
  });

  const primaryBucket = buckets.find((b) => b.limitId === "codex") || buckets[0];
  return {
    accountId: raw.accountId || null,
    ordinaryUsageAllowed: raw.ordinaryUsageAllowed !== false,
    planType: primaryBucket?.planType || null,
    primary: primaryBucket?.primary || null,
    secondary: primaryBucket?.secondary || null,
    credits: primaryBucket?.credits || null,
    individualLimit: primaryBucket?.individualLimit || null,
    spendControlReached: buckets.some((b) => b.spendControlReached),
    buckets,
    fetchedAt: Date.now(),
  };
}

/**
 * 通过本机 codex app-server 只读查询当前账号的速率限制与额度信息（不创建会话、零 token 消耗）。
 */
function readCodexRateLimitsViaBinary(exePath, timeoutMs = 4500, codexHome = null) {
  if (!exePath) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let child = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (child && !child.killed) {
        try {
          child.kill();
        } catch {
          // 忽略已退出
        }
      }
      resolve(val);
    };

    try {
      child = spawn(exePath, ["app-server"], {
        env: {
          ...process.env,
          ...(codexHome ? { CODEX_HOME: codexHome } : {}),
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      finish(null);
      return;
    }

    timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();

    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf-8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1) {
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: null })}\n`,
            );
          } else if (msg.id === 2) {
            finish(msg.result ?? null);
          }
        } catch {
          // 忽略非 JSON 行
        }
      }
    });
    child.on("error", () => finish(null));
    child.on("exit", () => finish(null));

    try {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            capabilities: { experimentalApi: true },
            clientInfo: { name: "codex-bridge", version: "1.0.0" },
          },
        })}\n`,
      );
    } catch {
      finish(null);
    }
  });
}

/**
 * 比较两个三段式版本号元组。
 */
function compareSemverTuple(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/**
 * 扫描本机可用的 codex 可执行文件（支持插件配置覆盖，其次扫描 Codex 桌面端、商店版与全局 CLI），优先选用最高版本。
 */
export function resolveCodexBinaryPath(overridePath = "") {
  const custom = typeof overridePath === "string" ? overridePath.trim() : "";
  if (custom) {
    const resolvedCustom = path.resolve(custom);
    if (fs.existsSync(resolvedCustom)) {
      return resolvedCustom;
    }
  }
  if (process.env.CODEX_PATH) return process.env.CODEX_PATH;
  if (process.platform !== "win32") return undefined;

  const appData = process.env.APPDATA || "";
  const localAppData = process.env.LOCALAPPDATA || "";
  const seen = new Set();
  const candidates = [];
  const pushCandidate = (exePath) => {
    if (!exePath || typeof exePath !== "string") return;
    const resolved = path.resolve(exePath);
    const key = resolved.toLowerCase();
    if (seen.has(key)) return;
    if (fs.existsSync(resolved)) {
      seen.add(key);
      candidates.push(resolved);
    }
  };

  // 1. Codex 桌面端写入 config.toml 的 CODEX_CLI_PATH（通常指向最新 WindowsApps 版本）
  pushCandidate(readCodexCliPathFromConfig());

  // 2. Microsoft Store AppX 包与 AppExecutionAlias
  if (localAppData) {
    pushCandidate(path.join(localAppData, "Microsoft", "WindowsApps", "codex.exe"));
    const desktopBinRoot = path.join(localAppData, "OpenAI", "Codex", "bin");
    try {
      for (const entry of fs.readdirSync(desktopBinRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        pushCandidate(path.join(desktopBinRoot, entry.name, "codex.exe"));
      }
    } catch {
      // 未安装旧版 Codex 桌面端缓存目录时忽略
    }
  }

  // 若配置里未包含 WindowsApps 路径，再尝试 Get-AppxPackage 兜底发现商店版
  if (!candidates.some((p) => /\\WindowsApps\\OpenAI\.Codex_/i.test(p))) {
    pushCandidate(findWindowsStoreCodexBinary());
  }

  // 3. npm 全局包与 codex-acp 内置二进制
  if (appData) {
    pushCandidate(
      path.join(
        appData,
        "npm",
        "node_modules",
        "@agentclientprotocol",
        "codex-acp",
        "node_modules",
        "@openai",
        "codex-win32-x64",
        "vendor",
        "x86_64-pc-windows-msvc",
        "bin",
        "codex.exe",
      ),
    );
    pushCandidate(
      path.join(
        appData,
        "npm",
        "node_modules",
        "@openai",
        "codex",
        "node_modules",
        "@openai",
        "codex-win32-x64",
        "vendor",
        "x86_64-pc-windows-msvc",
        "bin",
        "codex.exe",
      ),
    );
  }

  // 4. PATH 中的 codex.exe（仅保留 .exe，避免匹配到 .ps1/.cmd）
  try {
    const whereOut = execFileSync("where.exe", ["codex"], {
      encoding: "utf-8",
      timeout: 2000,
      windowsHide: true,
    });
    for (const line of whereOut.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && /\.exe$/i.test(trimmed)) {
        pushCandidate(trimmed);
      }
    }
  } catch {
    // PATH 中未找到时忽略
  }

  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];

  let best = candidates[0];
  let bestVer = readCodexBinaryVersion(best);
  let bestMtime = fs.statSync(best).mtimeMs;

  for (let i = 1; i < candidates.length; i++) {
    const cur = candidates[i];
    const curVer = readCodexBinaryVersion(cur);
    const curMtime = fs.statSync(cur).mtimeMs;
    const cmp = compareSemverTuple(curVer, bestVer);
    if (cmp > 0 || (cmp === 0 && curMtime > bestMtime)) {
      best = cur;
      bestVer = curVer;
      bestMtime = curMtime;
    }
  }
  return best;
}

/**
 * 从工具调用或更新内容中提取可读文本，便于向模型和侧边栏展示。
 */
function formatToolCallContent(items) {
  if (!Array.isArray(items) || items.length === 0) return [];
  return items.map((item) => {
    if (!item || typeof item !== "object") return { type: "unknown", text: String(item ?? "") };
    if (item.type === "diff") {
      return {
        type: "diff",
        path: item.path ?? "",
        oldText: item.oldText ?? "",
        newText: item.newText ?? "",
      };
    }
    if (item.type === "terminal") {
      return { type: "terminal", terminalId: item.terminalId ?? "" };
    }
    if (item.type === "content" && item.content?.type === "text") {
      return { type: "text", text: item.content.text ?? "" };
    }
    return item;
  });
}

/**
 * 创建延迟 Promise，用于跨异步边界唤醒等待方。
 */
function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * 将 sessionId 映射为磁盘安全的事件文件名。
 */
export function toSafeEventFileName(sessionId) {
  return `${String(sessionId || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_")}.json`;
}

// 侧边栏与后台监听器共享原子占位，不能由两个通知渠道分别委托同一请求。
export function claimDelegation(watchesDir, entry, now = Date.now()) {
  const { permissionId, bridgeInstanceId, sessionId, turnId, eventSeq } = entry;
  const marker = path.join(watchesDir, "delegated_" + toSafeEventFileName(permissionId));
  try {
    fs.writeFileSync(marker, JSON.stringify({
      permissionId, bridgeInstanceId, sessionId, turnId, eventSeq, delegatedAt: now,
    }), { flag: "wx" });
    return true;
  } catch (err) {
    if (err.code === "EEXIST") return false;
    throw err;
  }
}

/**
 * 从会话时间线的指定起始位置提取结构化回合交接摘要（输出文本、改动文件、执行命令与工具调用计数）。
 */
export function buildTurnSummary(session, turnStartIndex = 0, turnId = session?.activeTurn?.turnId) {
  // 时间线滚动裁剪后原起始下标可能失效，优先根据回合标识取数。
  const timeline = Array.isArray(session?.timeline) ? session.timeline : [];
  const items = turnId ? timeline.filter((i) => i.turnId === turnId) : timeline.slice(turnStartIndex);
  const assistantChunks = [];
  const modifiedFileSet = new Set();
  const commandsRun = [];
  const generatedImages = [];
  const seenImageKeys = new Set();
  const pushGeneratedImage = (img) => {
    if (!img || typeof img !== "object") return;
    const key = img.path || img.imageId || img.uri || img.name;
    if (!key || seenImageKeys.has(key)) return;
    seenImageKeys.add(key);
    generatedImages.push({
      ...(img.imageId ? { imageId: img.imageId } : {}),
      ...(img.path ? { path: img.path } : {}),
      ...(img.uri ? { uri: img.uri } : {}),
      name: img.name || (img.path ? path.basename(img.path) : "image.png"),
      mimeType: img.mimeType || "image/png",
      ...(img.revisedPrompt ? { revisedPrompt: img.revisedPrompt } : {}),
    });
  };
  let toolCallsCount = 0;

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (item.kind === "assistant") {
      if (item.text) assistantChunks.push(item.text);
      if (Array.isArray(item.images)) {
        for (const img of item.images) pushGeneratedImage(img);
      }
    } else if (item.kind === "tool_call") {
      toolCallsCount += 1;
      const includeGeneratedImg = item.status !== "failed" && !isReadOnlyViewImageTool(item);
      if (Array.isArray(item.content)) {
        for (const c of item.content) {
          if (c?.type === "diff" && c.path) {
            modifiedFileSet.add(String(c.path));
          } else if (includeGeneratedImg && c?.type === "image") {
            pushGeneratedImage(c);
          }
        }
      }
      if (item.toolKind === "edit" || item.toolKind === "delete" || item.toolKind === "move") {
        if (Array.isArray(item.locations)) {
          for (const loc of item.locations) {
            if (loc?.path) modifiedFileSet.add(String(loc.path));
          }
        }
      }
      if (item.toolKind === "execute" && item.title) {
        commandsRun.push(String(item.title));
      }
    }
  }

  return {
    assistantText: assistantChunks.join("\n\n"),
    modifiedFiles: Array.from(modifiedFileSet),
    commandsRun: commandsRun.slice(-10),
    generatedImages,
    toolCallsCount,
  };
}

export const DEFAULT_PLUGIN_SETTINGS = {
  defaultModeId: "agent",
  defaultModelId: "",
  defaultEffort: "",
  defaultFastMode: false,
  autoHandoffDefault: false,
  showQuota: true,
  permissionAutoDelegateSec: 10,
  codexBinaryOverride: "",
};

/**
 * 规范化插件独立设置，确保字段类型安全并补全默认值。
 */
export function normalizePluginSettings(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const mode =
    typeof src.defaultModeId === "string" && src.defaultModeId.trim()
      ? src.defaultModeId.trim()
      : DEFAULT_PLUGIN_SETTINGS.defaultModeId;
  const rawSec = Number(src.permissionAutoDelegateSec);
  const delegateSec = Number.isFinite(rawSec)
    ? Math.max(0, Math.min(300, Math.round(rawSec)))
    : DEFAULT_PLUGIN_SETTINGS.permissionAutoDelegateSec;
  return {
    defaultModeId: mode,
    defaultModelId: typeof src.defaultModelId === "string" ? src.defaultModelId.trim() : "",
    defaultEffort: typeof src.defaultEffort === "string" ? src.defaultEffort.trim() : "",
    defaultFastMode: src.defaultFastMode === true,
    autoHandoffDefault: src.autoHandoffDefault === true,
    showQuota: src.showQuota !== false,
    permissionAutoDelegateSec: delegateSec,
    codexBinaryOverride:
      typeof src.codexBinaryOverride === "string" ? src.codexBinaryOverride.trim() : "",
  };
}

export class CodexAcpBridge {
  /**
   * @param {object} options
   * @param {string} [options.dataDir] 持久化会话索引目录
   * @param {string} [options.defaultCwd] 默认工作目录
   * @param {() => { stream: import("@agentclientprotocol/sdk").Stream, dispose?: () => void }} [options.createStream] 测试注入自定义 ACP 流
   */
  constructor(options = {}) {
    this.dataDir = options.dataDir || null;
    this.defaultCwd = options.defaultCwd || process.cwd();
    this.createStream = options.createStream || null;

    this.connection = null;
    this.childProcess = null;
    this.connectPromise = null;
    this.agentInfo = null;
    this.agentCapabilities = null;

    /** @type {Map<string, any>} 按 sessionId 存储共享会话状态 */
    this.sessions = new Map();
    this.sessionServers = new Map();
    /** @type {Map<string, any>} 磁盘加载的历史会话元数据 */
    this.persistedIndex = new Map();
    /** @type {{ pinnedProjects: string[], hiddenProjects: string[], collapsedProjects: string[], projectDefaults: Record<string, any> }} */
    this.projectPrefs = {
      pinnedProjects: [],
      hiddenProjects: [],
      collapsedProjects: [],
      archivedSessions: [],
      projectDefaults: {},
    };
    this.pluginSettings = normalizePluginSettings(options.pluginSettings);
    /** @type {Map<string, { sessionId: string, resolve: Function, reject: Function }>} */
    this.permissionWaiters = new Map();
    this.restoringSessions = new Map();
    this.permissionPolicy = new PermissionPolicy(options.permissionPolicy ?? hostPolicy());
    /** @type {Map<string, Set<Function>>} 当权限入队或回合结束时通知正在等待的 prompt */
    this.sessionEventListeners = new Map();
    /** @type {string | null} 最近活跃的会话 ID */
    this.activeSessionId = null;

    // 进程重启后，即使恢复同一会话也不能复用旧审批身份。
    this.bridgeInstanceId = crypto.randomUUID();
    this.itemSeq = 0;
    this.imageSeq = 0;
    this.turnSeq = 0;
    this.eventWriteSeq = 0;
    this.generatedImageCache = new Map();
    this.loadedIndex = false;
    this.cachedConfigOptions = [];
    this.cachedModes = null;
    this.optionsRefreshedThisRun = false;
    this.codexHome = options.codexHome || null;
    this.readRateLimitsFn = options.readRateLimits || null;
    this.codexBinaryPath = null;
    this.codexBinaryVersion = null;
    this.authStatus = null;
    this.lastAuthFingerprint = null;
    this.connectedAuthFingerprint = null;
    this.authStale = false;
    this.rateLimits = null;
    this.rateLimitsFetchedAt = 0;
    this.rateLimitsPromise = null;
    this.rateLimitsLoading = false;
    this.rateLimitsTtlMs = options.rateLimitsTtlMs ?? 45_000;
    this.reconnectPromise = null;
    this._eventWriteTails = new Map();
    this.isPoolWorker = Boolean(options.isPoolWorker);
    this.poolAccountId = options.poolAccountId || null;
    this.coordinatorNotifier =
      options.hostCoordinatorNotifier ||
      options.coordinatorNotifier ||
      new CoordinatorNotifier({ dataDir: this.dataDir });
    this.workerPool = this.isPoolWorker
      ? null
      : new WorkerAccountPool({
          hostBridge: this,
          createSubBridge:
            options.createSubBridge ||
            ((subOpts) =>
              new CodexAcpBridge({
                isPoolWorker: true,
                poolAccountId: subOpts.accountId,
                codexHome: subOpts.codexHome,
                dataDir: subOpts.dataDir,
                defaultCwd: subOpts.defaultCwd,
                pluginSettings: subOpts.pluginSettings,
                hostSwarmManager: subOpts.hostSwarmManager,
                hostBoardMcpServer: subOpts.hostBoardMcpServer,
                hostCoordinatorNotifier: subOpts.hostCoordinatorNotifier,
                createStream: options.createSubStream ? () => options.createSubStream(subOpts) : undefined,
              })),
        });
    this.swarmManager =
      options.hostSwarmManager ||
      new SwarmManager({
        dataDir: this.dataDir,
        onWakeWorker: (s, w, text, meta) => this._wakeWorker(s, w, text, meta),
        onSteerWorker: (_, w, prompt, expectedTurnId) =>
          this.steerSession({
            sessionId: w.sessionId,
            prompt,
            expectedTurnId,
            strictIdle: true,
            author: "model",
          }),
        onStopWorker: (_, w) => this.cancelTurn(w.sessionId),
        onReleaseWorker: async (_, w) => {
          const ownerBridge = this.workerPool?.getBridgeForSession(w.sessionId) || this;
          const live = ownerBridge.sessions.get(w.sessionId);
          if (live?.activeTurn) {
            await ownerBridge.cancelTurn(w.sessionId).catch(() => {});
          }
          if (w.accountId && this.workerPool) {
            this.workerPool.releaseLease(w.accountId);
          }
        },
        onPickFailoverAccount: async ({ worker, failedAccountId }) => {
          if (!this.workerPool) return null;
          if (failedAccountId) this.workerPool.markCooldown(failedAccountId);
          const nextId = await this.workerPool.selectAccount({
            strategy: "auto_balance",
            excludeAccountIds: [failedAccountId, worker?.accountId].filter(Boolean),
          });
          if (!nextId || nextId === failedAccountId) return null;
          return { accountId: nextId };
        },
        onCoordinatorNotify: (s, actionable) => this._notifySwarmActionable(s, actionable),
      });
    this.boardMcpServer = options.hostBoardMcpServer || new SwarmBoardMcpServer(this.swarmManager);
    this._rolloutMetaCache = null;
    this._rolloutMetaScannedAt = 0;
    this._rolloutMetaMissingIds = new Set();
    this.accountManager = new AccountManager({
      dataDir: this.dataDir,
      getCodexHome: () => this.codexHome || (this.createStream ? null : resolveCodexHomeDir()),
      getCodexBinaryPath: () =>
        this.codexBinaryPath || resolveCodexBinaryPath(this.pluginSettings?.codexBinaryOverride),
      ccSwitchDir:
        options.ccSwitchDir !== undefined
          ? options.ccSwitchDir
          : (this.createStream ? path.join(os.tmpdir(), "__nonexistent_cc_switch__") : null),
    });
  }

  /**
   * 仅在高优 Swarm 协作事件到达时，通过 CoordinatorNotifier 主动唤醒主 Antigravity 对话。
   */
  async _notifySwarmActionable(s, actionable = []) {
    if (!this.coordinatorNotifier || !actionable?.length) return;
    const targetConv = s.notifyConversationId || null;
    const lines = actionable.slice(0, 6).map((m) => {
      const replyHint = m.messageId && (m.type === "question" || m.type === "escalation") ? ` [replyTo=${m.messageId}]` : "";
      const text = String(m.body || "").replace(/\s+/g, " ").slice(0, 180);
      return `- #${m.seq} ${m.type} @${m.from}${replyHint}: ${text}`;
    });
    const lastSeq = actionable.at(-1).seq;
    const hasUrgent = actionable.some((m) =>
      ["escalation", "decision_gate", "question"].includes(m.type),
    );
    await this.coordinatorNotifier.notify({
      conversationId: targetConv,
      dedupeKey: `swarm:${s.swarmId}:seq:${lastSeq}`,
      title: `Swarm [${s.title || s.swarmId}] ${actionable.length} 条协作事件`,
      body: [
        `Swarm: ${s.swarmId} | coordinatorSeq=${s.coordinatorSeq}`,
        ...lines,
        `请按需调用 codex_swarm_snapshot({ swarmId: "${s.swarmId}", actionableOnly: true }) 处理。`,
      ].join("\n"),
      urgent: hasUrgent,
    });
  }

  /**
   * 获取指定会话的所属 Bridge（用于透明路由跨账号并发池中的 Worker 会话）。
   */
  _resolveBridgeForSession(sessionId) {
    if (!this.workerPool || !sessionId) return this;
    return this.workerPool.getBridgeForSession(sessionId) || this;
  }

  /**
   * 按 permissionId 查找其所在的 Bridge（主 Bridge 或池内某个子账号 Bridge）。
   */
  _resolveBridgeForPermission(permissionId) {
    if (this.permissionWaiters.has(permissionId)) return this;
    if (this.workerPool) {
      for (const entry of this.workerPool.entries.values()) {
        if (entry.bridge?.permissionWaiters?.has(permissionId)) {
          return entry.bridge;
        }
      }
    }
    return this;
  }

  async _wakeWorker(s, w, text, meta = {}) {
    if (this.closing) throw Error("服务正在关闭");
    const modeId = w.workspaceMode === "inherit" ? "read-only" : "workspace-write";
    // 为 Worker 选择目标账号（支持显式 accountId 或 auto_balance 均衡调度）。
    let targetAccountId = w.accountId || w.preferredAccountId || null;
    if (!targetAccountId && this.workerPool && (s.accountStrategy === "auto_balance")) {
      targetAccountId = await this.workerPool.selectAccount({ strategy: "auto_balance" });
    }
    let targetBridge = this;
    let resolvedAccountId = targetAccountId;
    if (this.workerPool && targetAccountId) {
      const picked = await this.workerPool.getOrCreateBridge(targetAccountId);
      targetBridge = picked.bridge;
      resolvedAccountId = picked.accountId;
    }

    if (!w.sessionId) {
      if (w.workspaceMode === "branch" && !w.worktree) {
        if (!this.dataDir) throw Error("缺少工作树存储目录");
        w.worktree = await createIsolatedWorktree({
          repoDir: s.cwd,
          dataDir: this.dataDir,
          title: w.name,
          setupCommand: w.setupCommand || s.setupCommand || undefined,
        });
      }
      if (this.closing) throw Error("服务正在关闭");
      const options = {
        cwd: w.worktree?.worktreePath || s.cwd,
        title: s.title + " @" + w.name,
        worktree: w.worktree,
        mcpServers: [await this.boardMcpServer.issue(s.swarmId, w.name)],
      };
      if (w.forkFromSessionId && targetBridge === this) {
        const fork = await targetBridge.forkSession({ ...options, sessionId: w.forkFromSessionId });
        await targetBridge.setConfig({ sessionId: fork.sessionId, modeId });
        if (w.modelId) await targetBridge.setConfig({ sessionId: fork.sessionId, configId: "model", value: w.modelId });
        if (w.effort) await targetBridge.setConfig({ sessionId: fork.sessionId, configId: "reasoning_effort", value: w.effort });
        w.sessionId = fork.sessionId;
      } else {
        const session = await targetBridge.startSession({
          ...options,
          modeId,
          modelId: w.modelId,
          effort: w.effort,
          createdBy: "model",
        });
        w.sessionId = session.sessionId;
      }
      if (this.workerPool) {
        this.workerPool.bindSession(w.sessionId, resolvedAccountId, targetBridge);
        this.workerPool.acquireLease(resolvedAccountId);
      }
    } else if (this.workerPool) {
      targetBridge = this.workerPool.getBridgeForSession(w.sessionId) || targetBridge;
    }
    const live = await targetBridge.ensureLiveSession(w.sessionId);
    if (live.activeTurn || live.modes?.currentModeId !== modeId) throw Error("会话忙或权限模式不符");
    w.modelId ??= live.models?.currentModelId ?? null;
    const task = meta.task || s.tasks.find((t) => t.owner === w.name && t.taskId === w.currentTaskId) || s.tasks.find((t) => t.owner === w.name);
    const dispatch = meta.dispatch || null;
    const downstream = s.tasks
      .filter((t) => Array.isArray(t.dependsOn) && task && t.dependsOn.includes(task.taskId))
      .map((t) => "@" + t.owner);
    const roster = s.workers.map((worker) => "@" + worker.name + (worker.role && worker.role !== worker.name ? `(${worker.role})` : "")).join("、");
    const canSpawnHelper = (w.depth || 0) < (s.maxWorkerDepth ?? 2);
    const setupNote = w.worktree?.setupResult
      ? ` | 初始化脚本：${w.worktree.setupResult.ok ? "成功" : `失败(code=${w.worktree.setupResult.exitCode})`}`
      : "";
    const dispatchNote = task
      ? ` | taskId=${task.taskId}${dispatch?.dispatchId ? ` dispatchId=${dispatch.dispatchId}` : ""}`
      : "";
    const prompt = [
      "目标：" + s.goal,
      "你的身份：@" + w.name + "（" + w.role + "），工作区：" + modeId + (w.worktree?.branch ? "，分支：" + w.worktree.branch : "") + setupNote + dispatchNote,
      "成员：" + roster + (task?.dependsOn?.length ? " | 上游依赖：" + task.dependsOn.join("、") : "") + (downstream.length ? " | 下游等待：" + downstream.join("、") : ""),
      "协作协议：用 board_read 查收消息，有决策歧义用 board_post(to:\"coordinator\", type:\"question\")，遇阻塞/越权用 type:\"escalation\"。" + (canSpawnHelper ? " 如需子任务并行协助，可调用 worker_spawn_helper（受嵌套深度上限保护）。" : ""),
      "交付协议：完成后务必调用 task_report(status:\"done\", outcome:\"succeeded\"|\"failed\", summary, evidence, filesModified" + (dispatch?.dispatchId ? `, dispatchId:"${dispatch.dispatchId}"` : "") + ") 交卷并自动唤醒下游；等待答复或上游时调用 worker_wait 后结束本回合，不要轮询。",
      text,
    ].join("\n");
    const sent = await targetBridge.sendPrompt({ sessionId: w.sessionId, prompt, wait: false, author: "model" });
    return { ...sent, accountId: resolvedAccountId ?? null };
  }

  /**
   * 获取指定会话的异步回合事件文件完整路径。
   */
  getTurnEventFilePath(sessionId) {
    if (!this.dataDir || !sessionId) return null;
    return path.join(this.dataDir, "events", toSafeEventFileName(sessionId));
  }

  /**
   * 扫描 watches 目录中仍在存活的 wait-turn 监听进程，返回正在被主对话联动的会话集合。
   */
  async getActiveWatchedSessionIds() {
    const watched = new Set();
    if (!this.dataDir) return watched;
    const watchDir = path.join(this.dataDir, "watches");
    let entries = [];
    try {
      entries = await fsp.readdir(watchDir, { withFileTypes: true });
    } catch {
      return watched;
    }
    for (const ent of entries) {
      // 委托标记没有进程号，不能按失效的监听进程锁清理。
      if (!ent.isFile() || ent.name.startsWith("delegated_") || !ent.name.endsWith(".json")) continue;
      const fullPath = path.join(watchDir, ent.name);
      try {
        const raw = await fsp.readFile(fullPath, "utf-8");
        const info = JSON.parse(raw);
        const pid = Number(info?.pid);
        if (!Number.isInteger(pid) || pid <= 0) {
          await fsp.unlink(fullPath).catch(() => {});
          continue;
        }
        let alive = false;
        try {
          process.kill(pid, 0);
          alive = true;
        } catch (err) {
          alive = err?.code === "EPERM";
        }
        if (!alive) {
          await fsp.unlink(fullPath).catch(() => {});
          continue;
        }
        for (const sid of info?.sessions || []) {
          if (typeof sid === "string" && sid) watched.add(sid);
        }
      } catch {
        // 忽略瞬时写入半截的锁文件
      }
    }
    return watched;
  }

  /**
   * 将会话最新状态与结构化摘要原子写入事件文件，供外部零 Token 监听进程唤醒主 Agent。
   */
  async _writeTurnEvent(session, status, extra = {}) {
    if (!session?.sessionId) return;
    // 内存模式也分配事件序号，审批创建序号保持不变，后续快照只推进会话游标。
    session.eventSeq = (session.eventSeq || 0) + 1;
    const managed = this.sessionServers.has(session.sessionId);
    // 派发本身也在调度队列内，回合通知只入队，避免循环等待。
    if (managed && !this.closing) {
      const turnId = extra.turnId ?? session.activeTurn?.turnId ?? session.lastTurnId;
      void this.swarmManager.turn(session.sessionId, turnId, status, extra)
        .catch(() => console.error("协作状态同步失败", session.sessionId));
    }
    // 普通单会话绑定了 notifyConversationId 时，在完成/异常/待审批状态直接尝试主动唤醒主对话。
    if (!managed && !this.closing && this.coordinatorNotifier && session.notifyConversationId) {
      const turnId = extra.turnId ?? session.activeTurn?.turnId ?? session.lastTurnId ?? "";
      if (status === "completed" || status === "error" || status === "disconnected") {
        const summaryText = extra.summary?.assistantText ? String(extra.summary.assistantText).slice(0, 260) : "";
        const errText = extra.error ?? session.lastError ?? "";
        void this.coordinatorNotifier.notify({
          conversationId: session.notifyConversationId,
          dedupeKey: `turn:${session.sessionId}:${turnId}:${status}`,
          title: status === "completed"
            ? `Codex 完成：${session.title || session.sessionId}`
            : `Codex 异常：${session.title || session.sessionId}`,
          body: [
            `会话: ${session.sessionId} | 回合: ${turnId} | 状态: ${status}`,
            errText ? `错误: ${errText}` : summaryText ? `摘要: ${summaryText}` : "",
            `可用 codex_get_session({ sessionId: "${session.sessionId}" }) 读取交接卡。`,
          ].filter(Boolean).join("\n"),
          urgent: status !== "completed",
        });
      } else if (status === "waiting_permission" && session.pendingPermissions?.length) {
        const p = session.pendingPermissions.at(-1);
        const opTitle = p.toolCall?.title || p.toolCall?.name || p.toolCall?.kind || "操作";
        void this.coordinatorNotifier.notify({
          conversationId: session.notifyConversationId,
          dedupeKey: `perm:${p.permissionId}`,
          title: `Codex 待审批：${session.title || session.sessionId}`,
          body: `会话 ${session.sessionId} 请求权限（${opTitle}），permissionId=${p.permissionId}。请用 codex_get_session({ sessionId: "${session.sessionId}", view: "permissions" }) 核对处理。`,
          urgent: true,
        });
      }
    }
    if (!this.dataDir) return;
    const eventsDir = path.join(this.dataDir, "events");
    const targetPath = path.join(eventsDir, toSafeEventFileName(session.sessionId));
    const isTerminal = status === "completed" || status === "error" || status === "disconnected";
    const payload = {
      sessionId: session.sessionId,
      turnId: extra.turnId ?? session.activeTurn?.turnId ?? session.lastTurnId ?? null,
      eventSeq: session.eventSeq,
      bridgeInstanceId: this.bridgeInstanceId,
      title: session.title,
      cwd: session.cwd,
      worktree: session.worktree ? structuredClone(session.worktree) : null,
      status,
      stopReason: extra.stopReason ?? session.lastStopReason ?? null,
      error: extra.error ?? session.lastError ?? null,
      startedAt: session.activeTurn?.startedAt ?? extra.startedAt ?? null,
      finishedAt: isTerminal ? Date.now() : null,
      updatedAt: Date.now(),
      pendingPermissions: structuredClone(session.pendingPermissions || []),
      summary: extra.summary !== undefined ? extra.summary : session.lastTurnSummary ?? null,
    };

    const runWrite = async () => {
      try {
        await fsp.mkdir(eventsDir, { recursive: true });
        const tmpPath = `${targetPath}.${process.pid}.${++this.eventWriteSeq}.tmp`;
        const serialized = JSON.stringify(payload, null, 2);
        // 新回合可能立即覆盖会话快照，保留精确等待所需的终态。
        if (managed && isTerminal) {
          const archive = toSafeEventFileName(session.sessionId + "@" + payload.turnId);
          await fsp.writeFile(path.join(eventsDir, archive), serialized);
        }
        await fsp.writeFile(tmpPath, serialized, "utf-8");
        try {
          await fsp.rename(tmpPath, targetPath);
        } catch {
          // Windows 下如遇目标文件正被读取导致 rename 冲突，回退直接覆盖写入并清理临时文件
          await fsp.writeFile(targetPath, serialized, "utf-8");
          await fsp.unlink(tmpPath).catch(() => {});
        }
      } catch {
        // 事件文件写入失败不阻塞主会话执行
      }
    };

    const prev = this._eventWriteTails.get(session.sessionId) || Promise.resolve();
    const next = prev.then(runWrite, runWrite);
    this._eventWriteTails.set(session.sessionId, next);
    await next;
  }

  /**
   * 惰性加载磁盘会话索引。
   */
  async loadPersistedIndex() {
    if (this.loadedIndex || !this.dataDir) {
      this.loadedIndex = true;
      return;
    }
    this.loadedIndex = true;
    const indexPath = path.join(this.dataDir, "sessions.json");
    try {
      const raw = await fsp.readFile(indexPath, "utf-8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.sessions)) {
        for (const item of parsed.sessions) {
          if (item?.sessionId) {
            this.persistedIndex.set(item.sessionId, item);
          }
        }
      }
      if (typeof parsed.activeSessionId === "string") {
        this.activeSessionId = parsed.activeSessionId;
      }
    } catch {
      // 首次启动或索引损坏时从空索引开始
    }

    const projectsPath = path.join(this.dataDir, "projects.json");
    try {
      const rawProj = await fsp.readFile(projectsPath, "utf-8");
      const parsedProj = JSON.parse(rawProj);
      this.projectPrefs = {
        pinnedProjects: Array.isArray(parsedProj.pinnedProjects) ? parsedProj.pinnedProjects : [],
        hiddenProjects: Array.isArray(parsedProj.hiddenProjects) ? parsedProj.hiddenProjects : [],
        collapsedProjects: Array.isArray(parsedProj.collapsedProjects) ? parsedProj.collapsedProjects : [],
        archivedSessions: Array.isArray(parsedProj.archivedSessions) ? parsedProj.archivedSessions : [],
        projectDefaults:
          parsedProj.projectDefaults && typeof parsedProj.projectDefaults === "object"
            ? parsedProj.projectDefaults
            : {},
      };
    } catch {
      // 无项目偏好文件时保持默认值
    }

    const optionsCachePath = path.join(this.dataDir, "options-cache.json");
    try {
      const rawOpts = await fsp.readFile(optionsCachePath, "utf-8");
      const parsedOpts = JSON.parse(rawOpts);
      if (Array.isArray(parsedOpts.configOptions)) {
        this.cachedConfigOptions = parsedOpts.configOptions;
      }
      if (parsedOpts.modes) {
        this.cachedModes = parsedOpts.modes;
      }
    } catch {
      // 尚无选项缓存时由 session/options 实时拉取
    }

    const settingsPath = path.join(this.dataDir, "settings.json");
    try {
      const rawSettings = await fsp.readFile(settingsPath, "utf-8");
      const parsedSettings = JSON.parse(rawSettings);
      this.pluginSettings = normalizePluginSettings(parsedSettings);
    } catch {
      // 尚无独立设置文件时沿用默认配置
    }
  }

  /**
   * 获取当前插件独立持久化设置的副本。
   */
  getPluginSettings() {
    return { ...this.pluginSettings };
  }

  /**
   * 持久化插件独立配置到 settings.json（不触碰 ~/.codex/config.toml）。
   */
  async savePluginSettings() {
    if (!this.dataDir) return;
    try {
      await fsp.mkdir(this.dataDir, { recursive: true });
      await fsp.writeFile(
        path.join(this.dataDir, "settings.json"),
        JSON.stringify(this.pluginSettings, null, 2),
        "utf-8",
      );
    } catch {
      // 忽略写入失败
    }
  }

  /**
   * 更新或重置插件独立配置，并在指定自定义内核路径时校验文件是否存在。
   */
  async updatePluginSettings(patch = {}, { reset = false } = {}) {
    await this.loadPersistedIndex();
    const prev = this.getPluginSettings();
    const next = reset
      ? normalizePluginSettings({})
      : normalizePluginSettings({ ...prev, ...(patch && typeof patch === "object" ? patch : {}) });

    if (next.codexBinaryOverride) {
      const resolved = path.resolve(next.codexBinaryOverride);
      if (!fs.existsSync(resolved)) {
        throw new Error(`指定的 Codex 内核路径不存在：${resolved}`);
      }
      next.codexBinaryOverride = resolved;
    }

    this.pluginSettings = next;
    await this.savePluginSettings();
    return {
      pluginSettings: this.getPluginSettings(),
      needsReconnect: prev.codexBinaryOverride !== next.codexBinaryOverride,
    };
  }

  /**
   * 持久化模型与推理强度选项缓存，加快冷启动首屏渲染。
   */
  async saveOptionsCache() {
    if (!this.dataDir || this.cachedConfigOptions.length === 0) return;
    try {
      await fsp.mkdir(this.dataDir, { recursive: true });
      await fsp.writeFile(
        path.join(this.dataDir, "options-cache.json"),
        JSON.stringify(
          {
            configOptions: this.cachedConfigOptions,
            modes: this.cachedModes,
            updatedAt: Date.now(),
          },
          null,
          2,
        ),
        "utf-8",
      );
    } catch {
      // 忽略缓存写入失败
    }
  }

  /**
   * 持久化项目分组与偏好设置。
   */
  async saveProjectPrefs() {
    if (!this.dataDir) return;
    try {
      await fsp.mkdir(this.dataDir, { recursive: true });
      await fsp.writeFile(
        path.join(this.dataDir, "projects.json"),
        JSON.stringify(this.projectPrefs, null, 2),
        "utf-8",
      );
    } catch {
      // 忽略写入失败
    }
  }

  /**
   * 持久化轻量会话索引（仅保存元数据，避免阻塞或膨胀）。
   */
  async savePersistedIndex() {
    if (!this.dataDir) return;
    try {
      await fsp.mkdir(this.dataDir, { recursive: true });
      const merged = new Map(this.persistedIndex);
      for (const [id, session] of this.sessions.entries()) {
        merged.set(id, {
          sessionId: id,
          title: session.title,
          cwd: session.cwd,
          createdBy: session.createdBy,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          accountId: session.accountId ?? null,
          accountEmail: session.accountEmail ?? null,
          rolloutPath: session.rolloutPath ?? null,
          currentModeId: session.modes?.currentModeId ?? null,
          requestedMode: session.requestedMode ?? null,
          eventSeq: session.eventSeq,
          currentModelId: session.models?.currentModelId ?? null,
          lastPromptPreview: session.lastPromptPreview ?? "",
          worktree: session.worktree ? structuredClone(session.worktree) : null,
          lastTurnId: session.lastTurnId ?? null,
          lastTurnSummary: session.lastTurnSummary ? structuredClone(session.lastTurnSummary) : null,
        });
      }
      const payload = {
        activeSessionId: this.activeSessionId,
        sessions: Array.from(merged.values())
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
          .slice(0, 50),
      };
      await fsp.writeFile(
        path.join(this.dataDir, "sessions.json"),
        JSON.stringify(payload, null, 2),
        "utf-8",
      );
    } catch {
      // 持久化失败不影响内存会话运行
    }
  }

  /**
   * 检查当前是否存在正在运行或等待审批的会话，避免自动重连打断进行中的回合。
   */
  hasRunningTurn() {
    for (const session of this.sessions.values()) {
      if (session.status === "running" || session.status === "waiting_permission") {
        return true;
      }
    }
    return false;
  }

  _readCurrentDiskAuthState() {
    if (this.createStream && !this.codexHome) return null;
    return readDiskAuthFingerprint(this.codexHome || resolveCodexHomeDir());
  }

  _hasDiskAuthChanged() {
    if (!this.connectedAuthFingerprint) return false;
    const disk = this._readCurrentDiskAuthState();
    return Boolean(disk?.fingerprint && disk.fingerprint !== this.connectedAuthFingerprint);
  }

  _invalidateOptionsCache() {
    this.optionsRefreshedThisRun = false;
    this.cachedConfigOptions = [];
    this.cachedModes = null;
  }

  _invalidateRateLimitsCache() {
    this.rateLimits = null;
    this.rateLimitsFetchedAt = 0;
  }

  _applyAuthStatus(rawStatus) {
    const normalized = normalizeAuthStatus(rawStatus);
    if (!normalized) return null;
    const disk = this._readCurrentDiskAuthState();
    if (disk?.accountId) {
      normalized.accountId = disk.accountId;
    } else if (normalized.type !== "unauthenticated") {
      normalized.accountId = normalized.fingerprint;
    } else {
      normalized.accountId = null;
    }
    if (this.lastAuthFingerprint !== null && normalized.fingerprint !== this.lastAuthFingerprint) {
      this._invalidateOptionsCache();
      this._invalidateRateLimitsCache();
    }
    this.lastAuthFingerprint = normalized.fingerprint;
    this.authStatus = normalized;
    return normalized;
  }

  /**
   * 获取当前激活 Codex 账号的稳定标识（优先使用 auth.json 的 account_id，测试或 API Key 场景回退认证指纹）。
   */
  getCurrentAccountId() {
    const disk = this._readCurrentDiskAuthState();
    if (disk?.accountId) return disk.accountId;
    if (this.authStatus?.accountId) return this.authStatus.accountId;
    if (this.authStatus?.fingerprint && this.authStatus.type !== "unauthenticated") {
      return this.authStatus.fingerprint;
    }
    return null;
  }

  /**
   * 判断指定会话是否属于与当前激活账号不同的其他账号。
   */
  _isSessionOtherAccount(sessionOrMeta, currentAccountId = this.getCurrentAccountId()) {
    const sidAccount = sessionOrMeta?.accountId || null;
    return Boolean(currentAccountId && sidAccount && sidAccount !== currentAccountId);
  }

  /**
   * 查询指定 sessionId 对应的本地 Codex rollout 元数据（带短时缓存）。
   */
  _getRolloutMeta(sessionId, { forceScan = false } = {}) {
    if (!sessionId) return null;
    if (this.createStream && !this.codexHome) return null;
    const now = Date.now();
    if (!forceScan && this._rolloutMetaMissingIds.has(sessionId) && now - this._rolloutMetaScannedAt <= 60_000) {
      return null;
    }
    if (
      forceScan ||
      !this._rolloutMetaCache ||
      now - this._rolloutMetaScannedAt > 60_000 ||
      (!this._rolloutMetaCache.has(sessionId) && !this._rolloutMetaMissingIds.has(sessionId))
    ) {
      this._rolloutMetaCache = scanCodexRolloutMetaMap(this.codexHome || resolveCodexHomeDir());
      this._rolloutMetaScannedAt = now;
      this._rolloutMetaMissingIds.clear();
    }
    const found = this._rolloutMetaCache.get(sessionId) || null;
    if (!found) this._rolloutMetaMissingIds.add(sessionId);
    return found;
  }

  /**
   * 切号后若当前激活会话属于旧账号，自动切换至新账号最近会话或置空以便进入新账号草稿。
   */
  _reconcileActiveSessionForCurrentAccount() {
    const currentAccountId = this.getCurrentAccountId();
    if (!currentAccountId) return;
    const currentActive = this.activeSessionId
      ? this.sessions.get(this.activeSessionId) || this.persistedIndex.get(this.activeSessionId)
      : null;
    if (currentActive && !this._isSessionOtherAccount(currentActive, currentAccountId)) {
      return;
    }

    const candidates = [];
    for (const [id, item] of this.persistedIndex.entries()) {
      if (!this._isSessionOtherAccount(item, currentAccountId)) {
        candidates.push({ sessionId: id, updatedAt: item.updatedAt || 0 });
      }
    }
    for (const [id, s] of this.sessions.entries()) {
      if (!this._isSessionOtherAccount(s, currentAccountId)) {
        candidates.push({ sessionId: id, updatedAt: s.updatedAt || 0 });
      }
    }
    candidates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    this.activeSessionId = candidates[0]?.sessionId || null;
  }

  /**
   * 获取当前 Codex 运行时元信息（账号、切号滞后标记、codex 二进制版本、额度摘要）。
   */
  getRuntimeMeta() {
    this.authStale = this._hasDiskAuthChanged();
    return {
      authStatus: this.authStatus ? structuredClone(this.authStatus) : null,
      currentAccountId: this.getCurrentAccountId(),
      authStale: this.authStale,
      codexBinaryVersion: this.codexBinaryVersion,
      codexBinaryPath: this.codexBinaryPath,
      dataDir: this.dataDir || null,
      pluginSettings: this.getPluginSettings(),
      rateLimits: this.rateLimits ? structuredClone(this.rateLimits) : null,
      rateLimitsLoading: Boolean(this.rateLimitsLoading),
    };
  }

  /**
   * 查询并缓存当前账号额度信息（支持并发去重与 TTL 缓存，异常时静默降级）。
   */
  async getRateLimits({ forceRefresh = false } = {}) {
    const age = Date.now() - this.rateLimitsFetchedAt;
    if (!forceRefresh && this.rateLimits && age < this.rateLimitsTtlMs) {
      return structuredClone(this.rateLimits);
    }
    if (this.rateLimitsPromise) {
      return this.rateLimitsPromise;
    }

    this.rateLimitsLoading = true;
    this.rateLimitsPromise = (async () => {
      let raw = null;
      try {
        if (this.readRateLimitsFn) {
          raw = await this.readRateLimitsFn({
            codexHome: this.codexHome,
            isActive: true,
            accountId: this.authStatus?.accountId || null,
          });
        } else if (this.createStream) {
          const conn = await this.ensureConnected();
          raw = await conn.agent.request("account/rateLimits/read", {}).catch(() => null);
        } else {
          const exePath =
            this.codexBinaryPath || resolveCodexBinaryPath(this.pluginSettings?.codexBinaryOverride);
          if (exePath) {
            this.codexBinaryPath = exePath;
          }
          raw = await readCodexRateLimitsViaBinary(exePath, 4500, this.codexHome);
        }
      } catch {
        raw = null;
      }

      const normalized = normalizeRateLimits(raw);
      if (normalized) {
        this.rateLimits = normalized;
        this.rateLimitsFetchedAt = Date.now();
        try {
          await this.accountManager.syncCurrent({
            authStatus: this.authStatus,
            rateLimits: this.rateLimits,
          });
        } catch {
          // 忽略持久化错误，不影响返回值
        }
      }
      return this.rateLimits ? structuredClone(this.rateLimits) : null;
    })().finally(() => {
      this.rateLimitsLoading = false;
      this.rateLimitsPromise = null;
    });

    return this.rateLimitsPromise;
  }

  /**
   * 在后台非阻塞预热或刷新额度缓存（不阻塞面板首屏与高频轮询）。
   */
  refreshRateLimitsInBackground({ forceRefresh = false } = {}) {
    const expired = !this.rateLimits || Date.now() - this.rateLimitsFetchedAt >= this.rateLimitsTtlMs;
    if (!forceRefresh && !expired) return;
    if (this.rateLimitsPromise) return;
    void this.getRateLimits({ forceRefresh }).catch(() => {});
  }

  /**
   * 查询当前连接中的 Codex 登录账号状态；若发现账号切换会自动失效模型缓存。
   */
  async getAuthStatus({ refresh = false } = {}) {
    if (!refresh && this.authStatus && !this._hasDiskAuthChanged()) {
      return structuredClone(this.authStatus);
    }
    try {
      const conn = await this.ensureConnected();
      const raw = await conn.agent.request("authentication/status", {});
      const normalized = this._applyAuthStatus(raw);
      if (normalized) {
        void this.accountManager.syncCurrent({ authStatus: normalized }).catch(() => {});
      }
      return normalized ? structuredClone(normalized) : null;
    } catch {
      return this.authStatus ? structuredClone(this.authStatus) : null;
    }
  }

  /**
   * 当检测到外部（如 Codex Desktop / CLI）切换了账号且无运行中回合时，自动平滑重启连接以加载新凭据与模型列表。
   */
  async _ensureFreshConnectionForAuthChange() {
    if (this.createStream) return false;
    if (!this.connection || this.connection.signal.aborted) return false;
    if (!this._hasDiskAuthChanged()) {
      this.authStale = false;
      return false;
    }
    if (this.hasRunningTurn()) {
      this.authStale = true;
      return false;
    }
    await this.reconnect({ refreshOptions: false });
    return true;
  }

  /**
   * 主动重启 codex-acp 子进程并刷新账号状态与可用模型选项。
   */
  async reconnect({ cwd, refreshOptions = true } = {}) {
    if (this.reconnectPromise) {
      return this.reconnectPromise;
    }
    this.reconnectPromise = (async () => {
      // 刷新适配器不应销毁看板，也不能打断仍占用调度槽的成员。
      if ([...this.sessionServers.keys()].some(id => this.sessions.get(id)?.activeTurn))
        throw Error("请等待协作成员回合退出后重连");
      await this._closeAcp();
      this._invalidateOptionsCache();
      this._invalidateRateLimitsCache();
      this.authStatus = null;
      this.authStale = false;
      await this.ensureConnected();
      await this.getAuthStatus({ refresh: true });
      if (refreshOptions) {
        await Promise.all([
          this.getSessionOptions({
            cwd: cwd || this.defaultCwd,
            forceRefresh: true,
          }),
          this.getRateLimits({ forceRefresh: true }),
        ]);
      }
      this._reconcileActiveSessionForCurrentAccount();
      await this.accountManager
        .syncCurrent({ authStatus: this.authStatus, rateLimits: this.rateLimits })
        .catch(() => {});
      return {
        connected: Boolean(this.connection && !this.connection.signal.aborted),
        ...this.getRuntimeMeta(),
        configOptions: structuredClone(this.cachedConfigOptions),
      };
    })().finally(() => {
      this.reconnectPromise = null;
    });
    return this.reconnectPromise;
  }

  /**
   * 确保与 codex-acp 的连接已完成初始化。
   */
  async ensureConnected() {
    if (this.closing) throw Error("连接已关闭");
    await this.loadPersistedIndex();
    if (this.connection && !this.connection.signal.aborted) {
      return this.connection;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = this._connectInternal().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  async _connectInternal() {
    let stream;
    let cleanup = null;

    if (this.createStream) {
      const created = this.createStream();
      stream = created.stream;
      cleanup = created.dispose || null;
    } else {
      const launch = resolveCodexAcpLaunch();
      const codexPath = resolveCodexBinaryPath(this.pluginSettings?.codexBinaryOverride);
      this.codexBinaryPath = codexPath || null;
      this.codexBinaryVersion = codexPath ? formatCodexVersion(readCodexBinaryVersion(codexPath)) : null;
      this.connectedAuthFingerprint = this._readCurrentDiskAuthState()?.fingerprint ?? null;
      this.authStale = false;
      const child = spawn(launch.command, launch.args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          ...(this.codexHome ? { CODEX_HOME: this.codexHome } : {}),
          ...(codexPath ? { CODEX_PATH: codexPath } : {}),
          // 优先使用外部环境变量，其次读取插件全局设置中的默认模式（默认 agent）
          INITIAL_AGENT_MODE:
            process.env.INITIAL_AGENT_MODE || this.pluginSettings?.defaultModeId || "agent",
        },
        windowsHide: true,
      });
      this.childProcess = child;

      // 将 stderr 记录到内存尾部用于报错诊断，不向 MCP stdout 输出杂质
      const stderrChunks = [];
      child.stderr.on("data", (buf) => {
        stderrChunks.push(buf.toString("utf-8"));
        if (stderrChunks.length > 30) stderrChunks.shift();
      });
      child.on("exit", (code, signal) => {
        if (this.childProcess !== child) return;
        this._handleDisconnect(`codex-acp exited (code=${code}, signal=${signal}): ${stderrChunks.join("").slice(-400)}`);
      });
      child.on("error", (err) => {
        if (this.childProcess !== child) return;
        this._handleDisconnect(`codex-acp spawn error: ${err.message}`);
      });

      stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
      cleanup = () => {
        if (!child.killed) {
          try {
            child.kill();
          } catch {
            // 忽略进程已退出
          }
        }
      };
    }

    const app = createAcpClient({ name: "codex-bridge" });

    // 处理 Codex 发来的实时会话更新
    app.onNotification(CLIENT_METHODS.session_update, (ctx) => {
      this._handleSessionUpdate(ctx.params);
    });

    // 监听 codex-acp 推送的账号状态变化（如外部登录/登出/切换账号）
    try {
      app.onNotification("_auth/status_update", undefined, (ctx) => {
        this._applyAuthStatus(ctx.params?.authStatus ?? null);
      });
    } catch {
      // 兼容不支持扩展通知注册的场景
    }

    // 处理权限请求：挂起 ACP 请求并交给侧边栏或模型确认
    app.onRequest(CLIENT_METHODS.session_request_permission, async (ctx) => {
      return this._handlePermissionRequest(ctx.params);
    });

    const conn = app.connect(stream);
    conn.closed.then(() => {
      if (this.connection === conn) {
        this._handleDisconnect("ACP connection closed");
      }
      if (cleanup) cleanup();
    });

    const initialize = (extra) => conn.agent.request(AGENT_METHODS.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: {
        name: "codex-bridge",
        title: "Antigravity Codex Bridge",
        version: "1.0.0",
      },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        ...extra,
      },
    });
    // 旧适配器可能拒绝不认识的客户端能力。
    const initResp = await initialize({ subagents: {} }).catch(() => initialize({}));

    this.connection = conn;
    this.agentInfo = initResp.agentInfo ?? null;
    this.agentCapabilities = initResp.agentCapabilities ?? null;
    return conn;
  }

  _handleDisconnect(reason) {
    this.connection = null;
    this.childProcess = null;
    for (const [permId, waiter] of this.permissionWaiters.entries()) {
      waiter.reject(new Error(reason));
      this.permissionWaiters.delete(permId);
    }
    for (const session of this.sessions.values()) {
      session.live = false;
      const wasActive = session.status === "running" || session.status === "waiting_permission";
      if (wasActive) {
        session.status = "error";
        session.lastError = reason;
        this._cancelPendingPermissions(session);
        session.activeTurn = null;
        void this._writeTurnEvent(session, "disconnected", { error: reason });
      }
      this._emitSessionEvent(session.sessionId, { type: "disconnected", reason });
    }
  }

  _createSessionRecord({
    sessionId,
    cwd,
    title,
    createdBy,
    modes,
    models,
    configOptions,
    worktree = null,
    accountId,
    accountEmail,
    rolloutPath = null,
    preserveActiveSession = false,
  }) {
    const now = Date.now();
    const resolvedAccountId =
      accountId !== undefined ? accountId : this.getCurrentAccountId();
    const resolvedAccountEmail =
      accountEmail !== undefined ? accountEmail : (this.authStatus?.email ?? null);
    const record = {
      sessionId,
      title: title || `Codex (${path.basename(cwd || this.defaultCwd) || "workspace"})`,
      cwd: cwd || this.defaultCwd,
      createdBy: createdBy || "user",
      createdAt: now,
      updatedAt: now,
      accountId: resolvedAccountId,
      accountEmail: resolvedAccountEmail,
      rolloutPath,
      live: true,
      status: "idle",
      modes: modes ? structuredClone(modes) : { currentModeId: null, availableModes: [] },
      models: models ? structuredClone(models) : { currentModelId: null, availableModels: [] },
      configOptions: Array.isArray(configOptions) ? structuredClone(configOptions) : [],
      availableCommands: [],
      timeline: [],
      pendingPermissions: [],
      lastPromptPreview: "",
      lastStopReason: null,
      lastError: null,
      usage: null,
      worktree: worktree ? structuredClone(worktree) : null,
      lastTurnId: null,
      lastTurnSummary: null,
      eventSeq: 0,
      activeTurn: null,
    };
    this.sessions.set(sessionId, record);
    if (!preserveActiveSession) {
      this.activeSessionId = sessionId;
    }
    return record;
  }

  _emitSessionEvent(sessionId, event) {
    const listeners = this.sessionEventListeners.get(sessionId);
    if (!listeners) return;
    for (const fn of listeners) {
      try {
        fn(event);
      } catch {
        // 避免单个监听器异常影响分发
      }
    }
  }

  _subscribeSession(sessionId, fn) {
    let set = this.sessionEventListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionEventListeners.set(sessionId, set);
    }
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.sessionEventListeners.delete(sessionId);
    };
  }

  _cacheGeneratedImage(entry) {
    if (!entry) return;
    if (this.generatedImageCache.size >= 80) {
      const oldestKey = this.generatedImageCache.keys().next().value;
      if (oldestKey !== undefined) this.generatedImageCache.delete(oldestKey);
    }
    if (entry.imageId) {
      this.generatedImageCache.set(`id:${entry.imageId}`, entry);
    }
    if (entry.path) {
      this.generatedImageCache.set(`path:${normalizeWorkspacePath(entry.path)}`, entry);
    }
  }

  _storeGeneratedImage(session, opts = {}) {
    const rawMime = typeof opts.mimeType === "string" && opts.mimeType.trim() ? opts.mimeType.trim() : "";
    let data = typeof opts.data === "string" ? opts.data.trim() : "";
    let mimeType = rawMime;
    if (data.startsWith("data:")) {
      const m = data.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/);
      if (m) {
        mimeType = mimeType || m[1];
        data = m[2];
      }
    }
    const rawUri = typeof opts.uri === "string" ? opts.uri.trim() : "";
    const explicitPath = typeof opts.path === "string" ? opts.path.trim() : "";
    let localPath = explicitPath || uriToLocalPath(rawUri);
    if (!localPath && rawUri && !/^https?:\/\//i.test(rawUri) && !/^data:/i.test(rawUri)) {
      localPath = rawUri;
    }
    if (localPath && !path.isAbsolute(localPath)) {
      const baseDir = session?.worktree?.worktreePath || session?.cwd || this.defaultCwd;
      if (baseDir) localPath = path.resolve(baseDir, localPath);
    }

    const guessedMime = mimeType || guessImageMimeType(localPath || opts.name || rawUri, "image/png");
    const safeMime = guessedMime.startsWith("image/") ? guessedMime : "image/png";
    const ext = IMAGE_EXT_BY_MIME[safeMime.toLowerCase()] || "png";
    const imageId = opts.imageId || `img_${++this.imageSeq}_${Date.now().toString(36)}`;
    let byteLength = 0;
    let dataUrl = "";

    if (data) {
      const cleanBase64 = data.replace(/\s+/g, "");
      try {
        const buf = Buffer.from(cleanBase64, "base64");
        if (buf.length > 0) {
          byteLength = buf.length;
          dataUrl = `data:${safeMime};base64,${cleanBase64}`;
          // 无已有落盘文件且配置了 dataDir 时，持久化到插件目录以便后续历史会话复查与编辑器打开
          if (this.dataDir && (!localPath || !fs.existsSync(localPath))) {
            const safeSessionFolder = toSafeEventFileName(session?.sessionId || "session").replace(/\.json$/i, "");
            const imgDir = path.join(this.dataDir, "generated-images", safeSessionFolder);
            fs.mkdirSync(imgDir, { recursive: true });
            const fileName = `${imageId}.${ext}`;
            const diskPath = path.join(imgDir, fileName);
            fs.writeFileSync(diskPath, buf);
            localPath = diskPath;
          }
        }
      } catch {
        // 忽略损坏的 base64 数据
      }
    }

    const finalName =
      (typeof opts.name === "string" && opts.name.trim()) ||
      (localPath ? path.basename(localPath) : `${imageId}.${ext}`);
    const meta = {
      type: "image",
      imageId,
      name: finalName,
      mimeType: safeMime,
      ...(localPath ? { path: localPath } : {}),
      ...(rawUri ? { uri: rawUri } : {}),
      ...(opts.revisedPrompt ? { revisedPrompt: String(opts.revisedPrompt).trim() } : {}),
      ...(byteLength > 0 ? { byteLength } : {}),
    };
    if (dataUrl) {
      this._cacheGeneratedImage({
        imageId,
        path: localPath || "",
        name: finalName,
        mimeType: safeMime,
        dataUrl,
        byteLength,
      });
    }
    return meta;
  }

  _normalizeToolCallPayload(session, rawContent, rawOutput, toolCallId) {
    const baseItems = formatToolCallContent(rawContent);
    const out = [];
    let revisedPrompt =
      rawOutput && typeof rawOutput === "object" && typeof rawOutput.revisedPrompt === "string"
        ? rawOutput.revisedPrompt.trim()
        : "";
    for (const item of baseItems) {
      if (item?.type === "text" && typeof item.text === "string") {
        const m = item.text.match(/^Revised prompt:\s*(.+)$/is);
        if (m && !revisedPrompt) revisedPrompt = m[1].trim();
      }
    }

    let imgIdx = 0;
    const convertImageBlock = (block) => {
      if (!block || typeof block !== "object") return null;
      if (block.type === "image") {
        // 已标准化且不含原始 base64 负载的轻量图片条目直接复用，避免二次更新重复写盘或丢失字段
        if (block.imageId && !block.data) return block;
        const hintId = toolCallId ? `${toolCallId}_${++imgIdx}` : undefined;
        return this._storeGeneratedImage(session, {
          imageId: hintId,
          data: block.data,
          mimeType: block.mimeType,
          uri: block.uri || (rawOutput && typeof rawOutput.savedPath === "string" ? rawOutput.savedPath : ""),
          name: block.name,
          revisedPrompt,
        });
      }
      if (block.type === "resource" && block.resource && typeof block.resource === "object") {
        const res = block.resource;
        if (
          (typeof res.mimeType === "string" && res.mimeType.startsWith("image/")) ||
          isImageFilePath(res.uri || "")
        ) {
          const hintId = toolCallId ? `${toolCallId}_${++imgIdx}` : undefined;
          return this._storeGeneratedImage(session, {
            imageId: hintId,
            data: res.blob,
            mimeType: res.mimeType,
            uri: res.uri,
            name: res.name,
            revisedPrompt,
          });
        }
      }
      if (block.type === "resource_link") {
        const uri = block.uri || "";
        const name = block.name || "";
        const mime = block.mimeType || "";
        if ((typeof mime === "string" && mime.startsWith("image/")) || isImageFilePath(uri) || isImageFilePath(name)) {
          const hintId = toolCallId ? `${toolCallId}_${++imgIdx}` : undefined;
          return this._storeGeneratedImage(session, {
            imageId: hintId,
            mimeType: mime || guessImageMimeType(uri || name),
            uri: uri || name,
            name: name || (uri ? path.basename(uriToLocalPath(uri) || uri) : ""),
            revisedPrompt,
          });
        }
      }
      return null;
    };

    let hasImage = false;
    for (const item of baseItems) {
      if (!item || typeof item !== "object") {
        out.push(item);
        continue;
      }
      const directImg = convertImageBlock(item);
      if (directImg) {
        hasImage = true;
        out.push(directImg);
        continue;
      }
      if (item.type === "content" && item.content && typeof item.content === "object") {
        const innerImg = convertImageBlock(item.content);
        if (innerImg) {
          hasImage = true;
          out.push(innerImg);
          continue;
        }
      }
      out.push(item);
    }

    // 兜底：若部分工具/MCP 只把图片数据或保存路径放在 rawOutput 中，补充提取并清理重复大字符串
    if (!hasImage && rawOutput && typeof rawOutput === "object" && !Array.isArray(rawOutput)) {
      if (Array.isArray(rawOutput.content)) {
        for (const entry of rawOutput.content) {
          const converted = convertImageBlock(entry);
          if (converted) {
            hasImage = true;
            out.push(converted);
          }
        }
      }
      if (
        !hasImage &&
        typeof rawOutput.result === "string" &&
        rawOutput.result.length > 128 &&
        (/^[A-Za-z0-9+/=\r\n]+$/.test(rawOutput.result.slice(0, 128)) || rawOutput.savedPath || rawOutput.revisedPrompt)
      ) {
        const converted = this._storeGeneratedImage(session, {
          imageId: toolCallId ? `${toolCallId}_${++imgIdx}` : undefined,
          data: rawOutput.result,
          mimeType: "image/png",
          uri: typeof rawOutput.savedPath === "string" ? rawOutput.savedPath : "",
          revisedPrompt,
        });
        hasImage = true;
        out.push(converted);
      } else if (!hasImage && typeof rawOutput.savedPath === "string" && rawOutput.savedPath.trim()) {
        const converted = this._storeGeneratedImage(session, {
          imageId: toolCallId ? `${toolCallId}_${++imgIdx}` : undefined,
          uri: rawOutput.savedPath.trim(),
          revisedPrompt,
        });
        hasImage = true;
        out.push(converted);
      }
    }

    return {
      content: out,
      rawOutput: sanitizeToolRawOutput(rawOutput, hasImage),
    };
  }

  _appendAssistantImage(session, contentBlock, revision) {
    if (!contentBlock || typeof contentBlock !== "object") return false;
    let imgMeta = null;
    if (contentBlock.type === "image") {
      imgMeta = this._storeGeneratedImage(session, {
        data: contentBlock.data,
        mimeType: contentBlock.mimeType,
        uri: contentBlock.uri,
        name: contentBlock.name,
      });
    } else if (contentBlock.type === "resource" && contentBlock.resource) {
      const res = contentBlock.resource;
      if (res.mimeType?.startsWith("image/") || isImageFilePath(res.uri || "")) {
        imgMeta = this._storeGeneratedImage(session, {
          data: res.blob,
          mimeType: res.mimeType,
          uri: res.uri,
          name: res.name,
        });
      }
    } else if (contentBlock.type === "resource_link") {
      const target = contentBlock.uri || contentBlock.name || "";
      if (contentBlock.mimeType?.startsWith("image/") || isImageFilePath(target)) {
        imgMeta = this._storeGeneratedImage(session, {
          mimeType: contentBlock.mimeType || guessImageMimeType(target),
          uri: contentBlock.uri || contentBlock.name,
          name: contentBlock.name,
        });
      }
    }
    if (!imgMeta) return false;

    const last = session.timeline[session.timeline.length - 1];
    if (last && last.kind === "assistant" && last.streaming && last.turnId === revision.turnId) {
      last.eventSeq = revision.eventSeq;
      last.images = Array.isArray(last.images) ? [...last.images, imgMeta] : [imgMeta];
      last.updatedAt = Date.now();
      return true;
    }
    this._finalizeStreaming(session);
    session.timeline.push({
      ...revision,
      id: `item_${++this.itemSeq}`,
      kind: "assistant",
      text: "",
      images: [imgMeta],
      streaming: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    if (session.timeline.length > 400) {
      session.timeline.splice(0, session.timeline.length - 400);
    }
    return true;
  }

  async readSessionImage({ sessionId, imageId, path: requestedPath } = {}) {
    await this.loadPersistedIndex();
    if (imageId && this.generatedImageCache.has(`id:${imageId}`)) {
      return { ...this.generatedImageCache.get(`id:${imageId}`) };
    }

    const session = sessionId ? this.sessions.get(sessionId) : null;
    const persisted = sessionId ? this.persistedIndex.get(sessionId) : null;
    const timeline = Array.isArray(session?.timeline) ? session.timeline : [];

    // 收集该会话上下文明确记录过的图片路径集合
    const knownImagePaths = new Set();
    let matchedPath = "";
    const collectKnown = (img) => {
      if (!img || typeof img !== "object") return;
      if (img.path) knownImagePaths.add(normalizeWorkspacePath(img.path));
      if (imageId && img.imageId === imageId && img.path) matchedPath = img.path;
    };
    for (const item of timeline) {
      if (Array.isArray(item.images)) item.images.forEach(collectKnown);
      if (item.kind === "tool_call" && Array.isArray(item.content)) {
        for (const c of item.content) {
          if (c?.type === "image") collectKnown(c);
        }
      }
    }
    for (const img of session?.lastTurnSummary?.generatedImages || persisted?.lastTurnSummary?.generatedImages || []) {
      collectKnown(img);
    }

    let rawTarget = typeof requestedPath === "string" ? requestedPath.trim() : "";
    if (!rawTarget && matchedPath) rawTarget = matchedPath;
    if (!rawTarget) {
      throw new Error("未找到对应的图片或缺少图片路径。");
    }

    const fromUri = uriToLocalPath(rawTarget);
    let candidate = fromUri || rawTarget;
    if (!path.isAbsolute(candidate)) {
      const baseCwd =
        session?.worktree?.worktreePath ||
        session?.cwd ||
        persisted?.worktree?.worktreePath ||
        persisted?.cwd ||
        this.defaultCwd;
      if (!baseCwd) throw new Error("无法解析相对图片路径。");
      candidate = path.resolve(baseCwd, candidate);
    } else {
      candidate = path.resolve(candidate);
    }

    const cacheKey = `path:${normalizeWorkspacePath(candidate)}`;
    if (this.generatedImageCache.has(cacheKey)) {
      return { ...this.generatedImageCache.get(cacheKey) };
    }

    if (!isImageFilePath(candidate)) {
      throw new Error("仅支持读取常见图片文件。");
    }
    if (!fs.existsSync(candidate)) {
      throw new Error("图片文件不存在或已被清理。");
    }

    const realCandidate = fs.realpathSync(candidate);
    const allowedRoots = [];
    if (this.dataDir) allowedRoots.push(path.join(this.dataDir, "generated-images"));
    for (const r of [
      session?.cwd,
      session?.worktree?.worktreePath,
      session?.worktree?.repoRoot,
      persisted?.cwd,
      persisted?.worktree?.worktreePath,
      this.defaultCwd,
    ]) {
      if (r && fs.existsSync(r)) {
        try {
          allowedRoots.push(fs.realpathSync(r));
        } catch {
          allowedRoots.push(path.resolve(r));
        }
      }
    }
    const isKnownSessionImage = knownImagePaths.has(normalizeWorkspacePath(candidate)) ||
      knownImagePaths.has(normalizeWorkspacePath(realCandidate));
    const isInsideAllowedRoot = allowedRoots.some((root) => isSubPathOf(realCandidate, root));
    if (!isKnownSessionImage && !isInsideAllowedRoot) {
      throw new Error("无权读取会话工作区或生图目录之外的文件。");
    }

    const stat = fs.statSync(realCandidate);
    if (!stat.isFile()) throw new Error("目标路径不是有效图片文件。");
    if (stat.size > 15 * 1024 * 1024) {
      throw new Error("图片体积超过 15MB 预览上限，请在本地编辑器或系统看图工具中打开。");
    }
    const buf = fs.readFileSync(realCandidate);
    const mimeType = guessImageMimeType(realCandidate, "image/png");
    const dataUrl = `data:${mimeType};base64,${buf.toString("base64")}`;
    const entry = {
      imageId: imageId || "",
      path: realCandidate,
      name: path.basename(realCandidate),
      mimeType,
      dataUrl,
      byteLength: buf.length,
    };
    this._cacheGeneratedImage(entry);
    return entry;
  }

  _appendChunk(session, kind, text, revision) {
    if (!text) return;
    const last = session.timeline[session.timeline.length - 1];
    if (last && last.kind === kind && last.streaming && last.turnId === revision.turnId) {
      last.eventSeq = revision.eventSeq;
      last.text += text;
      last.updatedAt = Date.now();
      return;
    }
    this._finalizeStreaming(session);
    session.timeline.push({
      ...revision,
      id: `item_${++this.itemSeq}`,
      kind,
      text,
      streaming: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    if (session.timeline.length > 400) {
      session.timeline.splice(0, session.timeline.length - 400);
    }
  }

  _finalizeStreaming(session) {
    for (const item of session.timeline) {
      if (item.streaming) item.streaming = false;
    }
  }

  _handleSessionUpdate(notification) {
    if (!notification?.sessionId || !notification?.update) return;
    let session = this.sessions.get(notification.sessionId);
    if (!session) {
      session = this._createSessionRecord({
        sessionId: notification.sessionId,
        cwd: this.defaultCwd,
        createdBy: "external",
      });
    }
    const update = notification.update;
    // 每个增量都有游标，流式追加和工具状态变化也可被增量查询捕获。
    const revision = { turnId: session.activeTurn?.turnId ?? null, eventSeq: ++session.eventSeq };
    session.updatedAt = Date.now();

    switch (update.sessionUpdate) {
      case "subagent_update": {
        session.subagents ??= [];
        let child = session.subagents.find(c => c.sessionId === update.sessionId);
        if (!child) session.subagents.push(child = {});
        Object.assign(child, update);
        session.timeline.push({ ...revision, kind: "subagent", id: `item_${++this.itemSeq}`,
          text: child.title || child.sessionId, subagent: structuredClone(child), createdAt: Date.now() });
        break;
      }
      case "session_message":
      case "session_message_chunk": {
        let item = session.timeline.find(i => i.kind === "session_message" && i.messageId === update.messageId);
        if (!item) {
          item = { kind: "session_message", messageId: update.messageId, id: `item_${++this.itemSeq}`,
            text: "", createdAt: Date.now() };
          session.timeline.push(item);
        }
        Object.assign(item, revision, { updatedAt: Date.now() });
        if (update.sessionUpdate === "session_message_chunk") item.text += update.content?.text || "";
        else {
          item.senderSessionId = update.senderSessionId ?? item.senderSessionId;
          item.recipientSessionId = update.recipientSessionId ?? item.recipientSessionId;
          if (update.content?.length) item.text = update.content.map(b => b.text || "").join("");
        }
        break;
      }
      case "agent_message_chunk": {
        if (update.content?.type === "text") {
          this._appendChunk(session, "assistant", update.content.text, revision);
        } else {
          this._appendAssistantImage(session, update.content, revision);
        }
        break;
      }
      case "agent_thought_chunk": {
        if (update.content?.type === "text") {
          this._appendChunk(session, "thought", update.content.text, revision);
        }
        break;
      }
      case "user_message_chunk": {
        // 仅在加载历史会话且当前时间线为空或非本轮刚写入时记录
        if (update.content?.type === "text" && session.status !== "running") {
          this._appendChunk(session, "user", update.content.text, revision);
        }
        break;
      }
      case "tool_call": {
        this._finalizeStreaming(session);
        const normalizedPayload = this._normalizeToolCallPayload(
          session,
          update.content,
          update.rawOutput,
          update.toolCallId,
        );
        const entry = {
          ...revision,
          id: `tool_${update.toolCallId}`,
          toolCallId: update.toolCallId,
          kind: "tool_call",
          toolKind: update.kind ?? "other",
          title: update.title ?? update.name ?? "Tool Call",
          status: update.status ?? "pending",
          content: normalizedPayload.content,
          locations: update.locations ?? [],
          rawInput: update.rawInput ?? null,
          rawOutput: normalizedPayload.rawOutput,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        applyToolCallMeta(entry, update._meta);
        session.timeline.push(entry);
        break;
      }
      case "tool_call_update": {
        const existing = session.timeline.findLast(
          (item) => item.kind === "tool_call" && item.turnId === revision.turnId && item.toolCallId === update.toolCallId,
        );
        if (existing) {
          Object.assign(existing, revision);
          if (update.title != null) existing.title = update.title;
          if (update.kind != null) existing.toolKind = update.kind;
          if (update.status != null) existing.status = update.status;
          if (update.locations != null) existing.locations = update.locations;
          if (update.rawInput !== undefined) existing.rawInput = update.rawInput;
          if (update.content != null || update.rawOutput !== undefined) {
            const normalizedPayload = this._normalizeToolCallPayload(
              session,
              update.content ?? existing.content,
              update.rawOutput !== undefined ? update.rawOutput : existing.rawOutput,
              update.toolCallId,
            );
            if (update.content != null || normalizedPayload.content.some((c) => c?.type === "image")) {
              existing.content = normalizedPayload.content;
            }
            if (update.rawOutput !== undefined) {
              existing.rawOutput = normalizedPayload.rawOutput;
            }
          }
          applyToolCallMeta(existing, update._meta);
          existing.updatedAt = Date.now();
        } else {
          const normalizedPayload = this._normalizeToolCallPayload(
            session,
            update.content,
            update.rawOutput,
            update.toolCallId,
          );
          const entry = {
            ...revision,
            id: `tool_${update.toolCallId}`,
            toolCallId: update.toolCallId,
            kind: "tool_call",
            toolKind: update.kind ?? "other",
            title: update.title ?? update.name ?? "Tool Call",
            status: update.status ?? "in_progress",
            content: normalizedPayload.content,
            locations: update.locations ?? [],
            rawInput: update.rawInput ?? null,
            rawOutput: normalizedPayload.rawOutput,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          applyToolCallMeta(entry, update._meta);
          session.timeline.push(entry);
        }
        break;
      }
      case "plan": {
        this._finalizeStreaming(session);
        const existingPlan = session.timeline.findLast((i) => i.kind === "plan" && i.streaming);
        if (existingPlan) {
          Object.assign(existingPlan, revision);
          existingPlan.entries = update.entries ?? [];
          existingPlan.planType = "items";
          existingPlan.updatedAt = Date.now();
        } else {
          session.timeline.push({
            ...revision,
            id: `item_${++this.itemSeq}`,
            kind: "plan",
            planType: "items",
            entries: update.entries ?? [],
            streaming: true,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
        }
        break;
      }
      case "plan_update": {
        this._finalizeStreaming(session);
        const p = update.plan || {};
        const planId = p.planId || "default";
        const existingPlan = session.timeline.findLast((i) => i.kind === "plan" && i.planId === planId);
        if (existingPlan) {
          Object.assign(existingPlan, revision);
          existingPlan.planType = p.type || existingPlan.planType || "items";
          if (Array.isArray(p.entries)) existingPlan.entries = p.entries;
          if (typeof p.content === "string") existingPlan.text = p.content;
          existingPlan.removed = false;
          existingPlan.updatedAt = Date.now();
        } else {
          session.timeline.push({
            ...revision,
            id: `plan_${planId}`,
            planId,
            kind: "plan",
            planType: p.type || "items",
            entries: Array.isArray(p.entries) ? p.entries : [],
            text: typeof p.content === "string" ? p.content : "",
            streaming: true,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
        }
        break;
      }
      case "plan_removed": {
        const planId = update.planId || update.plan?.planId;
        const targetPlan = planId
          ? session.timeline.findLast((i) => i.kind === "plan" && i.planId === planId)
          : session.timeline.findLast((i) => i.kind === "plan");
        if (targetPlan) {
          Object.assign(targetPlan, revision, { removed: true, streaming: false, updatedAt: Date.now() });
        }
        break;
      }
      case "compaction_update": {
        const compactionId = update.compactionId || `cmp_${this.itemSeq + 1}`;
        const existingCmp = session.timeline.findLast(
          (i) => i.kind === "compaction" && i.compactionId === compactionId,
        );
        if (existingCmp) {
          Object.assign(existingCmp, revision, {
            status: update.status || existingCmp.status,
            error: update.error ?? existingCmp.error ?? null,
            updatedAt: Date.now(),
          });
        } else {
          session.timeline.push({
            ...revision,
            id: `cmp_${++this.itemSeq}`,
            compactionId,
            kind: "compaction",
            status: update.status || "in_progress",
            error: update.error ?? null,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
        }
        break;
      }
      case "notice": {
        const text =
          typeof update.text === "string"
            ? update.text
            : typeof update.message === "string"
              ? update.message
              : Array.isArray(update.content)
                ? update.content.map((b) => b?.text || "").join("")
                : update.content?.text || "";
        if (text.trim()) {
          session.timeline.push({
            ...revision,
            id: `notice_${++this.itemSeq}`,
            kind: "notice",
            level: update.level || update.severity || "info",
            text: text.trim().slice(0, 1200),
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
        }
        break;
      }
      case "session_info_update": {
        if (typeof update.title === "string" && update.title.trim()) {
          session.title = update.title.trim().slice(0, 120);
        }
        break;
      }
      case "current_mode_update": {
        if (!session.modes) session.modes = { currentModeId: null, availableModes: [] };
        session.modes.currentModeId = update.currentModeId;
        this._syncConfigOptionFromMode(session, update.currentModeId);
        break;
      }
      case "config_option_update": {
        session.configOptions = Array.isArray(update.configOptions)
          ? structuredClone(update.configOptions)
          : [];
        this._syncModeModelFromConfigOptions(session);
        break;
      }
      case "usage_update": {
        session.usage = {
          used: update.used ?? null,
          size: update.size ?? null,
          cost: update.cost ?? null,
        };
        break;
      }
      case "available_commands_update": {
        if (Array.isArray(update.availableCommands)) {
          session.availableCommands = structuredClone(update.availableCommands);
        }
        break;
      }
      default:
        break;
    }

    this._emitSessionEvent(notification.sessionId, { type: "update", update });
  }

  _syncConfigOptionFromMode(session, modeId) {
    if (!Array.isArray(session.configOptions)) return;
    const modeOpt = session.configOptions.find(
      (opt) => opt.id === "mode" || opt.category === "mode",
    );
    if (modeOpt && "currentValue" in modeOpt) {
      modeOpt.currentValue = modeId;
    }
  }

  _syncModeModelFromConfigOptions(session) {
    if (!Array.isArray(session.configOptions)) return;
    for (const opt of session.configOptions) {
      if ((opt.id === "mode" || opt.category === "mode") && typeof opt.currentValue === "string") {
        if (!session.modes) session.modes = { currentModeId: null, availableModes: [] };
        session.modes.currentModeId = opt.currentValue;
      }
      if ((opt.id === "model" || opt.category === "model") && typeof opt.currentValue === "string") {
        if (!session.models) session.models = { currentModelId: null, availableModels: [] };
        session.models.currentModelId = opt.currentValue;
      }
    }
  }

  /**
   * 为从磁盘或 session_load 恢复且缺少完整 configOptions 的会话补全下拉选项结构。
   */
  _buildFallbackConfigOptions(session, isOtherAccount = false) {
    if (isOtherAccount) return [];
    if (Array.isArray(session?.configOptions) && session.configOptions.length > 0) {
      return structuredClone(session.configOptions);
    }
    if (!Array.isArray(this.cachedConfigOptions) || this.cachedConfigOptions.length === 0) {
      return [];
    }
    const cloned = structuredClone(this.cachedConfigOptions);
    const curMode = session?.modes?.currentModeId || session?.currentModeId || null;
    const curModelRaw = session?.models?.currentModelId || session?.currentModelId || null;
    for (const opt of cloned) {
      if ((opt.id === "mode" || opt.category === "mode") && curMode) {
        opt.currentValue = curMode;
      }
      if ((opt.id === "model" || opt.category === "model") && curModelRaw) {
        const vals = extractConfigOptionValues([opt], "model");
        const matched = vals.find((v) => v === curModelRaw || curModelRaw.startsWith(`${v}/`));
        if (matched) opt.currentValue = matched;
      }
    }
    return cloned;
  }

  async _handlePermissionRequest(params) {
    const session = this.sessions.get(params.sessionId);
    // 无有效回合的迟到请求不能附着到其他会话。
    if (!session?.live || !session.activeTurn || session.activeTurn.cancelling) {
      return { outcome: { outcome: "cancelled" } };
    }
    // 观察模式只累计匿名计数。仅明确启用执行模式且规则命中才直接答复 ACP。
    const decision = this.permissionPolicy.evaluate(session, params);
    if (decision) return { outcome: decision };
    const permissionId = "perm_" + crypto.randomUUID();
    const identity = {
      permissionId,
      bridgeInstanceId: this.bridgeInstanceId,
      sessionId: session.sessionId,
      turnId: session.activeTurn.turnId,
      eventSeq: session.eventSeq + 1,
    };
    const deferred = createDeferred();
    const now = Date.now();
    const delegateSec = Number(this.pluginSettings?.permissionAutoDelegateSec ?? 10);
    const delegateAfterMs =
      Number.isFinite(delegateSec) && delegateSec > 0 ? Math.round(delegateSec * 1000) : 0;
    const entry = {
      ...identity,
      toolCall: structuredClone(params.toolCall),
      options: structuredClone(params.options || []),
      createdAt: now,
      delegateAfterMs,
      delegateAt: delegateAfterMs > 0 ? now + delegateAfterMs : null,
      holdAutoDelegate: false,
    };

    session.pendingPermissions.push(entry);
    session.status = "waiting_permission";
    session.updatedAt = Date.now();
    this.permissionWaiters.set(permissionId, {
      identity,
      sessionId: identity.sessionId,
      optionIds: new Set(entry.options.map((o) => o.optionId)),
      resolve: deferred.resolve,
      reject: deferred.reject,
    });

    void this._writeTurnEvent(session, "waiting_permission", {
      summary: buildTurnSummary(session, session.activeTurn.turnStartIndex),
    });
    this._emitSessionEvent(params.sessionId, { type: "permission", permission: structuredClone(entry) });
    return deferred.promise;
  }

  // 终态统一撤销未决请求，避免旧审批泄漏到下一回合。
  _cancelPendingPermissions(session) {
    for (const { permissionId } of session.pendingPermissions) {
      this.permissionWaiters.get(permissionId)?.resolve({ outcome: { outcome: "cancelled" } });
      this.permissionWaiters.delete(permissionId);
      this._removeDelegateMarker(permissionId);
    }
    session.pendingPermissions = [];
  }

  _removeDelegateMarker(permissionId) {
    if (!this.dataDir) return;
    const marker = path.join(this.dataDir, "watches", "delegated_" + toSafeEventFileName(permissionId));
    void fsp.unlink(marker).catch(() => {});
  }

  // 兼容只传随机 ID 的旧客户端。附带的每个归属字段都必须与服务端创建记录一致。
  // 拒批时若提供 reason，将把引导原因回喂给 Codex 以便其换方案继续，而不必盲猜。
  async respondPermission({ permissionId, optionId, cancel = false, reason, ...context }, fromPanel = false) {
    if (!permissionId || typeof permissionId !== "string") throw new Error("缺少审批 ID");
    const owner = this._resolveBridgeForPermission(permissionId);
    if (owner !== this) {
      return owner.respondPermission({ permissionId, optionId, cancel, reason, ...context }, fromPanel);
    }
    const waiter = this.permissionWaiters.get(permissionId);
    if (!waiter) return { permissionId, outcome: "already_resolved", status: "already_resolved" };
    const session = this.sessions.get(waiter.sessionId);
    const entry = session?.pendingPermissions.find((p) => p.permissionId === permissionId);
    const id = waiter.identity;
    if (!entry || !session.live || session.status !== "waiting_permission" ||
        session.activeTurn?.turnId !== id.turnId || session.sessionId !== id.sessionId ||
        id.bridgeInstanceId !== this.bridgeInstanceId || id.eventSeq > session.eventSeq ||
        Object.keys(id).some((k) => entry[k] !== id[k] ||
          (context[k] !== undefined && context[k] !== id[k]))) {
      throw new Error("审批请求归属不匹配");
    }
    if (entry.holdAutoDelegate && !fromPanel) throw new Error("用户已接管该审批，请在侧边栏处理");
    if (typeof cancel !== "boolean" || (cancel ? optionId !== undefined :
        typeof optionId !== "string" || !optionId || !waiter.optionIds.has(optionId))) {
      throw new Error("必须选择当前请求的有效 optionId 或单独设置 cancel=true");
    }

    const chosenOption = !cancel ? entry.options.find((o) => o.optionId === optionId) : null;
    const isRejected = Boolean(cancel || /reject|deny/i.test(String(chosenOption?.kind || "")));
    const cleanReason = typeof reason === "string" ? reason.trim().slice(0, 600) : "";
    if (cleanReason) {
      entry.decisionReason = cleanReason;
    }

    // 校验到消费期间不让出执行权。先排队发布新状态，再唤醒 ACP，避免覆盖下一条请求。
    this.permissionWaiters.delete(permissionId);
    session.pendingPermissions = session.pendingPermissions.filter((p) => p !== entry);
    session.status = session.pendingPermissions.length ? "waiting_permission" : "running";
    session.updatedAt = Date.now();
    this._removeDelegateMarker(permissionId);
    const written = this._writeTurnEvent(session, session.status, {
      summary: buildTurnSummary(session, session.activeTurn.turnStartIndex),
    });
    const outcome = cancel ? { outcome: "cancelled" } : { outcome: "selected", optionId };
    // 在唤醒 ACP 前捕获回合 ID 并立即发起拒批引导插话，减少快响应适配器提前结束回合导致的竞态。
    const activeTurnId = session.activeTurn?.turnId;
    const steerPromise =
      isRejected && cleanReason && activeTurnId && !session.activeTurn.cancelling
        ? this.steerSession({
            sessionId: session.sessionId,
            prompt: `[审批拒绝说明] ${cleanReason}（请根据此说明调整做法继续，不要重试原被拒操作。）`,
            expectedTurnId: activeTurnId,
            author: fromPanel ? "user" : "model",
          }).catch(() => null)
        : null;
    waiter.resolve({ outcome });
    const [, steered] = await Promise.all([written, steerPromise]);
    const reasonInjected = Boolean(steered?.steered);
    return {
      permissionId,
      ...outcome,
      ...(cleanReason ? { reason: cleanReason, reasonInjected } : {}),
    };
  }

  // 重新核对实时状态，防止侧边栏依据过期快照通知宿主。
  claimPanelDelegation(permissionId) {
    const owner = this._resolveBridgeForPermission(permissionId);
    if (owner !== this) return owner.claimPanelDelegation(permissionId);
    const waiter = this.permissionWaiters.get(permissionId);
    const session = this.sessions.get(waiter?.sessionId);
    const p = session?.pendingPermissions.find((item) => item.permissionId === permissionId);
    if (!p || !session.live || p.turnId !== session.activeTurn?.turnId ||
        p.holdAutoDelegate || !p.delegateAt || Date.now() < p.delegateAt || p.delegatedByHost) return false;
    if (this.dataDir) {
      const dir = path.join(this.dataDir, "watches");
      fs.mkdirSync(dir, { recursive: true });
      if (!claimDelegation(dir, p)) return false;
    }
    p.delegatedByHost = true;
    return true;
  }

  // 用户接管后取消倒计时，并撤销已发布的委托标记。
  async holdPermissionAutoDelegate({ permissionId }) {
    const owner = this._resolveBridgeForPermission(permissionId);
    if (owner !== this) return owner.holdPermissionAutoDelegate({ permissionId });
    const waiter = this.permissionWaiters.get(permissionId);
    if (!waiter) {
      throw new Error(`未找到待审批请求: ${permissionId}`);
    }
    const session = this.sessions.get(waiter.sessionId);
    if (session) {
      const target = (session.pendingPermissions || []).find((p) => p.permissionId === permissionId);
      if (target) {
        target.holdAutoDelegate = true;
        target.delegatedByHost = false;
        this._removeDelegateMarker(permissionId);
        target.delegateAt = null;
        target.delegateAfterMs = 0;
      }
      session.updatedAt = Date.now();
      if (session.status === "waiting_permission") {
        await this._writeTurnEvent(session, "waiting_permission", {
          summary: buildTurnSummary(session, session.activeTurn?.turnStartIndex || 0),
        });
      }
    }
    return { permissionId, held: true };
  }

  /**
   * 确保指定会话已在当前 ACP 连接中激活（历史会话优先尝试 load 回放记录，已有内存记录时走 resume）。
   */
  async ensureLiveSession(sessionId, { mcpServers } = {}) {
    if (mcpServers) this.sessionServers.set(sessionId, mcpServers);
    // 并发恢复共享同一个结果，禁止在原权限模式恢复之前开始新回合。
    if (this.restoringSessions.has(sessionId)) return this.restoringSessions.get(sessionId);
    const restoring = this._restoreSession(sessionId);
    this.restoringSessions.set(sessionId, restoring);
    try {
      return await restoring;
    } finally {
      this.restoringSessions.delete(sessionId);
    }
  }

  async _restoreSession(sessionId) {
    const mcpServers = this.sessionServers.get(sessionId) || [];
    const conn = await this.ensureConnected();
    const existing = this.sessions.get(sessionId);
    if (existing && existing.live) {
      return existing;
    }
    const persisted = existing || this.persistedIndex.get(sessionId);
    if (!persisted) {
      throw new Error(`未找到会话: ${sessionId}`);
    }
    if (this._isSessionOtherAccount(persisted)) {
      throw new Error(
        "该会话属于其他 Codex 账号，无法在当前账号下直接恢复；请交由 Antigravity 接力继续。",
      );
    }
    const cwd = persisted.cwd || this.defaultCwd;
    // 在重放更新前捕获原有效模式，恢复时不套用新建会话的全局默认值。
    const savedMode = persisted.modes?.currentModeId ?? persisted.currentModeId;
    let resp;
    const restoreMode = async (record) => {
      record.requestedMode = persisted.requestedMode ?? savedMode ?? null;
      if (savedMode && (record.modes?.currentModeId !== savedMode || !resp?.modes?.currentModeId)) {
        try {
          await conn.agent.request(AGENT_METHODS.session_set_mode, { sessionId, modeId: savedMode });
          record.modes.currentModeId = savedMode;
          this._syncConfigOptionFromMode(record, savedMode);
        } catch (err) {
          record.live = false;
          record.modes.currentModeId = savedMode;
          throw err;
        }
      }
      record.live = true;
      return record;
    };
    const hasTimeline = Boolean(existing && existing.timeline.length > 0);
    if (!hasTimeline) {
      const record =
        existing ||
        this._createSessionRecord({
          sessionId,
          cwd,
          title: persisted.title,
          createdBy: persisted.createdBy || "user",
          modes: persisted.currentModeId
            ? { currentModeId: persisted.currentModeId, availableModes: [] }
            : undefined,
          models: persisted.currentModelId
            ? { currentModelId: persisted.currentModelId, availableModels: [] }
            : undefined,
          worktree: persisted.worktree || null,
          accountId: persisted.accountId ?? this.getCurrentAccountId(),
          accountEmail: persisted.accountEmail ?? null,
          rolloutPath: persisted.rolloutPath ?? null,
          preserveActiveSession: true,
        });
      record.live = false;
      record.eventSeq = Math.max(record.eventSeq, persisted.eventSeq || 0);
      if (!record.lastTurnId && persisted.lastTurnId) record.lastTurnId = persisted.lastTurnId;
      if (!record.lastTurnSummary && persisted.lastTurnSummary) {
        record.lastTurnSummary = structuredClone(persisted.lastTurnSummary);
      }
      try {
        resp = await conn.agent.request(AGENT_METHODS.session_load, {
          sessionId,
          cwd,
          mcpServers,
        });
      } catch {
        resp = await conn.agent.request(AGENT_METHODS.session_resume, {
          sessionId,
          cwd,
          mcpServers,
        });
      }
      this._finalizeStreaming(record);
      if (resp?.modes?.currentModeId || resp?.modes?.availableModes?.length) {
        record.modes = {
          currentModeId: resp.modes.currentModeId || record.modes?.currentModeId || null,
          availableModes:
            resp.modes.availableModes?.length > 0
              ? structuredClone(resp.modes.availableModes)
              : (record.modes?.availableModes || []),
        };
      }
      if (resp?.models?.currentModelId || resp?.models?.availableModels?.length) {
        record.models = {
          currentModelId: resp.models.currentModelId || record.models?.currentModelId || null,
          availableModels:
            resp.models.availableModels?.length > 0
              ? structuredClone(resp.models.availableModels)
              : (record.models?.availableModels || []),
        };
      }
      if (Array.isArray(resp?.configOptions) && resp.configOptions.length > 0) {
        record.configOptions = structuredClone(resp.configOptions);
      }
      this._syncModeModelFromConfigOptions(record);
      return restoreMode(record);
    }

    try {
      resp = await conn.agent.request(AGENT_METHODS.session_resume, {
        sessionId,
        cwd,
        mcpServers,
      });
    } catch {
      // 回退到 session_load 时会重放历史 session/update，先暂存旧时间线避免重复追加
      const prevTimeline = existing.timeline;
      existing.timeline = [];
      try {
        resp = await conn.agent.request(AGENT_METHODS.session_load, {
          sessionId,
          cwd,
          mcpServers,
        });
        if (existing.timeline.length === 0 && prevTimeline.length > 0) {
          existing.timeline = prevTimeline;
        }
      } catch (loadErr) {
        existing.timeline = prevTimeline;
        throw loadErr;
      }
    }
    this._finalizeStreaming(existing);
    if (resp?.modes) existing.modes = structuredClone(resp.modes);
    if (resp?.models) existing.models = structuredClone(resp.models);
    if (resp?.configOptions) existing.configOptions = structuredClone(resp.configOptions);
    this._syncModeModelFromConfigOptions(existing);
    return restoreMode(existing);
  }

  /**
   * 查询新建会话可用的默认模型、推理强度与模式选项（每次进程启动首轮、切号或强制刷新时向 codex-acp 实时拉取）。
   */
  async getSessionOptions({ cwd, forceRefresh = false } = {}) {
    await this.loadPersistedIndex();
    const reconnected = await this._ensureFreshConnectionForAuthChange();
    const shouldRefresh = forceRefresh || reconnected;
    if (!shouldRefresh && this.optionsRefreshedThisRun && this.cachedConfigOptions.length > 0) {
      return {
        configOptions: structuredClone(this.cachedConfigOptions),
        modes: this.cachedModes ? structuredClone(this.cachedModes) : null,
      };
    }
    try {
      const conn = await this.ensureConnected();
      await this.getAuthStatus({ refresh: shouldRefresh });
      const resolvedCwd = normalizeWorkspacePath(cwd || this.defaultCwd);
      const resp = await conn.agent.request("session/options", { cwd: resolvedCwd });
      if (Array.isArray(resp?.configOptions) && resp.configOptions.length > 0) {
        this.cachedConfigOptions = structuredClone(resp.configOptions);
        this.optionsRefreshedThisRun = true;
      }
      if (resp?.modes) {
        this.cachedModes = structuredClone(resp.modes);
      }
      await this.saveOptionsCache();
    } catch {
      // 测试 mock 或离线场景回退使用本地选项缓存
    }
    return {
      configOptions: structuredClone(this.cachedConfigOptions),
      modes: this.cachedModes ? structuredClone(this.cachedModes) : null,
    };
  }

  /**
   * 创建新的共享 Codex 会话。
   */
  async startSession({
    cwd,
    title,
    modeId,
    modelId,
    effort,
    modelFromDefaults = false,
    effortFromDefaults = false,
    fastMode,
    mcpServers = [],
    worktree = null,
    createdBy = "user",
    notifyConversationId = null,
  } = {}) {
    await this.loadPersistedIndex();
    await this._ensureFreshConnectionForAuthChange();
    const conn = await this.ensureConnected();
    const resolvedCwd = normalizeWorkspacePath(cwd || this.defaultCwd);
    const resp = await conn.agent.request(AGENT_METHODS.session_new, {
      cwd: resolvedCwd,
      mcpServers,
    });
    if (mcpServers.length) this.sessionServers.set(resp.sessionId, mcpServers);

    if (Array.isArray(resp.configOptions) && resp.configOptions.length > 0) {
      this.cachedConfigOptions = structuredClone(resp.configOptions);
      this.optionsRefreshedThisRun = true;
    }
    if (resp.modes) {
      this.cachedModes = structuredClone(resp.modes);
    }
    await this.saveOptionsCache();

    const record = this._createSessionRecord({
      sessionId: resp.sessionId,
      cwd: resolvedCwd,
      title,
      createdBy,
      modes: resp.modes,
      models: resp.models,
      configOptions: resp.configOptions,
      worktree,
    });
    this._syncModeModelFromConfigOptions(record);
    if (notifyConversationId) {
      record.notifyConversationId = notifyConversationId;
    }

    const effectiveMode = modeId ?? this.pluginSettings?.defaultModeId;
    record.requestedMode = effectiveMode ?? null;
    if (effectiveMode) {
      const availableModes = Array.isArray(record.modes?.availableModes)
        ? record.modes.availableModes
        : [];
      const modeSupported =
        Boolean(modeId) ||
        availableModes.length === 0 ||
        availableModes.some((m) => m.id === effectiveMode);
      if (modeSupported && record.modes?.currentModeId !== effectiveMode) {
        await this.setConfig({ sessionId: record.sessionId, modeId: effectiveMode });
      }
    }
    const effectiveModelId = modelId || this.pluginSettings?.defaultModelId || "";
    const modelIsFromGlobal = !modelId && Boolean(this.pluginSettings?.defaultModelId);
    if (effectiveModelId) {
      const availableModels = extractConfigOptionValues(record.configOptions, "model");
      const canFallbackModel = (modelFromDefaults || modelIsFromGlobal) && availableModels.length > 0;
      const modelSupported = availableModels.length === 0 || availableModels.includes(effectiveModelId);

      if (!modelSupported && (modelFromDefaults || modelIsFromGlobal)) {
        if (modelFromDefaults) await this._clearStaleProjectDefault(resolvedCwd, "modelId");
      } else {
        try {
          await this.setConfig({ sessionId: record.sessionId, configId: "model", value: effectiveModelId });
        } catch (err) {
          if (!canFallbackModel && !modelFromDefaults && !modelIsFromGlobal) {
            throw err;
          }
          if (modelFromDefaults) await this._clearStaleProjectDefault(resolvedCwd, "modelId");
        }
      }
    }
    const effectiveEffort = effort || this.pluginSettings?.defaultEffort || "";
    const effortIsFromGlobal = !effort && Boolean(this.pluginSettings?.defaultEffort);
    if (effectiveEffort) {
      const availableEfforts = extractConfigOptionValues(record.configOptions, "reasoning_effort");
      const effortSupported = availableEfforts.length === 0 || availableEfforts.includes(effectiveEffort);
      if (!effortSupported && (effortFromDefaults || effortIsFromGlobal)) {
        if (effortFromDefaults) await this._clearStaleProjectDefault(resolvedCwd, "effort");
      } else {
        try {
          await this.setConfig({
            sessionId: record.sessionId,
            configId: "reasoning_effort",
            value: effectiveEffort,
          });
        } catch (err) {
          if (!effortFromDefaults && !effortIsFromGlobal) {
            throw err;
          }
          if (effortFromDefaults) await this._clearStaleProjectDefault(resolvedCwd, "effort");
        }
      }
    }

    // 即使全局 Codex 配置开启了 service_tier=priority，插件仍按 defaultFastMode 设置决定是否关闭 Fast mode
    const effectiveFastMode =
      fastMode !== undefined ? fastMode === true : this.pluginSettings?.defaultFastMode === true;
    if (effectiveFastMode !== true && Array.isArray(record.configOptions)) {
      const fastOpt = record.configOptions.find(
        (opt) => opt.id === "fast-mode" || opt.category === "speed",
      );
      if (fastOpt && (fastOpt.currentValue === "on" || fastOpt.currentValue === true)) {
        const offValue = fastOpt.type === "boolean" ? false : "off";
        await this.setConfig({
          sessionId: record.sessionId,
          configId: fastOpt.id,
          value: offValue,
        });
      }
    }

    await this.savePersistedIndex();
    return this.getSessionSnapshot(record.sessionId);
  }

  /**
   * 列出当前内存与磁盘中的共享会话，并按需合并远端 Codex 线程列表。
   */
  async listSessions({ includeRemote = false } = {}) {
    await this.loadPersistedIndex();
    const currentAccountId = this.getCurrentAccountId();
    const currentEmail = this.authStatus?.email ?? null;
    let indexDirty = false;

    if (includeRemote) {
      try {
        const conn = await this.ensureConnected();
        const remote = await conn.agent.request(AGENT_METHODS.session_list, {});
        for (const item of remote?.sessions || []) {
          if (!item?.sessionId) continue;
          const prev = this.persistedIndex.get(item.sessionId);
          const ts = item.updatedAt ? Date.parse(item.updatedAt) : 0;
          if (!prev) {
            const meta = this._getRolloutMeta(item.sessionId);
            this.persistedIndex.set(item.sessionId, {
              sessionId: item.sessionId,
              title: item.title || item.sessionId,
              cwd: item.cwd || this.defaultCwd,
              createdBy: "user",
              createdAt: Number.isFinite(ts) ? ts : 0,
              updatedAt: Number.isFinite(ts) ? ts : 0,
              accountId: meta?.creatorAccountId || currentAccountId,
              accountEmail: meta?.creatorAccountId && meta.creatorAccountId !== currentAccountId ? null : currentEmail,
              rolloutPath: meta?.rolloutPath ?? null,
            });
            indexDirty = true;
          } else {
            if (!prev.title && item.title) prev.title = item.title;
            if (!prev.cwd && item.cwd) prev.cwd = item.cwd;
            if (!prev.accountId && currentAccountId) {
              prev.accountId = currentAccountId;
              if (currentEmail) prev.accountEmail = currentEmail;
              indexDirty = true;
            }
            if (Number.isFinite(ts) && ts > (prev.updatedAt || 0)) prev.updatedAt = ts;
          }
        }
      } catch {
        // 远端列表拉取失败时保留本地索引，不阻塞界面展示
      }
    }

    // 对历史遗留未标记 accountId 的索引条目，尽量从本地 rollout session_meta 回填归属账号
    for (const [id, item] of this.persistedIndex.entries()) {
      if (!item.accountId || !item.rolloutPath) {
        const meta = this._getRolloutMeta(id);
        if (meta) {
          if (!item.accountId && meta.creatorAccountId) {
            item.accountId = meta.creatorAccountId;
            indexDirty = true;
          }
          if (!item.rolloutPath && meta.rolloutPath) {
            item.rolloutPath = meta.rolloutPath;
            indexDirty = true;
          }
        }
      }
      const liveSession = this.sessions.get(id);
      if (liveSession) {
        if (!liveSession.accountId && item.accountId) liveSession.accountId = item.accountId;
        if (!liveSession.rolloutPath && item.rolloutPath) liveSession.rolloutPath = item.rolloutPath;
      }
    }
    if (indexDirty) {
      await this.savePersistedIndex();
    }

    const watchedSet = await this.getActiveWatchedSessionIds();
    const map = new Map();
    for (const [id, item] of this.persistedIndex.entries()) {
      const accountId = item.accountId ?? null;
      map.set(id, {
        sessionId: id,
        title: item.title || id,
        cwd: item.cwd || this.defaultCwd,
        createdBy: item.createdBy || "user",
        createdAt: item.createdAt || 0,
        updatedAt: item.updatedAt || 0,
        accountId,
        accountEmail: item.accountEmail ?? null,
        isOtherAccount: Boolean(currentAccountId && accountId && accountId !== currentAccountId),
        status: "idle",
        live: false,
        watchedByHost: watchedSet.has(id),
        currentModeId: item.currentModeId ?? null,
        currentModelId: item.currentModelId ?? null,
        pendingPermissionCount: 0,
        lastPromptPreview: item.lastPromptPreview || "",
        worktree: item.worktree ? structuredClone(item.worktree) : null,
        lastTurnId: item.lastTurnId ?? null,
      });
    }
    for (const [id, s] of this.sessions.entries()) {
      const accountId = s.accountId ?? null;
      map.set(id, {
        sessionId: id,
        title: s.title,
        cwd: s.cwd,
        createdBy: s.createdBy,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        accountId,
        accountEmail: s.accountEmail ?? null,
        isOtherAccount: Boolean(currentAccountId && accountId && accountId !== currentAccountId),
        status: s.status,
        live: s.live,
        watchedByHost: watchedSet.has(id),
        currentModeId: s.modes?.currentModeId ?? null,
        currentModelId: s.models?.currentModelId ?? null,
        pendingPermissionCount: s.pendingPermissions.length,
        lastPromptPreview: s.lastPromptPreview,
        worktree: s.worktree ? structuredClone(s.worktree) : null,
        lastTurnId: s.lastTurnId ?? null,
      });
    }

    const sessions = Array.from(map.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const currentAccountSessions = sessions.filter((s) => !s.isOtherAccount);
    const otherAccountCount = sessions.length - currentAccountSessions.length;
    this._reconcileActiveSessionForCurrentAccount();
    const resolvedActive =
      this.activeSessionId &&
      !map.get(this.activeSessionId)?.isOtherAccount
        ? this.activeSessionId
        : (currentAccountSessions[0]?.sessionId || null);

    return {
      activeSessionId: resolvedActive,
      currentAccountId,
      otherAccountCount,
      connected: Boolean(this.connection && !this.connection.signal.aborted),
      sessions,
      projectPrefs: structuredClone(this.projectPrefs),
    };
  }

  /**
   * 读取指定工作区记忆的默认配置（Windows 下盘符与大小写无关匹配）。
   */
  getProjectDefaults(cwd) {
    const map = this.projectPrefs?.projectDefaults || {};
    const target = normalizeWorkspacePath(cwd || this.defaultCwd).toLowerCase();
    const matchedKey = Object.keys(map).find(
      (k) => normalizeWorkspacePath(k).toLowerCase() === target,
    );
    return matchedKey ? { ...(map[matchedKey] || {}) } : {};
  }

  /**
   * 清理项目中因切号等原因失效的默认配置字段。
   */
  async _clearStaleProjectDefault(cwd, field) {
    const target = cwd ? normalizeWorkspacePath(cwd).toLowerCase() : "";
    const map = this.projectPrefs?.projectDefaults || {};
    const matchedKey = Object.keys(map).find(
      (k) => normalizeWorkspacePath(k).toLowerCase() === target,
    );
    const entry = matchedKey ? map[matchedKey] : null;
    if (!entry || !(field in entry)) return;
    delete entry[field];
    if (Object.keys(entry).length === 0) {
      delete map[matchedKey];
    }
    await this.saveProjectPrefs();
  }

  /**
   * 管理项目列表（添加、隐藏/移除、折叠记忆、记录项目默认配置）。
   */
  async manageProject({ action, cwd, sessionId, defaults } = {}) {
    await this.loadPersistedIndex();
    if (action === "archive_session" || action === "unarchive_session") {
      const targetId = String(sessionId || cwd || "").trim();
      if (!targetId) throw new Error("必须提供会话 ID");
      const cur = Array.isArray(this.projectPrefs.archivedSessions)
        ? this.projectPrefs.archivedSessions
        : [];
      if (action === "archive_session") {
        this.projectPrefs.archivedSessions = Array.from(new Set([...cur, targetId]));
      } else {
        this.projectPrefs.archivedSessions = cur.filter((id) => id !== targetId);
      }
      await this.saveProjectPrefs();
      return structuredClone(this.projectPrefs);
    }
    const normalized = cwd ? normalizeWorkspacePath(cwd) : "";
    if (!normalized) {
      throw new Error("必须提供项目目录 cwd");
    }

    const eq = (a, b) => a.toLowerCase() === b.toLowerCase();

    if (action === "add") {
      this.projectPrefs.hiddenProjects = this.projectPrefs.hiddenProjects.filter((p) => !eq(p, normalized));
      if (!this.projectPrefs.pinnedProjects.some((p) => eq(p, normalized))) {
        this.projectPrefs.pinnedProjects.push(normalized);
      }
    } else if (action === "remove") {
      this.projectPrefs.pinnedProjects = this.projectPrefs.pinnedProjects.filter((p) => !eq(p, normalized));
      if (!this.projectPrefs.hiddenProjects.some((p) => eq(p, normalized))) {
        this.projectPrefs.hiddenProjects.push(normalized);
      }
    } else if (action === "toggle_collapse") {
      const exists = this.projectPrefs.collapsedProjects.some((p) => eq(p, normalized));
      if (exists) {
        this.projectPrefs.collapsedProjects = this.projectPrefs.collapsedProjects.filter(
          (p) => !eq(p, normalized),
        );
      } else {
        this.projectPrefs.collapsedProjects.push(normalized);
      }
    } else if (action === "unhide") {
      this.projectPrefs.hiddenProjects = this.projectPrefs.hiddenProjects.filter((p) => !eq(p, normalized));
    } else if (action === "clear_defaults") {
      const map = this.projectPrefs.projectDefaults || {};
      for (const k of Object.keys(map)) {
        if (eq(normalizeWorkspacePath(k), normalized)) {
          delete map[k];
        }
      }
    } else if (action === "set_defaults" && defaults && typeof defaults === "object") {
      this.projectPrefs.projectDefaults[normalized] = {
        ...(this.projectPrefs.projectDefaults[normalized] || {}),
        ...defaults,
      };
    }

    await this.saveProjectPrefs();
    return structuredClone(this.projectPrefs);
  }

  _resolveTargetWorkspaceDir(sessionId, explicitCwd) {
    const live = sessionId ? this.sessions.get(sessionId) : null;
    const persisted = sessionId ? this.persistedIndex.get(sessionId) : null;
    return (
      explicitCwd ||
      live?.worktree?.worktreePath ||
      live?.cwd ||
      persisted?.worktree?.worktreePath ||
      persisted?.cwd ||
      this.defaultCwd
    );
  }

  /**
   * 枚举当前会话工作区内的文件供 UI `@` 模糊搜索引用（优先 git ls-files，非 Git 回退受限遍历）。
   */
  async listWorkspaceFiles({ sessionId, cwd, query = "", limit = 60 } = {}) {
    await this.loadPersistedIndex();
    const rootDir = this._resolveTargetWorkspaceDir(sessionId, cwd);
    if (!rootDir || !fs.existsSync(rootDir)) return { rootDir: rootDir || "", files: [] };
    const absRoot = path.resolve(rootDir);
    const maxItems = Math.max(1, Math.min(120, Number(limit) || 60));
    let relPaths = [];

    try {
      const out = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], {
        cwd: absRoot,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        timeout: 4000,
        maxBuffer: 8 * 1024 * 1024,
      });
      relPaths = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    } catch {
      const skip = new Set([".git", "node_modules", "dist", ".data", "Intermediate", "Saved", "Binaries", ".next", "target"]);
      const stack = [""];
      while (stack.length > 0 && relPaths.length < 1500) {
        const rel = stack.pop();
        const dir = rel ? path.join(absRoot, rel) : absRoot;
        let entries = [];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const ent of entries) {
          if (skip.has(ent.name)) continue;
          const nextRel = rel ? `${rel}/${ent.name}` : ent.name;
          if (ent.isDirectory()) stack.push(nextRel);
          else if (ent.isFile()) relPaths.push(nextRel);
          if (relPaths.length >= 1500) break;
        }
      }
    }

    const q = String(query || "").trim().toLowerCase().replace(/\\/g, "/");
    const matched = [];
    for (const rel of relPaths) {
      const norm = rel.replace(/\\/g, "/");
      const lower = norm.toLowerCase();
      if (q && !lower.includes(q)) continue;
      const base = path.posix.basename(lower);
      const score = !q ? 0 : base === q ? 0 : base.startsWith(q) ? 1 : lower.includes(`/${q}`) ? 2 : 3;
      matched.push({ rel: norm, name: path.posix.basename(norm), score });
    }
    matched.sort((a, b) => a.score - b.score || a.rel.length - b.rel.length || a.rel.localeCompare(b.rel));
    return {
      rootDir: absRoot,
      files: matched.slice(0, maxItems).map(({ rel, name }) => ({
        name,
        relPath: rel,
        path: path.join(absRoot, rel),
      })),
    };
  }

  /**
   * 只读查看当前会话工作区或隔离 Worktree 的 Git 改动汇总与单文件 diff。
   */
  async getWorkspaceChanges({ sessionId, cwd, file } = {}) {
    await this.loadPersistedIndex();
    const rootDir = this._resolveTargetWorkspaceDir(sessionId, cwd);
    if (!rootDir || !fs.existsSync(rootDir)) {
      return { isGitRepo: false, rootDir: rootDir || "", files: [], diff: "" };
    }
    const absRoot = path.resolve(rootDir);
    const runGit = (args) =>
      execFileSync("git", args, {
        cwd: absRoot,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        timeout: 6000,
        maxBuffer: 8 * 1024 * 1024,
      });

    let branch = "";
    try {
      branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    } catch {
      return { isGitRepo: false, rootDir: absRoot, files: [], diff: "" };
    }

    if (file) {
      const cleanRel = String(file).replace(/\\/g, "/").trim();
      const targetAbs = path.resolve(absRoot, cleanRel);
      if (!isSubPathOf(targetAbs, absRoot)) {
        throw new Error("无权读取工作区之外的文件差异");
      }
      let diffText = "";
      try {
        diffText = runGit(["diff", "HEAD", "--", cleanRel]);
      } catch {
        diffText = "";
      }
      if (!diffText.trim()) {
        try {
          diffText = runGit(["diff", "--", cleanRel]);
        } catch {
          diffText = "";
        }
      }
      if (!diffText.trim() && fs.existsSync(targetAbs)) {
        const stat = fs.statSync(targetAbs);
        if (stat.isFile() && stat.size <= 256 * 1024) {
          const preview = fs.readFileSync(targetAbs, "utf-8").split(/\r?\n/).slice(0, 160);
          diffText = preview.map((l) => `+${l}`).join("\n");
        }
      }
      if (diffText.length > 24000) {
        diffText = `${diffText.slice(0, 24000)}\n... [diff 已截断，可在编辑器查看完整文件]`;
      }
      return { isGitRepo: true, rootDir: absRoot, branch, file: cleanRel, diff: diffText };
    }

    const statusOut = runGit(["status", "--short", "-uall"]);
    const numstatMap = new Map();
    const parseNumstat = (raw) => {
      for (const line of String(raw || "").split(/\r?\n/)) {
        const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
        if (!m) continue;
        const key = m[3].replace(/\\/g, "/");
        const prev = numstatMap.get(key) || { added: 0, removed: 0 };
        prev.added += m[1] === "-" ? 0 : Number(m[1]);
        prev.removed += m[2] === "-" ? 0 : Number(m[2]);
        numstatMap.set(key, prev);
      }
    };
    try {
      parseNumstat(runGit(["diff", "--numstat", "HEAD"]));
    } catch {
      try {
        parseNumstat(runGit(["diff", "--numstat"]));
      } catch {
        // 新仓库尚无 HEAD 时跳过
      }
    }

    const files = [];
    for (const line of statusOut.split(/\r?\n/)) {
      if (!line.trim() || line.length < 4) continue;
      const code = line.slice(0, 2).trim() || "M";
      let rel = line.slice(3).trim();
      const arrowIdx = rel.indexOf(" -> ");
      if (arrowIdx >= 0) rel = rel.slice(arrowIdx + 4);
      rel = rel.replace(/^"(.*)"$/, "$1").replace(/\\/g, "/");
      const st = numstatMap.get(rel) || { added: 0, removed: 0 };
      files.push({
        status: code,
        path: rel,
        absPath: path.join(absRoot, rel),
        added: st.added,
        removed: st.removed,
      });
    }
    return { isGitRepo: true, rootDir: absRoot, branch, files: files.slice(0, 120) };
  }

  /**
   * 获取单个会话的完整快照（供模型查看或 UI 轮询渲染）。
   */
  async getSessionSnapshot(sessionId, { maxTimelineItems = 120, hydrate = false } = {}) {
    await this.loadPersistedIndex();
    const targetId = sessionId || this.activeSessionId;
    if (!targetId) {
      return null;
    }
    const owner = this._resolveBridgeForSession(targetId);
    if (owner !== this) {
      return owner.getSessionSnapshot(targetId, { maxTimelineItems, hydrate });
    }
    const currentAccountId = this.getCurrentAccountId();
    let session = this.sessions.get(targetId);
    const persisted = this.persistedIndex.get(targetId);
    const rolloutMeta = (!session?.accountId || !session?.rolloutPath) ? this._getRolloutMeta(targetId) : null;
    const effectiveAccountId =
      session?.accountId ?? persisted?.accountId ?? rolloutMeta?.creatorAccountId ?? null;
    const effectiveRolloutPath =
      session?.rolloutPath ?? persisted?.rolloutPath ?? rolloutMeta?.rolloutPath ?? null;
    const isOtherAccount = Boolean(
      currentAccountId && effectiveAccountId && effectiveAccountId !== currentAccountId,
    );

    if (!session && hydrate && persisted && !isOtherAccount) {
      try {
        session = await this.ensureLiveSession(targetId);
      } catch {
        // 加载失败时退回展示元数据与本地 rollout 预览
      }
    }
    if (!session) {
      if (!persisted) return null;
      const rolloutCtx = effectiveRolloutPath
        ? extractRolloutHandoverContext(effectiveRolloutPath)
        : null;
      const previewTimeline = rolloutCtx?.previewTimeline?.slice(-maxTimelineItems) || [];
      if (previewTimeline.length === 0 && persisted.lastPromptPreview) {
        previewTimeline.push({
          id: "persisted_prompt",
          kind: "user",
          author: persisted.createdBy || "user",
          text: persisted.lastPromptPreview,
          createdAt: persisted.createdAt || 0,
          updatedAt: persisted.updatedAt || 0,
        });
      }
      if (previewTimeline.length <= 1 && persisted.lastTurnSummary?.assistantText) {
        previewTimeline.push({
          id: "persisted_reply",
          kind: "assistant",
          text: persisted.lastTurnSummary.assistantText,
          streaming: false,
          createdAt: persisted.updatedAt || 0,
          updatedAt: persisted.updatedAt || 0,
        });
      }
      return {
        sessionId: targetId,
        title: persisted.title || targetId,
        cwd: persisted.cwd || this.defaultCwd,
        createdBy: persisted.createdBy || "user",
        createdAt: persisted.createdAt || 0,
        updatedAt: persisted.updatedAt || 0,
        accountId: effectiveAccountId,
        accountEmail: persisted.accountEmail ?? null,
        isOtherAccount,
        rolloutPath: effectiveRolloutPath,
        live: false,
        status: rolloutCtx?.lastError ? "error" : "idle",
        eventSeq: persisted.eventSeq ?? 0,
        requestedMode: persisted.requestedMode ?? persisted.currentModeId ?? null,
        effectiveMode: persisted.currentModeId ?? null,
        modes: { currentModeId: persisted.currentModeId ?? null, availableModes: [] },
        models: { currentModelId: persisted.currentModelId ?? null, availableModels: [] },
        configOptions: this._buildFallbackConfigOptions(persisted, isOtherAccount),
        timeline: previewTimeline,
        pendingPermissions: [],
        lastStopReason: null,
        lastError: rolloutCtx?.lastError || null,
        usage: null,
        worktree: persisted.worktree ? structuredClone(persisted.worktree) : null,
        lastTurnId: persisted.lastTurnId ?? null,
        lastTurnSummary: persisted.lastTurnSummary ? structuredClone(persisted.lastTurnSummary) : null,
      };
    }

    let timeline =
      session.timeline.length > maxTimelineItems
        ? session.timeline.slice(-maxTimelineItems)
        : session.timeline;
    let rolloutError = null;
    if ((timeline.length === 0 || (!session.live && !session.lastError)) && effectiveRolloutPath) {
      const rolloutCtx = extractRolloutHandoverContext(effectiveRolloutPath);
      if (timeline.length === 0 && rolloutCtx?.previewTimeline?.length) {
        timeline = rolloutCtx.previewTimeline.slice(-maxTimelineItems);
      }
      if (!session.lastError && rolloutCtx?.lastError) {
        rolloutError = rolloutCtx.lastError;
      }
    }

    const watchedSet = await this.getActiveWatchedSessionIds();
    const pendingPermissions = structuredClone(session.pendingPermissions || []).map((p) => {
      if (!this.dataDir || !p?.permissionId) return p;
      const markerPath = path.join(
        this.dataDir,
        "watches",
        `delegated_${toSafeEventFileName(p.permissionId)}`,
      );
      let delegatedByHost = false;
      try {
        delegatedByHost = fs.existsSync(markerPath);
      } catch {
        delegatedByHost = false;
      }
      return delegatedByHost ? { ...p, delegatedByHost: true } : p;
    });
    const effectiveError = session.lastError || rolloutError || null;
    const effectiveStatus =
      !session.live && session.status === "idle" && effectiveError ? "error" : session.status;
    return {
      sessionId: session.sessionId,
      title: session.title,
      cwd: session.cwd,
      createdBy: session.createdBy,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      accountId: effectiveAccountId,
      accountEmail: session.accountEmail ?? persisted?.accountEmail ?? null,
      isOtherAccount,
      rolloutPath: effectiveRolloutPath,
      live: session.live,
      subagents: structuredClone(session.subagents || []),
      watchedByHost: watchedSet.has(session.sessionId),
      status: effectiveStatus,
      eventSeq: session.eventSeq,
      requestedMode: session.requestedMode ?? session.modes?.currentModeId ?? null,
      effectiveMode: session.modes?.currentModeId ?? null,
      modes: structuredClone(session.modes),
      models: structuredClone(session.models),
      configOptions: this._buildFallbackConfigOptions(session, isOtherAccount),
      availableCommands: structuredClone(session.availableCommands || []),
      timeline: structuredClone(timeline),
      pendingPermissions,
      lastStopReason: session.lastStopReason,
      lastError: effectiveError,
      usage: session.usage ? structuredClone(session.usage) : null,
      worktree: session.worktree ? structuredClone(session.worktree) : null,
      lastTurnId: session.lastTurnId ?? null,
      lastTurnSummary: session.lastTurnSummary ? structuredClone(session.lastTurnSummary) : null,
    };
  }

  /**
   * 从指定会话的内存时间线与本地 rollout 文件提取完整交接上下文，供 Antigravity 主导跨账号续跑或故障接力。
   */
  async prepareHandover({ sessionId, mode = "compact" } = {}) {
    await this.loadPersistedIndex();
    const targetId = sessionId || this.activeSessionId;
    if (!targetId) {
      throw new Error("未指定需要交接的会话 ID");
    }
    const snap = await this.getSessionSnapshot(targetId, { maxTimelineItems: 200, hydrate: false });
    if (!snap) {
      throw new Error(`未找到会话: ${targetId}`);
    }

    const rolloutPath = snap.rolloutPath || this._getRolloutMeta(targetId)?.rolloutPath || null;
    const rolloutCtx = rolloutPath ? extractRolloutHandoverContext(rolloutPath) : null;

    const timelineUsers = (snap.timeline || [])
      .filter((i) => i.kind === "user" && (!i.steering || i.deliveryStatus === "delivered") &&
        typeof i.text === "string" && i.text.trim())
      .map((i) => i.text.trim());
    const timelineAssistants = (snap.timeline || [])
      .filter((i) => i.kind === "assistant" && typeof i.text === "string" && i.text.trim())
      .map((i) => i.text.trim());

    const originalGoals = rolloutCtx?.userPrompts?.length ? rolloutCtx.userPrompts : timelineUsers;

    const assistantUpdates =
      rolloutCtx?.assistantMessages?.length > 0
        ? rolloutCtx.assistantMessages
        : timelineAssistants.length > 0
          ? timelineAssistants
          : snap.lastTurnSummary?.assistantText
            ? [snap.lastTurnSummary.assistantText]
            : [];

    const modifiedFilesSet = new Set(snap.lastTurnSummary?.modifiedFiles || []);
    for (const f of rolloutCtx?.modifiedFiles || []) modifiedFilesSet.add(f);
    for (const item of snap.timeline || []) {
      if (item.kind !== "tool_call") continue;
      for (const c of item.content || []) {
        if (c?.type === "diff" && c.path) modifiedFilesSet.add(c.path);
      }
      if (item.toolKind === "edit" || item.toolKind === "delete" || item.toolKind === "move") {
        for (const loc of item.locations || []) {
          if (loc?.path) modifiedFilesSet.add(loc.path);
        }
      }
    }
    const modifiedFiles = Array.from(modifiedFilesSet);
    const commandCount =
      rolloutCtx?.commandsRun?.length || snap.lastTurnSummary?.commandsRun?.length || 0;
    const lastError = snap.lastError || rolloutCtx?.lastError || null;

    const availableModels = extractConfigOptionValues(this.cachedConfigOptions, "model");
    const prevModelId = snap.models?.currentModelId || null;
    const modelStillSupported =
      !prevModelId || availableModels.length === 0 || availableModels.includes(prevModelId);
    const recommendedModelId = modelStillSupported
      ? prevModelId
      : (this.pluginSettings?.defaultModelId &&
          availableModels.includes(this.pluginSettings.defaultModelId)
          ? this.pluginSettings.defaultModelId
          : availableModels[0] || null);

    // 精简模式在拼接冗余历史和账号元数据前返回。
    if (mode === "compact") {
      // 有本轮归属时隔离旧回合的验收结论和历史报错，避免把旧成功误报为新任务已完成。
      const latest = snap.timeline.filter((i) => snap.lastTurnId && i.turnId === snap.lastTurnId);
      if (latest.length) {
        const summary = snap.lastTurnSummary ?? buildTurnSummary({ timeline: latest });
        return compactHandover({ ...snap, timeline: latest }, originalGoals, [summary.assistantText],
          summary.modifiedFiles || [], snap.lastError, recommendedModelId);
      }
      return compactHandover(snap, originalGoals, timelineAssistants.length ? timelineAssistants : assistantUpdates,
        modifiedFiles, lastError, recommendedModelId);
    }
    const boundedGoals =
      originalGoals.length <= 5
        ? originalGoals
        : [...originalGoals.slice(0, 2), ...originalGoals.slice(-3)];
    const recentSlice = assistantUpdates.slice(-6);
    const recentProgress = recentSlice
      .map((txt, idx) => {
        const limit = idx === recentSlice.length - 1 ? 1200 : 400;
        return `${idx + 1}. ${txt.slice(0, limit)}`;
      })
      .join("\n\n");

    const lines = [
      `[Codex 跨账号/断点接力交接包]`,
      `- 原会话：${snap.title} (${snap.sessionId})`,
      `- 工作区：${snap.cwd}`,
      snap.worktree?.branch
        ? `- 隔离 Worktree：${snap.worktree.branch}（${snap.worktree.worktreePath}）`
        : null,
      `- 原账号：${snap.accountEmail || snap.accountId || "未知"}${snap.isOtherAccount ? "（与当前账号不同）" : ""}`,
      `- 当前活跃账号：${this.authStatus?.label || this.getCurrentAccountId() || "未知"}`,
      prevModelId
        ? `- 原模型：${prevModelId}${!modelStillSupported && recommendedModelId ? `（当前账号不可用，建议改用 ${recommendedModelId}）` : ""}`
        : null,
      lastError ? `- 中断/报错原因：${lastError}` : null,
      boundedGoals.length > 0
        ? `\n### 原始任务目标\n${boundedGoals.map((g, i) => `${i + 1}. ${g.slice(0, 1500)}`).join("\n\n")}`
        : null,
      recentProgress ? `\n### 近期执行进度与阶段结论\n${recentProgress}` : null,
      modifiedFiles.length > 0
        ? `\n### 涉及改动文件 (${modifiedFiles.length})\n${modifiedFiles.map((f) => `- ${f}`).join("\n")}`
        : commandCount > 0
          ? `\n### 执行记录\n共执行了 ${commandCount} 次命令。`
          : null,
    ]
      .filter(Boolean)
      .join("\n");

    return {
      sessionId: snap.sessionId,
      title: snap.title,
      cwd: snap.cwd,
      worktree: snap.worktree || null,
      sourceAccountId: snap.accountId ?? null,
      sourceAccountEmail: snap.accountEmail ?? null,
      currentAccountId: this.getCurrentAccountId(),
      currentAccountLabel: this.authStatus?.label ?? null,
      isOtherAccount: snap.isOtherAccount,
      previousModelId: prevModelId,
      modelStillSupported,
      recommendedModelId,
      lastError,
      originalGoals,
      recentAssistantUpdates: assistantUpdates.slice(-6),
      modifiedFiles,
      commandCount,
      rolloutPath,
      handoverText: lines,
    };
  }

  /**
   * 向指定会话发送指令。当 wait=true 时会等待回合结束，但一旦遇到待审批请求或超时会提前返回，避免死锁。
   */
  async sendPrompt({ sessionId, prompt, images = [], mentions = [], author = "user", wait = true, timeoutMs = 120000, expectedTurnId, intent, notifyConversationId }) {
    const owner = this._resolveBridgeForSession(sessionId);
    if (owner !== this) {
      return owner.sendPrompt({ sessionId, prompt, images, mentions, author, wait, timeoutMs, expectedTurnId, intent, notifyConversationId });
    }
    const cleanImages = normalizeImageAttachments(images);
    const hasText = Boolean(prompt && String(prompt).trim());
    if (!hasText && cleanImages.length === 0 && (!Array.isArray(mentions) || mentions.length === 0)) {
      throw new Error("prompt、图片或文件引用不能同时为空");
    }
    await this.loadPersistedIndex();
    await this._ensureFreshConnectionForAuthChange();
    const conn = await this.ensureConnected();
    const session = await this.ensureLiveSession(sessionId);
    if (notifyConversationId) {
      session.notifyConversationId = notifyConversationId;
    }
    const baseCwd = session.worktree?.worktreePath || session.cwd || this.defaultCwd;
    const cleanMentions = normalizeFileMentions(mentions, baseCwd);
    this.activeSessionId = session.sessionId;

    // 将当前回合固定到第二次异步检查，避免引导落入下一回合。
    if (!session.activeTurn && (intent === "steer_only" || expectedTurnId)) {
      return { sessionId, turnId: expectedTurnId ?? null, status: "turn_already_finished", steered: false };
    }
    if (session.activeTurn) {
      return this.steerSession({ sessionId, prompt, images: cleanImages, mentions: cleanMentions, author,
        expectedTurnId: expectedTurnId ?? session.activeTurn?.turnId });
    }

    this._finalizeStreaming(session);
    const turnId = `turn_${Date.now()}_${++this.turnSeq}`;
    const startedAt = Date.now();
    const displayText = hasText
      ? String(prompt)
      : cleanImages.length > 0
        ? `（附带 ${cleanImages.length} 张图片）`
        : `（引用 ${cleanMentions.length} 个文件）`;
    session.lastError = null;
    session.lastStopReason = null;
    session.lastTurnId = turnId;
    session.lastTurnSummary = null;
    session.status = "running";
    session.updatedAt = startedAt;
    session.lastPromptPreview = displayText.trim().slice(0, 120);
    session.timeline.push({
      id: `item_${++this.itemSeq}`,
      turnId,
      eventSeq: session.eventSeq + 1,
      kind: "user",
      author,
      text: displayText,
      ...(cleanMentions.length > 0
        ? { mentions: cleanMentions.map(({ name, path: p, relPath }) => ({ name, path: p, relPath })) }
        : {}),
      ...(cleanImages.length > 0
        ? {
            images: cleanImages.map((img) => ({
              name: img.name,
              dataUrl: `data:${img.mimeType};base64,${img.data}`,
            })),
          }
        : {}),
      createdAt: startedAt,
      updatedAt: startedAt,
    });
    const turnStartIndex = session.timeline.length;

    // 先落盘 running 状态再发 ACP 请求，保证事件顺序严格不反转
    // 先占用回合，防止落盘期间第二个派发请求创建并发回合。
    session.activeTurn = { turnId, startedAt, turnStartIndex, starting: true };
    await this._writeTurnEvent(session, "running", { turnId, startedAt, summary: null });
    if (session.activeTurn?.turnId !== turnId) throw new Error("回合启动期间连接已关闭");

    const turnPromise = conn.agent
      .request(AGENT_METHODS.session_prompt, {
        sessionId: session.sessionId,
        prompt: buildPromptBlocks(prompt, cleanImages, cleanMentions),
      })
      .then((resp) => {
        // 断线或删除后的迟到回调不能覆盖新回合或重新创建旧事件文件。
        if (session.activeTurn?.turnId !== turnId) return resp;
        this._finalizeStreaming(session);
        const summary = buildTurnSummary(session, turnStartIndex);
        session.lastTurnSummary = summary;
        session.lastStopReason = resp?.stopReason ?? "end_turn";
        this._cancelPendingPermissions(session);
        session.status = "idle";
        session.updatedAt = Date.now();
        session.activeTurn = null;
        this._emitSessionEvent(session.sessionId, { type: "turn_done", response: resp });
        void this._writeTurnEvent(
          session,
          "completed",
          { turnId, startedAt, stopReason: session.lastStopReason, summary },
        );
        this.savePersistedIndex();
        // 回合结束后后台静默刷新最新额度
        this.rateLimitsFetchedAt = 0;
        this.refreshRateLimitsInBackground({ forceRefresh: true });
        return resp;
      })
      .catch((err) => {
        if (session.activeTurn?.turnId !== turnId) throw err;
        this._finalizeStreaming(session);
        const summary = buildTurnSummary(session, turnStartIndex);
        session.lastTurnSummary = summary;
        this._cancelPendingPermissions(session);
        session.lastError = err?.message || String(err);
        session.status = "error";
        session.updatedAt = Date.now();
        session.activeTurn = null;
        this._emitSessionEvent(session.sessionId, { type: "turn_error", error: err });
        void this._writeTurnEvent(session, "error", {
          turnId,
          startedAt,
          error: session.lastError,
          summary,
        });
        this.savePersistedIndex();
        throw err;
      });

    session.activeTurn = {
      turnId,
      startedAt,
      turnStartIndex,
      promise: turnPromise,
    };

    if (!wait) {
      // 防止未等待时 unhandledRejection 崩溃进程
      turnPromise.catch(() => {});
      await this.savePersistedIndex();
      return {
        sessionId: session.sessionId,
        turnId,
        status: session.status,
        started: true,
        requestedMode: session.requestedMode ?? null,
        effectiveMode: session.modes?.currentModeId ?? null,
        eventFile: this.getTurnEventFilePath(session.sessionId),
        worktree: session.worktree ? structuredClone(session.worktree) : null,
      };
    }

    // 等待模式：在“回合结束 / 权限审批到达 / 超时”之间竞态返回
    const outcome = await this._awaitTurnOrInterrupt(session, turnPromise, timeoutMs);
    const snapshot = await this.getSessionSnapshot(session.sessionId);
    const turnSummary = buildTurnSummary(session, turnStartIndex, turnId);
    const turnItems = session.timeline.filter((i) => i.turnId === turnId);

    return {
      sessionId: session.sessionId,
      turnId,
      outcome: outcome.kind,
      requestedMode: snapshot.requestedMode,
      effectiveMode: snapshot.effectiveMode,
      status: snapshot.status,
      stopReason: snapshot.lastStopReason,
      assistantText: turnSummary.assistantText,
      turnSummary,
      worktree: snapshot.worktree || null,
      pendingPermissions: snapshot.pendingPermissions,
      recentItems: turnItems.slice(-20),
    };
  }

  async _awaitTurnOrInterrupt(session, turnPromise, timeoutMs) {
    let timer = null;
    let unsubscribe = null;
    try {
      return await new Promise((resolve, reject) => {
        unsubscribe = this._subscribeSession(session.sessionId, (evt) => {
          if (evt.type === "permission") {
            resolve({ kind: "waiting_permission" });
          } else if (evt.type === "disconnected") {
            reject(new Error(evt.reason || "Codex 连接中断"));
          }
        });

        turnPromise
          .then(() => resolve({ kind: "completed" }))
          .catch((err) => reject(err));

        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            resolve({ kind: "timeout" });
          }, timeoutMs);
        }
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (unsubscribe) unsubscribe();
    }
  }

  /**
   * 在回合运行中途发送插话引导。
   */
  async steerSession({ sessionId, prompt, images = [], mentions = [], author = "user", expectedTurnId, strictIdle = false }) {
    const owner = this._resolveBridgeForSession(sessionId);
    if (owner !== this) {
      return owner.steerSession({ sessionId, prompt, images, mentions, author, expectedTurnId, strictIdle });
    }
    const cleanImages = normalizeImageAttachments(images);
    const hasText = Boolean(prompt && String(prompt).trim());
    if (!hasText && cleanImages.length === 0 && (!Array.isArray(mentions) || mentions.length === 0)) {
      throw new Error("插话内容、图片或文件引用不能同时为空");
    }
    const conn = await this.ensureConnected();
    const session = await this.ensureLiveSession(sessionId);
    const baseCwd = session.worktree?.worktreePath || session.cwd || this.defaultCwd;
    const cleanMentions = normalizeFileMentions(mentions, baseCwd);
    const displayText = hasText
      ? String(prompt)
      : cleanImages.length > 0
        ? `（附带 ${cleanImages.length} 张图片）`
        : `（引用 ${cleanMentions.length} 个文件）`;
    const turnId = session.activeTurn?.turnId;
    if (!turnId || (expectedTurnId && turnId !== expectedTurnId)) {
      return { sessionId, turnId: expectedTurnId ?? null, steered: false, status: "turn_already_finished" };
    }
    if (session.activeTurn.starting) throw new Error("回合正在启动，请稍后再引导");
    const item = {
      id: `item_${++this.itemSeq}`,
      turnId,
      eventSeq: ++session.eventSeq,
      deliveryStatus: "pending",
      kind: "user",
      author,
      steering: true,
      text: displayText,
      ...(cleanMentions.length > 0
        ? { mentions: cleanMentions.map(({ name, path: p, relPath }) => ({ name, path: p, relPath })) }
        : {}),
      ...(cleanImages.length > 0
        ? {
            images: cleanImages.map((img) => ({
              name: img.name,
              dataUrl: `data:${img.mimeType};base64,${img.data}`,
            })),
          }
        : {}),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    session.timeline.push(item);
    try {
      const reply = await conn.agent.request("_session/steering", {
        sessionId, prompt: buildPromptBlocks(prompt, cleanImages, cleanMentions),
        ...(strictIdle && { _meta: { steering: { idleBehavior: "promptRequired" } } }),
      });
      if (reply?.outcome === "promptRequired") {
        item.deliveryStatus = "failed";
        return { sessionId, turnId, steered: false, status: "turn_already_finished" };
      }
      item.deliveryStatus = "delivered";
      return { sessionId, turnId, steered: true, status: session.status };
    } catch (err) {
      item.deliveryStatus = "failed";
      throw err;
    } finally {
      item.updatedAt = session.updatedAt = Date.now();
      item.eventSeq = ++session.eventSeq;
    }
  }

  /**
   * 取消指定会话正在运行的回合。
   */
  async cancelTurn(sessionId) {
    const owner = this._resolveBridgeForSession(sessionId);
    if (owner !== this) {
      return owner.cancelTurn(sessionId);
    }
    const conn = await this.ensureConnected();
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`未找到会话: ${sessionId}`);
    }
    // 有些适配器会等待权限回调完成后才返回取消结果，不能让两端互相等待。
    const turn = session.activeTurn;
    if (turn) {
      turn.cancelling = true;
      this._cancelPendingPermissions(session);
      session.status = "running";
      void this._writeTurnEvent(session, "running");
    }
    try {
      await conn.agent.notify(AGENT_METHODS.session_cancel, { sessionId: session.sessionId });
    } catch (err) {
      if (turn) turn.cancelling = false;
      throw err;
    }
    return { sessionId: session.sessionId, cancelled: true };
  }

  /**
   * 调整会话的模式或配置项（如模型、推理强度、审批模式）。
   */
  async setConfig({ sessionId, modeId, configId, value }) {
    const owner = this._resolveBridgeForSession(sessionId);
    if (owner !== this) {
      return owner.setConfig({ sessionId, modeId, configId, value });
    }
    const conn = await this.ensureConnected();
    const session = await this.ensureLiveSession(sessionId);

    if (modeId) {
      await conn.agent.request(AGENT_METHODS.session_set_mode, {
        sessionId: session.sessionId,
        modeId,
      });
      if (!session.modes) session.modes = { currentModeId: null, availableModes: [] };
      session.modes.currentModeId = modeId;
      session.requestedMode = modeId;
      this._syncConfigOptionFromMode(session, modeId);
    }

    if (configId && value !== undefined) {
      const resp = await conn.agent.request(AGENT_METHODS.session_set_config_option, {
        sessionId: session.sessionId,
        configId,
        value,
      });
      if (Array.isArray(resp?.configOptions)) {
        session.configOptions = structuredClone(resp.configOptions);
        this._syncModeModelFromConfigOptions(session);
      }
    }

    session.updatedAt = Date.now();
    await this.savePersistedIndex();
    return this.getSessionSnapshot(session.sessionId);
  }

  /**
   * 重命名会话并同步写回 Codex 持久化标题。
   */
  async renameSession({ sessionId, title }) {
    const cleanTitle = String(title || "").trim();
    if (!cleanTitle) {
      throw new Error("标题不能为空");
    }
    const persisted = this.persistedIndex.get(sessionId);
    const session = this.sessions.get(sessionId);
    const isOtherAccount = this._isSessionOtherAccount(session || persisted);
    if (!isOtherAccount) {
      const conn = await this.ensureConnected();
      try {
        await conn.agent.request("_session/rename", { sessionId, title: cleanTitle });
      } catch {
        try {
          await conn.agent.request("session/set_title", { sessionId, title: cleanTitle });
        } catch {
          if (!persisted && !session) {
            throw new Error(`未找到会话: ${sessionId}`);
          }
        }
      }
    }
    if (session) {
      session.title = cleanTitle;
      session.updatedAt = Date.now();
    }
    if (persisted) {
      persisted.title = cleanTitle;
      persisted.updatedAt = Date.now();
    }
    await this.savePersistedIndex();
    return { sessionId, title: cleanTitle };
  }

  /**
   * 从现有会话分叉出新分支会话。
   */
  async forkSession({ sessionId, cwd, title, worktree, mcpServers = [] } = {}) {
    const conn = await this.ensureConnected();
    const base = await this.ensureLiveSession(sessionId);
    const targetCwd = path.resolve(cwd || base.cwd || this.defaultCwd);
    const resp = await conn.agent.request("session/fork", {
      sessionId: base.sessionId,
      cwd: targetCwd,
      mcpServers,
    });
    if (mcpServers.length) this.sessionServers.set(resp.sessionId, mcpServers);
    const record = this._createSessionRecord({
      sessionId: resp.sessionId,
      cwd: targetCwd,
      worktree,
      title: title || `${base.title} (分支)`,
      createdBy: base.createdBy || "user",
      modes: resp.modes,
      models: resp.models,
      configOptions: resp.configOptions,
    });
    record.timeline = structuredClone(base.timeline || []);
    this._syncModeModelFromConfigOptions(record);
    await this.savePersistedIndex();
    return this.getSessionSnapshot(record.sessionId);
  }

  /**
   * 关闭并彻底删除会话记录。
   */
  async deleteSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (this.connection && !this.connection.signal.aborted) {
      try {
        await this.connection.agent.request(AGENT_METHODS.session_delete, { sessionId });
      } catch {
        if (session?.live) {
          try {
            await this.connection.agent.request(AGENT_METHODS.session_close, { sessionId });
          } catch {
            // 忽略关闭失败，确保本地清理
          }
        }
      }
    }
    if (session) {
      this._cancelPendingPermissions(session);
      session.activeTurn = null;
    }
    this.sessions.delete(sessionId);
    this.persistedIndex.delete(sessionId);
    if (this.dataDir) {
      const evPath = this.getTurnEventFilePath(sessionId);
      if (evPath) void fsp.unlink(evPath).catch(() => {});
    }
    if (this.activeSessionId === sessionId) {
      const next = Array.from(this.sessions.keys())[0] || Array.from(this.persistedIndex.keys())[0] || null;
      this.activeSessionId = next;
    }
    await this.savePersistedIndex();
    return { deleted: sessionId, activeSessionId: this.activeSessionId };
  }

  /**
   * 列出本机插件账号库中的已保存账号（若后台浏览器登录刚完成且需要自动切号，会自动完成切号重连）。
   */
  async listManagedAccounts({ cwd } = {}) {
    await this.loadPersistedIndex();
    const pendingId = this.accountManager.consumePendingAutoSwitchId();
    if (pendingId && !this.hasRunningTurn()) {
      try {
        const sw = await this.switchManagedAccount({ id: pendingId, cwd });
        return {
          ...sw,
          autoSwitchedFromLogin: true,
        };
      } catch {
        // 自动切换失败时继续返回最新账号列表与状态
      }
    }
    return this.accountManager.listAccounts({
      authStatus: this.authStatus,
      rateLimits: this.rateLimits,
    });
  }

  /**
   * 异步发起官方 ChatGPT 浏览器 OAuth 登录，避免长时间占用单个 MCP 请求导致超时。
   */
  async startManagedChatGptLogin({ alias = "", autoSwitch = true } = {}) {
    await this.loadPersistedIndex();
    const startRes = await this.accountManager.startChatGptLogin({ alias, autoSwitch });
    const accountsData = await this.accountManager.listAccounts({
      authStatus: this.authStatus,
      rateLimits: this.rateLimits,
    });
    return {
      ...startRes,
      accountsData,
    };
  }

  /**
   * 一键切换到指定的已保存账号（支持传入账号 id、邮箱或自定义备注名），并重启 codex-acp 刷新模型与额度。
   */
  async switchManagedAccount({ id, query, cwd } = {}) {
    await this.loadPersistedIndex();
    if (this.hasRunningTurn()) {
      throw new Error("当前有正在运行的 Codex 回合，请先等待完成或停止后再切换账号");
    }
    const listRes = await this.listManagedAccounts();
    const targetQuery = String(id || query || "").trim().toLowerCase();
    const target = listRes.accounts.find(
      (a) =>
        a.id.toLowerCase() === targetQuery ||
        a.accountId.toLowerCase() === targetQuery ||
        (a.email && a.email.toLowerCase() === targetQuery) ||
        (a.alias && a.alias.toLowerCase() === targetQuery),
    );
    if (!target) {
      throw new Error(`未找到匹配的已保存账号：${id || query || "(空)"}`);
    }

    const switched = await this.accountManager.switchToAccount(target.id);
    const reconnected = await this.reconnect({
      cwd: cwd || this.defaultCwd,
      refreshOptions: true,
    });
    const refreshedAccounts = await this.listManagedAccounts();
    return {
      switched,
      reconnected,
      ...refreshedAccounts,
    };
  }

  /**
   * 在插件内通过官方 ChatGPT 浏览器登录或 API Key 新增账号并可选自动切换。
   */
  async loginManagedAccount({ mode = "chatgpt", apiKey = "", alias = "", autoSwitch = true, cwd } = {}) {
    await this.loadPersistedIndex();
    if (mode === "api_key") {
      const added = await this.accountManager.addAccountWithApiKey({ apiKey, alias });
      if (autoSwitch && !this.hasRunningTurn()) {
        const sw = await this.switchManagedAccount({ id: added.id, cwd });
        return { added, autoSwitched: true, ...sw };
      }
      return { added, autoSwitched: false, ...(await this.listManagedAccounts()) };
    }

    const added = await this.accountManager.addAccountWithChatGptLogin({ alias });
    if (autoSwitch && !this.hasRunningTurn()) {
      const sw = await this.switchManagedAccount({ id: added.id, cwd });
      return { added, autoSwitched: true, ...sw };
    }
    return { added, autoSwitched: false, ...(await this.listManagedAccounts()) };
  }

  /**
   * 取消正在等待的浏览器 OAuth 登录流程。
   */
  cancelManagedLogin() {
    return this.accountManager.cancelActiveLogin();
  }

  /**
   * 从本机 CC Switch 同步导入已登录的 Codex OAuth 账号。
   */
  async importCcSwitchAccounts() {
    await this.loadPersistedIndex();
    const res = await this.accountManager.importFromCcSwitch();
    return {
      ...res,
      ...(await this.listManagedAccounts()),
    };
  }

  /**
   * 重命名已保存账号的自定义备注。
   */
  async renameManagedAccount({ id, alias }) {
    await this.loadPersistedIndex();
    const renamed = await this.accountManager.renameAccount({ id, alias });
    return {
      renamed,
      ...(await this.listManagedAccounts()),
    };
  }

  /**
   * 刷新指定或全部已保存账号的额度信息：当前账号直连查询，非当前 ChatGPT 账号在临时隔离目录只读探测。
   */
  async refreshManagedAccountRateLimits({ id } = {}) {
    await this.loadPersistedIndex();
    const initialList = await this.listManagedAccounts();
    const targetQuery = typeof id === "string" ? id.trim() : "";
    const targets = targetQuery
      ? initialList.accounts.filter((a) => a.id === targetQuery)
      : initialList.accounts;

    if (targetQuery && targets.length === 0) {
      throw new Error(`未找到已保存的账号：${targetQuery}`);
    }

    const exePath =
      this.codexBinaryPath || resolveCodexBinaryPath(this.pluginSettings?.codexBinaryOverride);
    if (exePath) {
      this.codexBinaryPath = exePath;
    }

    let refreshedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;

    const probeSingle = async (acct) => {
      if (acct.isActive) {
        const rl = await this.getRateLimits({ forceRefresh: true }).catch(() => null);
        if (rl) {
          refreshedCount += 1;
        } else {
          failedCount += 1;
        }
        return;
      }
      if (acct.authMode === "api_key") {
        skippedCount += 1;
        return;
      }
      try {
        let raw = null;
        let refreshedAuthSnapshot = null;
        if (this.readRateLimitsFn) {
          raw = await this.readRateLimitsFn({
            id: acct.id,
            accountId: acct.accountId,
            email: acct.email,
            authMode: acct.authMode,
            isActive: false,
          });
        } else if (exePath) {
          const isolated = await this.accountManager.withIsolatedAccountHome(
            acct.id,
            (tmpHome) => readCodexRateLimitsViaBinary(exePath, 4500, tmpHome),
          );
          raw = isolated.result;
          refreshedAuthSnapshot = isolated.refreshedAuthSnapshot;
        }
        const normalized = normalizeRateLimits(raw);
        if (normalized) {
          await this.accountManager.updateAccountRateLimits(acct.id, normalized, {
            authSnapshot: refreshedAuthSnapshot,
          });
          refreshedCount += 1;
        } else {
          failedCount += 1;
        }
      } catch {
        failedCount += 1;
      }
    };

    // 先刷新当前账号，再以并发度 2 探测其他账号，兼顾速度与本机进程开销
    const activeTargets = targets.filter((a) => a.isActive);
    const otherTargets = targets.filter((a) => !a.isActive);
    for (const acct of activeTargets) {
      await probeSingle(acct);
    }
    const queue = [...otherTargets];
    const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
      while (queue.length > 0) {
        const next = queue.shift();
        if (next) await probeSingle(next);
      }
    });
    await Promise.all(workers);

    const updatedList = await this.listManagedAccounts();
    return {
      refreshedCount,
      skippedCount,
      failedCount,
      rateLimits: this.rateLimits ? structuredClone(this.rateLimits) : null,
      rateLimitsLoading: Boolean(this.rateLimitsLoading),
      ...updatedList,
    };
  }

  /**
   * 从插件账号库中移除指定账号快照。
   */
  async removeManagedAccount({ id }) {
    await this.loadPersistedIndex();
    const removed = await this.accountManager.removeAccount({ id });
    return {
      ...removed,
      ...(await this.listManagedAccounts()),
    };
  }

  /**
   * 关闭 ACP 连接并释放子进程。
   */
  async close() {
    this.closing = true;
    if (!this.isPoolWorker) {
      this.coordinatorNotifier?.close();
      await this.workerPool?.close();
      await this.boardMcpServer.close();
    }
    await this._closeAcp();
    if (!this.isPoolWorker) {
      await this.swarmManager.tail;
    }
    this.sessionServers.clear();
  }

  async _closeAcp() {
    this.accountManager?.cancelActiveLogin();
    for (const [, waiter] of this.permissionWaiters.entries()) {
      waiter.resolve({ outcome: { outcome: "cancelled" } });
    }
    this.permissionWaiters.clear();
    for (const session of this.sessions.values()) {
      session.live = false;
      this._cancelPendingPermissions(session);
      session.activeTurn = null;
    }
    if (this.connection) {
      this.connection.close();
      this.connection = null;
    }
    if (this.childProcess && !this.childProcess.killed) {
      try {
        this.childProcess.kill();
      } catch {
        // 忽略退出错误
      }
      this.childProcess = null;
    }
    if (this._eventWriteTails.size > 0) {
      await Promise.allSettled(Array.from(this._eventWriteTails.values()));
    }
  }
}
