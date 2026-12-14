// Codex 多账号管理器：安全保存与切换本机 auth.json 快照，支持官方 ChatGPT OAuth 登录、API Key 登录及 CC Switch 同步导入。
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * 仅解析 id_token JWT 中的展示性声明（email、plan、accountId），不校验签名且绝不输出明文凭据。
 */
export function decodeJwtDisplayClaims(idToken) {
  if (typeof idToken !== "string" || !idToken.includes(".")) return {};
  try {
    const parts = idToken.split(".");
    if (parts.length < 2) return {};
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const json = Buffer.from(padded, "base64").toString("utf-8");
    const payload = JSON.parse(json);
    const authObj =
      payload?.["https://api.openai.com/auth"] &&
      typeof payload["https://api.openai.com/auth"] === "object"
        ? payload["https://api.openai.com/auth"]
        : {};
    return {
      email: typeof payload?.email === "string" ? payload.email.trim() : null,
      planType:
        typeof authObj?.chatgpt_plan_type === "string"
          ? authObj.chatgpt_plan_type.trim()
          : typeof payload?.chatgpt_plan_type === "string"
            ? payload.chatgpt_plan_type.trim()
            : null,
      accountId:
        typeof authObj?.chatgpt_account_id === "string"
          ? authObj.chatgpt_account_id.trim()
          : null,
    };
  } catch {
    return {};
  }
}

/**
 * 根据 auth.json 对象生成稳定的账号唯一键与脱敏展示元数据。
 */
export function extractAccountMetaFromAuthSnapshot(authObj) {
  if (!authObj || typeof authObj !== "object") return null;

  const hasTokens = Boolean(
    authObj.tokens &&
      typeof authObj.tokens === "object" &&
      (authObj.tokens.account_id || authObj.tokens.refresh_token || authObj.tokens.id_token),
  );
  const apiKey =
    typeof authObj.OPENAI_API_KEY === "string" && authObj.OPENAI_API_KEY.trim()
      ? authObj.OPENAI_API_KEY.trim()
      : "";

  if (hasTokens) {
    const claims = decodeJwtDisplayClaims(authObj.tokens.id_token);
    const accountId = authObj.tokens.account_id || claims.accountId || null;
    if (!accountId && !claims.email) return null;
    const stableId = accountId ? `chatgpt:${accountId}` : `chatgpt:${claims.email}`;
    return {
      id: stableId,
      accountId: accountId || stableId,
      authMode: "chatgpt",
      email: claims.email || null,
      planType: claims.planType || null,
    };
  }

  if (apiKey) {
    const hash = crypto.createHash("sha256").update(apiKey).digest("hex").slice(0, 12);
    const masked =
      apiKey.length > 10 ? `${apiKey.slice(0, 5)}...${apiKey.slice(-4)}` : "API Key";
    return {
      id: `apikey:${hash}`,
      accountId: `apikey:${hash}`,
      authMode: "api_key",
      email: masked,
      planType: "api_key",
    };
  }

  return null;
}

/**
 * 构造账号展示标题。
 */
function formatAccountDisplayLabel(item) {
  const base =
    item.authMode === "api_key"
      ? `API Key (${item.email || "key"})`
      : item.email || (item.accountId ? `ChatGPT (${item.accountId.slice(0, 8)})` : "ChatGPT 账号");
  return item.alias ? `${item.alias} · ${base}` : base;
}

/**
 * 原子写入 JSON 文件（失败时自动回退并尽量收紧权限）。
 */
async function writeJsonSecure(filePath, data) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const serialized = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmpPath, serialized, { encoding: "utf-8", mode: 0o600 });
  try {
    await fsp.rename(tmpPath, filePath);
  } catch {
    await fsp.writeFile(filePath, serialized, { encoding: "utf-8", mode: 0o600 });
    await fsp.unlink(tmpPath).catch(() => {});
  }
}

