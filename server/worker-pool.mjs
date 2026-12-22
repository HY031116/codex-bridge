// 跨账号并发 Worker 池：为绑定非当前全局账号的 Swarm Worker 维护隔离 CODEX_HOME 子 Bridge，
// 绝不改写主 ~/.codex/auth.json，同时把会话/审批/取消透明转发给 Swarm 看板与主协调者。
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

/**
 * 估算某个已保存账号当前可用于新任务的剩余额度（0~100，未知返回 50 以便参与轮转）。
 */
export function estimateAccountRemainingPct(account) {
  const rl = account?.lastRateLimits;
  if (!rl) return 50;
  if (rl.ordinaryUsageAllowed === false) return 0;
  const vals = [];
  for (const w of [rl.primary, rl.secondary]) {
    if (w && Number.isFinite(w.usedPercent)) {
      vals.push(Math.max(0, Math.min(100, 100 - w.usedPercent)));
    }
  }
  if (!vals.length) return 50;
  return Math.min(...vals);
}

/**
 * 将账号 ID 哈希成安全的隔离目录名（不把邮箱或敏感信息暴露在路径里）。
 */
function accountHomeDirName(accountId) {
  return "acct-" + crypto.createHash("sha256").update(String(accountId)).digest("hex").slice(0, 16);
}

