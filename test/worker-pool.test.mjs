// 跨账号并发 Worker 池单元测试：覆盖额度均衡挑选、冷却排除、隔离 CODEX_HOME 子 Bridge 与租约管理。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkerAccountPool, estimateAccountRemainingPct } from "../server/worker-pool.mjs";

test("estimateAccountRemainingPct 与 auto_balance 优先选剩余额度更高账号并尊重冷却", async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "worker-pool-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));

  const records = new Map([
    [
      "acct_a",
      {
        id: "acct_a",
        planType: "plus",
        lastRateLimits: { primary: { usedPercent: 90 }, secondary: { usedPercent: 20 } },
        authSnapshot: { OPENAI_API_KEY: "sk-test-a" },
      },
    ],
    [
      "acct_b",
      {
        id: "acct_b",
        planType: "plus",
        lastRateLimits: { primary: { usedPercent: 15 }, secondary: { usedPercent: 10 } },
        authSnapshot: { OPENAI_API_KEY: "sk-test-b" },
      },
    ],
  ]);

  assert.equal(estimateAccountRemainingPct(records.get("acct_a")), 10);
  assert.equal(estimateAccountRemainingPct(records.get("acct_b")), 85);

  const createdHomes = [];
  const hostBridge = {
    dataDir,
    defaultCwd: dataDir,
    pluginSettings: {},
    sessions: new Map(),
    accountManager: {
      async listAccounts() {
        return {
          currentAccountKey: "acct_a",
          accounts: Array.from(records.values()),
        };
      },
      async getAccountRecord(id) {
        return records.get(id) || null;
      },
      async _prepareIsolatedLoginHome(dir) {
        await fs.mkdir(dir, { recursive: true });
      },
      async updateAccountRateLimits() {},
    },
  };

  const pool = new WorkerAccountPool({
    hostBridge,
    createSubBridge: (opts) => {
      createdHomes.push(opts.codexHome);
      return {
        closing: false,
        sessions: new Map(),
        async close() {
          this.closing = true;
        },
      };
    },
  });
  t.after(() => pool.close());

  const best = await pool.selectAccount({ strategy: "auto_balance" });
  assert.equal(best, "acct_b");

  // 为非主账号 acct_b 创建隔离子 Bridge，auth.json 应写入独立目录
  const picked = await pool.getOrCreateBridge("acct_b");
  assert.equal(picked.isHost, false);
  assert.equal(createdHomes.length, 1);
  const authWritten = JSON.parse(await fs.readFile(path.join(createdHomes[0], "auth.json"), "utf-8"));
  assert.equal(authWritten.OPENAI_API_KEY, "sk-test-b");

  // 绑定会话与租约后，透明路由应指向子 Bridge
  pool.bindSession("sess_b", "acct_b", picked.bridge);
  assert.equal(pool.getBridgeForSession("sess_b"), picked.bridge);
  assert.equal(pool.isPooledSession("sess_b"), true);
  pool.acquireLease("acct_b");
  assert.equal(pool.snapshot().pooledAccounts[0].activeLoads, 1);
  pool.releaseLease("acct_b");
  assert.equal(pool.snapshot().pooledAccounts[0].activeLoads, 0);

  // acct_b 进入冷却后，应排除它并回退到 acct_a
  pool.markCooldown("acct_b", 60_000);
  const fallback = await pool.selectAccount({ strategy: "auto_balance" });
  assert.equal(fallback, "acct_a");
});
