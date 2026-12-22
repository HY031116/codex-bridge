// 协调者主动唤醒通知器：仅在运行环境原生具备 agentapi 与目标会话 ID 时推送高优协作事件。
// 安全边界：只在内存中检测环境变量是否存在，绝不读取、打印或落盘 CSRF Token 与任何凭据。
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

/**
 * 判断一条文本是否安全可作为会话 ID。
 */
export function isValidConversationId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]{6,128}$/.test(id.trim());
}

/**
 * 裁剪通知正文并压缩多余空白，防止超长消息刷爆主对话上下文。
 */
function clipNotice(text, maxChars = 1400) {
  const clean = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, Math.max(0, maxChars - 1)) + "…";
}

/**
 * 解析当前进程内可安全调用的 agentapi 执行方式（不启用 shell，避免命令注入）。
 */
function detectAgentApiLauncher(env = process.env) {
  const hasAddress = Boolean(env?.ANTIGRAVITY_LS_ADDRESS);
  const hasToken = Boolean(env?.ANTIGRAVITY_CSRF_TOKEN);
  if (!hasAddress || !hasToken) {
    return null;
  }
  const exe = typeof env?.ANTIGRAVITY_AGENTAPI_EXE === "string" ? env.ANTIGRAVITY_AGENTAPI_EXE.trim() : "";
  if (exe && fs.existsSync(exe) && /\.exe$/i.test(exe)) {
    return { command: exe, prefixArgs: ["agentapi"] };
  }
  const binPath = typeof env?.ANTIGRAVITY_APP_DATA_DIR === "string" && env.ANTIGRAVITY_APP_DATA_DIR
    ? path.join(env.ANTIGRAVITY_APP_DATA_DIR, "bin", "agentapi")
    : "";
  if (binPath && fs.existsSync(binPath) && !/\.(bat|cmd)$/i.test(binPath)) {
    return { command: binPath, prefixArgs: [] };
  }
  return null;
}

/**
 * 默认调用 agentapi send-message 发送异步通知给指定 Antigravity 会话。
 */
function defaultExecSend({ command, prefixArgs, args, env, timeoutMs = 15000 }) {
  return new Promise((resolve) => {
    execFile(
      command,
      [...prefixArgs, ...args],
      { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 512 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            ok: false,
            error: String(stderr || err.message || "agentapi send-message 失败").slice(0, 240),
          });
          return;
        }
        resolve({ ok: true, stdout: String(stdout || "").slice(0, 240) });
      },
    );
  });
}

export class CoordinatorNotifier {
  /**
   * @param {object} [options]
   * @param {string | null} [options.dataDir] 插件数据目录（用于读取 workspace-context.json 中宿主钩子记录的 conversationId）
   * @param {NodeJS.ProcessEnv} [options.env] 环境变量来源（默认 process.env，测试可注入）
   * @param {(params: object) => Promise<{ ok: boolean, error?: string }>} [options.execSend] 自定义发送器（测试可注入）
   * @param {number} [options.cooldownMs] 同会话非紧急事件最小间隔毫秒数
   * @param {number} [options.maxDedupeEntries] 防重键上限
   */
  constructor({
    dataDir = null,
    env = process.env,
    execSend = null,
    cooldownMs = 1500,
    maxDedupeEntries = 500,
  } = {}) {
    this.dataDir = dataDir;
    this.env = env;
    this.execSend = execSend;
    this.cooldownMs = cooldownMs;
    this.maxDedupeEntries = maxDedupeEntries;
    this.enabled =
      env?.CODEX_BRIDGE_AUTO_NOTIFY !== "0" &&
      !(execSend === null && Boolean(env?.NODE_TEST_CONTEXT));
    this.sentKeys = new Map();
    this.lastSentAtByConv = new Map();
    this.pendingTimers = new Map();
    this.pendingItemsByConv = new Map();
    this.stats = {
      attempted: 0,
      sent: 0,
      deduped: 0,
      skipped: 0,
      failed: 0,
      lastMode: "wait_script",
      lastError: null,
    };
  }

  /**
   * 读取宿主钩子写入的最近活跃 Antigravity 对话 ID（仅读 conversationId，绝不触碰任何凭据）。
   */
  async readWorkspaceConversationId() {
    if (!this.dataDir) return null;
    try {
      const raw = await fsp.readFile(path.join(this.dataDir, "workspace-context.json"), "utf-8");
      const parsed = JSON.parse(raw);
      return isValidConversationId(parsed?.conversationId) ? parsed.conversationId.trim() : null;
    } catch {
      return null;
    }
  }

  /**
   * 按优先级解析通知目标会话 ID：显式传入 -> 进程环境变量 -> 钩子缓存。
   */
  async resolveTargetConversationId(explicitId = null) {
    if (isValidConversationId(explicitId)) return explicitId.trim();
    if (isValidConversationId(this.env?.ANTIGRAVITY_CONVERSATION_ID)) {
      return this.env.ANTIGRAVITY_CONVERSATION_ID.trim();
    }
    return this.readWorkspaceConversationId();
  }