/**
 * 原子写入 JSON 凭据文件并收紧权限。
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

export class WorkerAccountPool {
  /**
   * @param {object} options
   * @param {any} options.hostBridge 主 CodexAcpBridge 实例
   * @param {(opts: object) => any} options.createSubBridge 工厂函数（注入以避免循环依赖）
   * @param {number} [options.defaultCooldownMs] 账号触发限流后的默认冷却时长
   */
  constructor({ hostBridge, createSubBridge, defaultCooldownMs = 15 * 60 * 1000 } = {}) {
    this.host = hostBridge;
    this.createSubBridge = createSubBridge;
    this.defaultCooldownMs = defaultCooldownMs;
    /** @type {Map<string, { accountId: string, codexHome: string, bridge: any, authFingerprint: string }>} */
    this.entries = new Map();
    /** @type {Map<string, { accountId: string, bridge: any }>} */
    this.sessionOwners = new Map();
    /** @type {Map<string, number>} */
    this.cooldownUntil = new Map();
    /** @type {Map<string, number>} */
    this.activeLoads = new Map();
  }

  /**
   * 标记某账号进入短暂冷却（通常在 Worker 撞 429 / usage_limit 时触发）。
   */
  markCooldown(accountId, durationMs = this.defaultCooldownMs) {
    if (!accountId) return;
    this.cooldownUntil.set(accountId, Date.now() + Math.max(1000, durationMs));
  }

  isCoolingDown(accountId) {
    const until = this.cooldownUntil.get(accountId) || 0;
    if (until <= Date.now()) {
      if (until) this.cooldownUntil.delete(accountId);
      return false;
    }
    return true;
  }

  /**
   * 根据策略与排除列表为 Worker 挑选最佳可用账号 ID（返回 null 表示沿用当前主账号）。
   */
  async selectAccount({ preferredAccountId = null, strategy = "default", excludeAccountIds = [] } = {}) {
    const accountManager = this.host?.accountManager;
    if (!accountManager) return preferredAccountId || null;
    const excluded = new Set(excludeAccountIds.filter(Boolean));
    const list = await accountManager.listAccounts();
    const activeId = list.currentAccountKey || null;

    if (preferredAccountId) {
      if (!excluded.has(preferredAccountId) && list.accounts.some((a) => a.id === preferredAccountId)) {
        return preferredAccountId;
      }
    }
    if (strategy !== "auto_balance" && excluded.size === 0) {
      return activeId;
    }

    const candidates = list.accounts
      .filter((a) => !excluded.has(a.id) && !this.isCoolingDown(a.id))
      .map((a) => {
        const remaining = estimateAccountRemainingPct(a);
        const load = this.activeLoads.get(a.id) || 0;
        return { id: a.id, remaining, load, isActive: a.id === activeId };
      })
      .filter((c) => c.remaining > 0);

    if (!candidates.length) {
      return null;
    }
    candidates.sort((a, b) => {
      // 优先选择负载更低、剩余额度更高的账号；打平时优先复用主账号避免多余子进程。
      if (Math.abs(a.remaining - b.remaining) >= 10) return b.remaining - a.remaining;
      if (a.load !== b.load) return a.load - b.load;
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return b.remaining - a.remaining;
    });
    return candidates[0].id;
  }

  /**
   * 记录会话所属 Bridge，并按账号维护活动租约计数。
   */
  bindSession(sessionId, accountId, bridge) {
    if (!sessionId || !bridge) return;
    this.sessionOwners.set(sessionId, { accountId: accountId || null, bridge });
  }

  acquireLease(accountId) {
    if (!accountId) return;
    this.activeLoads.set(accountId, (this.activeLoads.get(accountId) || 0) + 1);
  }

  releaseLease(accountId) {
    if (!accountId) return;
    const next = (this.activeLoads.get(accountId) || 0) - 1;
    if (next <= 0) this.activeLoads.delete(accountId);
    else this.activeLoads.set(accountId, next);
  }

  /**
   * 查找管理指定 sessionId 的 Bridge（若属于池内子账号则直接返回子 Bridge，否则返回主 Bridge）。
   */
  getBridgeForSession(sessionId) {
    const rec = sessionId ? this.sessionOwners.get(sessionId) : null;
    return rec?.bridge || this.host;
  }

  /**
   * 获取指定会话在任意 Bridge 上的实时内存对象。
   */
  getLiveSession(sessionId) {
    const owner = this.getBridgeForSession(sessionId);
    return owner?.sessions?.get(sessionId) || this.host?.sessions?.get(sessionId) || null;
  }

  /**
   * 判断指定 sessionId 是否归属于非主账号子 Bridge。
   */
  isPooledSession(sessionId) {
    const rec = sessionId ? this.sessionOwners.get(sessionId) : null;
    return Boolean(rec?.bridge && rec.bridge !== this.host);
  }

  /**
   * 获取绑定某账号的 Bridge 实例：若就是主账号则返回主 Bridge；否则懒创建隔离 CODEX_HOME 子 Bridge。
   */
  async getOrCreateBridge(accountId) {
    if (!accountId) return { bridge: this.host, accountId: null, isHost: true };
    const accountManager = this.host?.accountManager;
    if (!accountManager) return { bridge: this.host, accountId, isHost: true };

    const list = await accountManager.listAccounts();
    if (!list.currentAccountKey || list.currentAccountKey === accountId) {
      return { bridge: this.host, accountId: list.currentAccountKey || accountId, isHost: true };
    }

    const record = await accountManager.getAccountRecord(accountId);
    if (!record?.authSnapshot) {
      throw new Error(`未找到已保存账号的凭据快照: ${accountId}`);
    }
    const authFingerprint = crypto
      .createHash("sha256")
      .update(JSON.stringify(record.authSnapshot))
      .digest("hex")
      .slice(0, 16);

    const existing = this.entries.get(accountId);
    if (existing && !existing.bridge.closing && existing.authFingerprint === authFingerprint) {
      return { bridge: existing.bridge, accountId, isHost: false };
    }
    if (existing) {
      await existing.bridge.close().catch(() => {});
      this.entries.delete(accountId);
    }

    if (!this.host.dataDir) {
      throw new Error("跨账号并发池需要配置 dataDir");
    }
    const poolRoot = path.join(this.host.dataDir, "account-homes", accountHomeDirName(accountId));
    await fsp.mkdir(poolRoot, { recursive: true });
    if (typeof accountManager._prepareIsolatedLoginHome === "function") {
      await accountManager._prepareIsolatedLoginHome(poolRoot);
    }
    const authPath = path.join(poolRoot, "auth.json");
    await writeJsonSecure(authPath, record.authSnapshot);

    const subBridge = this.createSubBridge({
      accountId,
      codexHome: poolRoot,
      dataDir: this.host.dataDir,
      defaultCwd: this.host.defaultCwd,
      pluginSettings: structuredClone(this.host.pluginSettings || {}),
      hostSwarmManager: this.host.swarmManager,
      hostBoardMcpServer: this.host.boardMcpServer,
      hostCoordinatorNotifier: this.host.coordinatorNotifier,
    });
    // 若子 Bridge 刷新了 OAuth 令牌，尽力回写账号库快照以便下次复用
    const origClose = subBridge.close?.bind(subBridge);
    if (origClose) {
      subBridge.close = async () => {
        try {
          if (fs.existsSync(authPath)) {
            const refreshed = JSON.parse(await fsp.readFile(authPath, "utf-8"));
            if (JSON.stringify(refreshed) !== JSON.stringify(record.authSnapshot)) {
              await accountManager.updateAccountRateLimits(accountId, record.lastRateLimits || { planType: record.planType }, { authSnapshot: refreshed }).catch(() => {});
            }
          }
        } catch {
          // 忽略凭据回读错误
        }
        return origClose();
      };
    }

    this.entries.set(accountId, { accountId, codexHome: poolRoot, bridge: subBridge, authFingerprint });
    return { bridge: subBridge, accountId, isHost: false };
  }

  /**
   * 汇总账号池运行状态（脱敏，绝不包含 token）。
   */
  snapshot() {
    return {
      pooledAccounts: Array.from(this.entries.values()).map((e) => ({
        accountId: e.accountId,
        activeLoads: this.activeLoads.get(e.accountId) || 0,
        coolingDown: this.isCoolingDown(e.accountId),
      })),
      cooldowns: Array.from(this.cooldownUntil.entries())
        .filter(([, until]) => until > Date.now())
        .map(([accountId, until]) => ({ accountId, until })),
    };
  }

  /**
   * 优雅关闭所有子账号 Bridge。
   */
  async close() {
    const closing = Array.from(this.entries.values()).map((e) =>
      e.bridge.close().catch(() => {}),
    );
    await Promise.allSettled(closing);
    this.entries.clear();
    this.sessionOwners.clear();
    this.activeLoads.clear();
  }
}