export class AccountManager {
  /**
   * @param {object} options
   * @param {string | null} [options.dataDir] 插件独立数据目录
   * @param {() => string} [options.getCodexHome] 解析当前 CODEX_HOME 路径
   * @param {() => string | undefined} [options.getCodexBinaryPath] 解析可用的 codex 可执行文件
   * @param {string | null} [options.ccSwitchDir] 可选指定 CC Switch 目录（测试可注入）
   */
  constructor({ dataDir = null, getCodexHome, getCodexBinaryPath, ccSwitchDir = null } = {}) {
    this.dataDir = dataDir;
    this.getCodexHome = getCodexHome || (() => path.join(os.homedir(), ".codex"));
    this.getCodexBinaryPath = getCodexBinaryPath || (() => undefined);
    this.ccSwitchDir = ccSwitchDir;
    this.loaded = false;
    /** @type {Map<string, any>} */
    this.accounts = new Map();
    this.activeLoginChild = null;
    this.loginInFlight = false;
    this.loginStatus = "idle";
    this.loginError = null;
    this.loginLastAccount = null;
    this.pendingAutoSwitchId = null;
    this.loginAutoSwitch = true;
  }

  getVaultPath() {
    if (!this.dataDir) return null;
    return path.join(this.dataDir, "accounts.json");
  }

  getCcSwitchOauthPath() {
    const base = this.ccSwitchDir || path.join(os.homedir(), ".cc-switch");
    return path.join(base, "codex_oauth_auth.json");
  }

  hasCcSwitchSource() {
    try {
      return fs.existsSync(this.getCcSwitchOauthPath());
    } catch {
      return false;
    }
  }

  async load() {
    if (this.loaded) return;
    this.loaded = true;
    const vaultPath = this.getVaultPath();
    if (!vaultPath) return;
    try {
      const raw = await fsp.readFile(vaultPath, "utf-8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.accounts)) {
        for (const item of parsed.accounts) {
          if (item?.id && item?.authSnapshot) {
            this.accounts.set(item.id, item);
          }
        }
      }
    } catch {
      // 首次启动或尚未保存账号时从空列表开始
    }
  }

  async save() {
    const vaultPath = this.getVaultPath();
    if (!vaultPath) return;
    const payload = {
      version: 1,
      updatedAt: Date.now(),
      accounts: Array.from(this.accounts.values()).sort(
        (a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0),
      ),
    };
    await writeJsonSecure(vaultPath, payload);
  }

  _readCurrentDiskAuthJson() {
    const codexHome = this.getCodexHome();
    if (!codexHome) return null;
    const authPath = path.join(codexHome, "auth.json");
    try {
      if (!fs.existsSync(authPath)) return null;
      return JSON.parse(fs.readFileSync(authPath, "utf-8"));
    } catch {
      return null;
    }
  }

  /**
   * 将当前 ~/.codex/auth.json 的有效账号快照与最新邮箱/额度同步到本地账号库。
   */
  async syncCurrent({ authStatus = null, rateLimits = null } = {}) {
    await this.load();
    const authObj = this._readCurrentDiskAuthJson();
    const meta = extractAccountMetaFromAuthSnapshot(authObj);
    if (!meta) {
      return { currentId: null };
    }

    const existing = this.accounts.get(meta.id);
    const now = Date.now();
    const email = authStatus?.email || meta.email || existing?.email || null;
    const planType =
      rateLimits?.planType || authStatus?.plan || meta.planType || existing?.planType || null;

    const updated = {
      id: meta.id,
      accountId: meta.accountId,
      authMode: meta.authMode,
      email,
      planType,
      alias: existing?.alias || "",
      source: existing?.source || "codex",
      addedAt: existing?.addedAt || now,
      lastUsedAt: now,
      lastRateLimits: rateLimits
        ? {
            planType: rateLimits.planType ?? planType,
            primary: rateLimits.primary ? structuredClone(rateLimits.primary) : null,
            secondary: rateLimits.secondary ? structuredClone(rateLimits.secondary) : null,
            credits: rateLimits.credits ? structuredClone(rateLimits.credits) : null,
            ordinaryUsageAllowed: rateLimits.ordinaryUsageAllowed !== false,
            updatedAt: now,
          }
        : existing?.lastRateLimits || null,
      authSnapshot: authObj,
    };

    const changed =
      !existing ||
      existing.email !== updated.email ||
      existing.planType !== updated.planType ||
      JSON.stringify(existing.authSnapshot) !== JSON.stringify(updated.authSnapshot) ||
      Boolean(rateLimits);

    this.accounts.set(meta.id, updated);
    if (changed) {
      await this.save();
    }
    return { currentId: meta.id };
  }