  /**
   * 返回当前主动唤醒通道的可用状态（供工具返回值告诉 Antigravity 是否需要挂载 wait-turn.mjs）。
   */
  async getStatus(explicitConversationId = null) {
    const launcher = this.execSend ? { command: "custom", prefixArgs: [] } : detectAgentApiLauncher(this.env);
    const targetConversationId = await this.resolveTargetConversationId(explicitConversationId);
    const available = Boolean(this.enabled && launcher && targetConversationId);
    const mode = available ? "agentapi" : "wait_script";
    this.stats.lastMode = mode;
    return {
      mode,
      available,
      enabled: this.enabled,
      hasLauncher: Boolean(launcher),
      targetConversationId: targetConversationId || null,
      stats: { ...this.stats },
    };
  }

  _rememberKey(key) {
    if (!key) return;
    this.sentKeys.set(key, Date.now());
    if (this.sentKeys.size > this.maxDedupeEntries) {
      const firstKey = this.sentKeys.keys().next().value;
      if (firstKey !== undefined) this.sentKeys.delete(firstKey);
    }
  }

  /**
   * 发送或合并推送一条高优协作通知；绝不抛异常阻断主流程。
   */
  async notify({
    conversationId = null,
    dedupeKey = "",
    title = "Codex 协作通知",
    body = "",
    urgent = false,
  } = {}) {
    if (!this.enabled) {
      this.stats.skipped++;
      return { ok: false, skipped: true, reason: "disabled" };
    }
    const cleanBody = clipNotice(body);
    if (!cleanBody) {
      this.stats.skipped++;
      return { ok: false, skipped: true, reason: "empty_body" };
    }
    if (dedupeKey && this.sentKeys.has(dedupeKey)) {
      this.stats.deduped++;
      return { ok: false, deduped: true };
    }
    const launcher = this.execSend ? { command: "custom", prefixArgs: [] } : detectAgentApiLauncher(this.env);
    const targetId = await this.resolveTargetConversationId(conversationId);
    if (!launcher || !targetId) {
      this.stats.skipped++;
      return { ok: false, skipped: true, reason: !launcher ? "no_launcher" : "no_conversation_id" };
    }

    if (dedupeKey) this._rememberKey(dedupeKey);

    const lastAt = this.lastSentAtByConv.get(targetId) || 0;
    const elapsed = Date.now() - lastAt;
    if (!urgent && this.cooldownMs > 0 && elapsed < this.cooldownMs) {
      const bucket = this.pendingItemsByConv.get(targetId) || [];
      bucket.push({ title: String(title || "Codex 协作通知").slice(0, 80), body: cleanBody });
      this.pendingItemsByConv.set(targetId, bucket);
      if (!this.pendingTimers.has(targetId)) {
        const timer = setTimeout(() => {
          void this._flushPending(targetId, launcher);
        }, Math.max(50, this.cooldownMs - elapsed));
        timer.unref?.();
        this.pendingTimers.set(targetId, timer);
      }
      return { ok: true, queued: true, conversationId: targetId };
    }

    return this._dispatchNow(targetId, launcher, title, cleanBody);
  }

  async _flushPending(targetId, launcher) {
    this.pendingTimers.delete(targetId);
    const bucket = this.pendingItemsByConv.get(targetId) || [];
    this.pendingItemsByConv.delete(targetId);
    if (!bucket.length) return;
    if (bucket.length === 1) {
      await this._dispatchNow(targetId, launcher, bucket[0].title, bucket[0].body);
      return;
    }
    const mergedTitle = `Codex 协作合并通知 (${bucket.length} 项)`;
    const mergedBody = bucket
      .map((item, idx) => `${idx + 1}. [${item.title}] ${clipNotice(item.body, 360)}`)
      .join("\n");
    await this._dispatchNow(targetId, launcher, mergedTitle, clipNotice(mergedBody, 1800));
  }

  async _dispatchNow(targetId, launcher, title, body) {
    this.stats.attempted++;
    this.lastSentAtByConv.set(targetId, Date.now());
    const cleanTitle = String(title || "Codex 协作通知").replace(/[\r\n]+/g, " ").trim().slice(0, 80);
    const args = ["send-message", `--title=${cleanTitle}`, targetId, body];
    const sender = this.execSend || defaultExecSend;
    try {
      const res = await sender({
        command: launcher.command,
        prefixArgs: launcher.prefixArgs,
        args,
        conversationId: targetId,
        title: cleanTitle,
        body,
        env: this.env,
      });
      if (res?.ok) {
        this.stats.sent++;
        this.stats.lastError = null;
        return { ok: true, conversationId: targetId };
      }
      this.stats.failed++;
      this.stats.lastError = res?.error || "发送失败";
      return { ok: false, error: this.stats.lastError };
    } catch (err) {
      this.stats.failed++;
      this.stats.lastError = String(err?.message || err).slice(0, 240);
      return { ok: false, error: this.stats.lastError };
    }
  }

  /**
   * 清理所有未触发的合并定时器（用于进程优雅关闭）。
   */
  close() {
    for (const timer of this.pendingTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
    this.pendingItemsByConv.clear();
  }
}