  /**
   * 返回脱敏后的多账号列表（绝不返回任何 token 或 API Key 原文）。
   */
  async listAccounts({ authStatus = null, rateLimits = null } = {}) {
    const { currentId } = await this.syncCurrent({ authStatus, rateLimits });
    const items = Array.from(this.accounts.values())
      .map((item) => ({
        id: item.id,
        accountId: item.accountId,
        authMode: item.authMode,
        email: item.email || null,
        planType: item.planType || null,
        alias: item.alias || "",
        label: formatAccountDisplayLabel(item),
        source: item.source || "codex",
        addedAt: item.addedAt || 0,
        lastUsedAt: item.lastUsedAt || 0,
        isActive: Boolean(currentId && item.id === currentId),
        lastRateLimits: item.lastRateLimits ? structuredClone(item.lastRateLimits) : null,
      }))
      .sort((a, b) => {
        if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
        return (b.lastUsedAt || 0) - (a.lastUsedAt || 0);
      });

    return {
      currentAccountKey: currentId,
      hasCcSwitch: this.hasCcSwitchSource(),
      loginInFlight: this.loginInFlight,
      loginStatus: this.loginStatus,
      loginError: this.loginError,
      loginLastAccount: this.loginLastAccount,
      accounts: items,
    };
  }

  /**
   * 切换激活账号：先备份当前 auth.json，再把目标账号快照原子写入 ~/.codex/auth.json。
   */
  async switchToAccount(id) {
    await this.load();
    await this.syncCurrent();
    const target = this.accounts.get(id);
    if (!target || !target.authSnapshot) {
      throw new Error(`未找到已保存的账号: ${id}`);
    }

    const codexHome = this.getCodexHome();
    if (!codexHome) {
      throw new Error("未配置 Codex 配置目录，无法切换账号");
    }
    const authPath = path.join(codexHome, "auth.json");
    await writeJsonSecure(authPath, target.authSnapshot);

    target.lastUsedAt = Date.now();
    await this.save();
    return {
      id: target.id,
      accountId: target.accountId,
      email: target.email,
      label: formatAccountDisplayLabel(target),
      authMode: target.authMode,
    };
  }

  /**
   * 为临时隔离 CODEX_HOME 写入最小 config.toml，强制凭据保存到文件而非系统 keyring。
   */
  async _prepareIsolatedLoginHome(tmpHome) {
    await fsp.writeFile(
      path.join(tmpHome, "config.toml"),
      'cli_auth_credentials_store = "file"\n',
      "utf-8",
    );
  }

  /**
   * 提取异步登录完成后的待自动切换账号 ID（消费一次即清空）。
   */
  consumePendingAutoSwitchId() {
    const id = this.pendingAutoSwitchId;
    this.pendingAutoSwitchId = null;
    return id || null;
  }

  /**
   * 非阻塞启动官方 `codex login` 浏览器 OAuth 登录，避免宿主 MCP RPC 超时导致前端失联。
   */
  async startChatGptLogin({ alias = "", autoSwitch = true, timeoutMs = 180_000 } = {}) {
    await this.load();
    if (this.loginInFlight) {
      return { started: false, alreadyRunning: true };
    }
    this.loginStatus = "running";
    this.loginError = null;
    this.loginLastAccount = null;
    this.pendingAutoSwitchId = null;
    this.loginAutoSwitch = Boolean(autoSwitch);

    void this.addAccountWithChatGptLogin({ alias, timeoutMs })
      .then((added) => {
        this.loginStatus = "succeeded";
        this.loginLastAccount = added;
        if (this.loginAutoSwitch && added?.id) {
          this.pendingAutoSwitchId = added.id;
        }
      })
      .catch((err) => {
        if (this.loginStatus !== "cancelled") {
          this.loginStatus = "failed";
          this.loginError = err?.message || String(err);
        }
      });

    return { started: true, loginInFlight: true };
  }

  /**
   * 在隔离临时目录中执行官方 `codex login`（浏览器 OAuth 登录），成功后保存新账号快照，不打断当前工作区会话。
   */
  async addAccountWithChatGptLogin({ alias = "", timeoutMs = 180_000 } = {}) {
    await this.load();
    if (this.loginInFlight) {
      throw new Error("已有浏览器登录流程正在进行，请先完成或取消");
    }
    const codexExe = this.getCodexBinaryPath();
    if (!codexExe || !fs.existsSync(codexExe)) {
      throw new Error("未找到可用的 codex.exe，无法发起浏览器登录");
    }

    const tmpHome = await fsp.mkdtemp(path.join(os.tmpdir(), "codex-bridge-login-"));
    await this._prepareIsolatedLoginHome(tmpHome);
    this.loginInFlight = true;
    this.loginStatus = "running";
    this.loginError = null;
    try {
      await new Promise((resolve, reject) => {
        let stderr = "";
        const child = spawn(codexExe, ["login"], {
          env: { ...process.env, CODEX_HOME: tmpHome },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        this.activeLoginChild = child;

        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            // 忽略超时终止失败
          }
          reject(new Error("浏览器登录超时（180s），请重试"));
        }, timeoutMs);

        child.stderr?.on("data", (buf) => {
          stderr += buf.toString("utf-8");
          if (stderr.length > 1000) stderr = stderr.slice(-1000);
        });
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(new Error(`启动 codex login 失败：${err.message}`));
        });
        child.on("exit", (code, signal) => {
          clearTimeout(timer);
          this.activeLoginChild = null;
          if (code === 0) {
            resolve();
          } else {
            reject(
              new Error(
                signal
                  ? "已取消浏览器登录"
                  : `codex login 未完成 (code=${code})${stderr ? `: ${stderr.trim().slice(-200)}` : ""}`,
              ),
            );
          }
        });
      });

      const authPath = path.join(tmpHome, "auth.json");
      if (!fs.existsSync(authPath)) {
        throw new Error("登录已返回但未生成 auth.json 凭据");
      }
      const authObj = JSON.parse(await fsp.readFile(authPath, "utf-8"));
      const meta = extractAccountMetaFromAuthSnapshot(authObj);
      if (!meta) {
        throw new Error("无法从新生成的凭据中识别账号信息");
      }
      const now = Date.now();
      const prev = this.accounts.get(meta.id);
      const record = {
        id: meta.id,
        accountId: meta.accountId,
        authMode: meta.authMode,
        email: meta.email || prev?.email || null,
        planType: meta.planType || prev?.planType || null,
        alias: typeof alias === "string" && alias.trim() ? alias.trim() : prev?.alias || "",
        source: "login",
        addedAt: prev?.addedAt || now,
        lastUsedAt: now,
        lastRateLimits: prev?.lastRateLimits || null,
        authSnapshot: authObj,
      };
      this.accounts.set(meta.id, record);
      await this.save();
      return {
        id: record.id,
        accountId: record.accountId,
        email: record.email,
        planType: record.planType,
        label: formatAccountDisplayLabel(record),
      };
    } finally {
      this.loginInFlight = false;
      this.activeLoginChild = null;
      await fsp.rm(tmpHome, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * 取消正在等待的浏览器 OAuth 登录子进程。
   */
  cancelActiveLogin() {
    this.pendingAutoSwitchId = null;
    if (this.activeLoginChild && !this.activeLoginChild.killed) {
      this.loginStatus = "cancelled";
      this.loginError = null;
      try {
        this.activeLoginChild.kill();
      } catch {
        // 忽略退出错误
      }
      this.activeLoginChild = null;
      this.loginInFlight = false;
      return { cancelled: true };
    }
    this.loginInFlight = false;
    if (this.loginStatus === "running") {
      this.loginStatus = "cancelled";
    }
    return { cancelled: false };
  }

  /**
   * 使用 OpenAI API Key 新增账号（优先通过隔离 `codex login --with-api-key` 写入标准 auth.json）。
   */
  async addAccountWithApiKey({ apiKey, alias = "" }) {
    await this.load();
    const cleanKey = typeof apiKey === "string" ? apiKey.trim() : "";
    if (!cleanKey) {
      throw new Error("API Key 不能为空");
    }

    let authObj = null;
    const codexExe = this.getCodexBinaryPath();
    if (codexExe && fs.existsSync(codexExe)) {
      const tmpHome = await fsp.mkdtemp(path.join(os.tmpdir(), "codex-bridge-apikey-"));
      try {
        await this._prepareIsolatedLoginHome(tmpHome);
        await new Promise((resolve, reject) => {
          let stderr = "";
          const child = spawn(codexExe, ["login", "--with-api-key"], {
            env: { ...process.env, CODEX_HOME: tmpHome },
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          });
          child.stderr?.on("data", (b) => {
            stderr += b.toString("utf-8");
          });
          child.on("error", (err) => reject(err));
          child.on("exit", (code) => {
            if (code === 0) resolve();
            else reject(new Error(stderr.trim() || `codex login --with-api-key 退出码 ${code}`));
          });
          child.stdin?.write(`${cleanKey}\n`);
          child.stdin?.end();
        });
        const authPath = path.join(tmpHome, "auth.json");
        if (fs.existsSync(authPath)) {
          authObj = JSON.parse(await fsp.readFile(authPath, "utf-8"));
        }
      } finally {
        await fsp.rm(tmpHome, { recursive: true, force: true }).catch(() => {});
      }
    }

    if (!authObj) {
      authObj = {
        auth_mode: "apikey",
        OPENAI_API_KEY: cleanKey,
        tokens: null,
        last_refresh: new Date().toISOString(),
      };
    }

    const meta = extractAccountMetaFromAuthSnapshot(authObj);
    if (!meta) {
      throw new Error("无法保存 API Key 账号");
    }
    const now = Date.now();
    const prev = this.accounts.get(meta.id);
    const record = {
      id: meta.id,
      accountId: meta.accountId,
      authMode: meta.authMode,
      email: meta.email,
      planType: "api_key",
      alias: typeof alias === "string" && alias.trim() ? alias.trim() : prev?.alias || "",
      source: "api_key",
      addedAt: prev?.addedAt || now,
      lastUsedAt: now,
      lastRateLimits: null,
      authSnapshot: authObj,
    };
    this.accounts.set(meta.id, record);
    await this.save();
    return {
      id: record.id,
      accountId: record.accountId,
      email: record.email,
      label: formatAccountDisplayLabel(record),
    };
  }

  /**
   * 从本机 CC Switch 的 codex_oauth_auth.json 同步导入已登录的 ChatGPT 账号。
   */
  async importFromCcSwitch() {
    await this.load();
    const ccPath = this.getCcSwitchOauthPath();
    if (!fs.existsSync(ccPath)) {
      throw new Error("未在本机找到 CC Switch 的 Codex 账号记录");
    }
    const raw = JSON.parse(await fsp.readFile(ccPath, "utf-8"));
    const entries =
      raw?.accounts && typeof raw.accounts === "object" ? Object.values(raw.accounts) : [];

    let importedCount = 0;
    const now = Date.now();
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      if (!entry.refresh_token && !entry.id_token && !entry.access_token) continue;
      const acctId = entry.chatgpt_account_id || entry.account_id || null;
      const authSnapshot = {
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: {
          id_token: entry.id_token || "",
          access_token: entry.access_token || "",
          refresh_token: entry.refresh_token || "",
          ...(acctId ? { account_id: acctId } : {}),
        },
        // 若缺少 access_token，设置较早的 last_refresh 以触发 Codex 自动用 refresh_token 换新
        last_refresh: entry.access_token
          ? new Date(entry.token_updated_at_ms || now).toISOString()
          : "2000-01-01T00:00:00.000Z",
      };
      const meta = extractAccountMetaFromAuthSnapshot(authSnapshot);
      if (!meta) continue;
      const prev = this.accounts.get(meta.id);
      const nextTs = Number(entry.token_updated_at_ms || 0);
      const prevTs = prev?.authSnapshot?.last_refresh
        ? Date.parse(prev.authSnapshot.last_refresh) || 0
        : 0;
      if (!prev || nextTs > prevTs) {
        this.accounts.set(meta.id, {
          id: meta.id,
          accountId: meta.accountId,
          authMode: "chatgpt",
          email: entry.email || meta.email || prev?.email || null,
          planType: meta.planType || prev?.planType || null,
          alias: prev?.alias || "",
          source: prev?.source || "cc-switch",
          addedAt: prev?.addedAt || now,
          lastUsedAt: prev?.lastUsedAt || nextTs || now,
          lastRateLimits: prev?.lastRateLimits || null,
          authSnapshot: prev?.authSnapshot?.tokens?.access_token && !entry.access_token
            ? prev.authSnapshot
            : authSnapshot,
        });
        importedCount += 1;
      }
    }

    await this.save();
    return { importedCount, totalCount: this.accounts.size };
  }

  /**
   * 修改已保存账号的自定义备注名称。
   */
  async renameAccount({ id, alias = "" }) {
    await this.load();
    const item = this.accounts.get(id);
    if (!item) {
      throw new Error(`未找到已保存的账号: ${id}`);
    }
    item.alias = typeof alias === "string" ? alias.trim().slice(0, 40) : "";
    await this.save();
    return {
      id: item.id,
      alias: item.alias,
      label: formatAccountDisplayLabel(item),
    };
  }

  /**
   * 从本地插件账号库中移除指定账号快照（不会删除会话历史或破坏 CC Switch 数据）。
   */
  async removeAccount({ id }) {
    await this.load();
    const existed = this.accounts.delete(id);
    if (existed) {
      await this.save();
    }
    return { removed: existed, id };
  }

  /**
   * 获取指定已保存账号的内部记录（仅供隔离只读额度探测使用）。
   */
  async getAccountRecord(id) {
    await this.load();
    return this.accounts.get(id) || null;
  }

  /**
   * 在临时隔离 CODEX_HOME 中执行只读操作（如查询备用账号额度），绝不改写当前激活的 ~/.codex/auth.json。
   */
  async withIsolatedAccountHome(id, fn) {
    await this.load();
    const record = this.accounts.get(id);
    if (!record?.authSnapshot) {
      throw new Error(`未找到已保存账号的凭据快照: ${id}`);
    }
    const tmpHome = await fsp.mkdtemp(path.join(os.tmpdir(), "codex-bridge-quota-"));
    try {
      await this._prepareIsolatedLoginHome(tmpHome);
      const authPath = path.join(tmpHome, "auth.json");
      await writeJsonSecure(authPath, record.authSnapshot);
      const result = await fn(tmpHome, record);

      let refreshedAuthSnapshot = null;
      try {
        const nextRaw = await fsp.readFile(authPath, "utf-8");
        const nextObj = JSON.parse(nextRaw);
        const nextMeta = extractAccountMetaFromAuthSnapshot(nextObj);
        if (
          nextMeta?.id === record.id &&
          JSON.stringify(nextObj) !== JSON.stringify(record.authSnapshot)
        ) {
          refreshedAuthSnapshot = nextObj;
        }
      } catch {
        // 忽略隔离目录中的临时凭据回读错误
      }
      return { result, refreshedAuthSnapshot };
    } finally {
      await fsp.rm(tmpHome, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * 更新指定账号的额度快照（可选同时回写刷新后的 OAuth 凭据快照）。
   */
  async updateAccountRateLimits(id, rateLimits, { authSnapshot = null } = {}) {
    await this.load();
    const item = this.accounts.get(id);
    if (!item || !rateLimits) return null;

    const now = Date.now();
    item.planType = rateLimits.planType || item.planType || null;
    item.lastRateLimits = {
      planType: rateLimits.planType ?? item.planType ?? null,
      primary: rateLimits.primary ? structuredClone(rateLimits.primary) : null,
      secondary: rateLimits.secondary ? structuredClone(rateLimits.secondary) : null,
      credits: rateLimits.credits ? structuredClone(rateLimits.credits) : null,
      ordinaryUsageAllowed: rateLimits.ordinaryUsageAllowed !== false,
      updatedAt: rateLimits.fetchedAt || now,
    };

    if (authSnapshot && extractAccountMetaFromAuthSnapshot(authSnapshot)?.id === id) {
      item.authSnapshot = authSnapshot;
    }

    await this.save();
    return structuredClone(item.lastRateLimits);
  }
}
