// 多账号管理模块单元测试：验证账号快照同步、JWT 脱敏解析、CC Switch 同步导入、API Key 新增、备注重命名与一键切换重连。
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AGENT_METHODS,
  PROTOCOL_VERSION,
  agent as createAcpAgent,
} from "@agentclientprotocol/sdk";
import {
  AccountManager,
  decodeJwtDisplayClaims,
  extractAccountMetaFromAuthSnapshot,
} from "../server/account-manager.mjs";
import { CodexAcpBridge, readDiskAuthFingerprint } from "../server/acp-client.mjs";

function makeFakeJwt(payload) {
  const hdr = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${hdr}.${body}.sig`;
}

test("AccountManager 正确解析 JWT 脱敏声明、同步 CC Switch 账号并安全切换 auth.json", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-acct-data-"));
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "codex-acct-home-"));
  const ccSwitchDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-acct-cc-"));

  try {
    const jwtA = makeFakeJwt({
      email: "userA@example.com",
      "https://api.openai.com/auth": {
        chatgpt_plan_type: "plus",
        chatgpt_account_id: "uuid-acct-A",
      },
    });
    const jwtB = makeFakeJwt({
      email: "userB@example.com",
      "https://api.openai.com/auth": {
        chatgpt_plan_type: "pro",
        chatgpt_account_id: "uuid-acct-B",
      },
    });

    const claimsA = decodeJwtDisplayClaims(jwtA);
    assert.equal(claimsA.email, "userA@example.com");
    assert.equal(claimsA.planType, "plus");
    assert.equal(claimsA.accountId, "uuid-acct-A");

    // 写入当前激活账号 A 到 ~/.codex/auth.json
    await fs.writeFile(
      path.join(codexHome, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: {
          id_token: jwtA,
          access_token: "acc_token_A_secret",
          refresh_token: "ref_token_A_secret",
          account_id: "uuid-acct-A",
        },
        last_refresh: "2026-12-14T10:00:00Z",
      }),
      "utf-8",
    );

    // 写入 CC Switch 账号 B 到 codex_oauth_auth.json
    await fs.writeFile(
      path.join(ccSwitchDir, "codex_oauth_auth.json"),
      JSON.stringify({
        version: 1,
        accounts: {
          "uuid-acct-B": {
            account_id: "uuid-acct-B",
            chatgpt_account_id: "uuid-acct-B",
            email: "userB@example.com",
            id_token: jwtB,
            refresh_token: "ref_token_B_secret",
            token_updated_at_ms: Date.now(),
          },
        },
      }),
      "utf-8",
    );

    const mgr = new AccountManager({
      dataDir,
      getCodexHome: () => codexHome,
      ccSwitchDir,
    });

    const list1 = await mgr.listAccounts({
      rateLimits: { planType: "plus", primary: { windowLabel: "5h", leftPercent: 12 } },
    });
    assert.equal(list1.hasCcSwitch, true);
    assert.equal(list1.accounts.length, 1);
    assert.equal(list1.accounts[0].isActive, true);
    assert.equal(list1.accounts[0].lastRateLimits.primary.leftPercent, 12);
    // 绝不泄露任何 token 到公开列表中
    assert.equal(JSON.stringify(list1).includes("secret"), false);

    // 导入 CC Switch
    const imported = await mgr.importFromCcSwitch();
    assert.equal(imported.importedCount, 1);
    assert.equal(imported.totalCount, 2);

    // 新增 API Key 账号与备注重命名
    const addedKey = await mgr.addAccountWithApiKey({
      apiKey: "sk-test-1234567890abcdef",
      alias: "公司备用",
    });
    assert.match(addedKey.label, /公司备用/);

    const renamed = await mgr.renameAccount({ id: "chatgpt:uuid-acct-B", alias: "主力 Pro" });
    assert.match(renamed.label, /主力 Pro/);

    // 切换到账号 B，应更新 ~/.codex/auth.json
    const sw = await mgr.switchToAccount("chatgpt:uuid-acct-B");
    assert.equal(sw.accountId, "uuid-acct-B");
    const diskAuth = JSON.parse(await fs.readFile(path.join(codexHome, "auth.json"), "utf-8"));
    assert.equal(diskAuth.tokens.account_id, "uuid-acct-B");
    assert.equal(diskAuth.tokens.refresh_token, "ref_token_B_secret");

    const list2 = await mgr.listAccounts();
    const acctB = list2.accounts.find((a) => a.id === "chatgpt:uuid-acct-B");
    assert.equal(acctB.isActive, true);
    assert.equal(list2.accounts.find((a) => a.id === "chatgpt:uuid-acct-A").isActive, false);

    // 移除 API Key 账号
    const rem = await mgr.removeAccount({ id: addedKey.id });
    assert.equal(rem.removed, true);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(codexHome, { recursive: true, force: true });
    await fs.rm(ccSwitchDir, { recursive: true, force: true });
  }
});

test("CodexAcpBridge.switchManagedAccount 切换账号并自动重启连接刷新模型与隔离会话", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-sw-data-"));
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-sw-home-"));

  try {
    const jwtA = makeFakeJwt({
      email: "a@example.com",
      "https://api.openai.com/auth": { chatgpt_plan_type: "plus", chatgpt_account_id: "uuid-A" },
    });
    const jwtB = makeFakeJwt({
      email: "b@example.com",
      "https://api.openai.com/auth": { chatgpt_plan_type: "pro", chatgpt_account_id: "uuid-B" },
    });

    await fs.writeFile(
      path.join(codexHome, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { id_token: jwtA, access_token: "a1", refresh_token: "r1", account_id: "uuid-A" },
      }),
      "utf-8",
    );

    const createStream = () => {
      const clientToAgent = new TransformStream();
      const agentToClient = new TransformStream();
      const mockAgent = createAcpAgent({ name: "mock-switch-agent" });

      mockAgent.onRequest(AGENT_METHODS.initialize, async () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: "mock-codex", version: "1.0.0" },
        agentCapabilities: {},
      }));
      mockAgent.onRequest("authentication/status", undefined, async () => {
        const disk = JSON.parse(await fs.readFile(path.join(codexHome, "auth.json"), "utf-8"));
        const claims = decodeJwtDisplayClaims(disk.tokens.id_token);
        return { type: "chat-gpt", email: claims.email };
      });
      mockAgent.onRequest("session/options", undefined, async () => ({
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gpt-5.3-codex",
            options: [{ value: "gpt-5.3-codex", name: "GPT-5.3 Codex" }],
          },
        ],
        modes: { currentModeId: "agent", availableModes: [{ id: "agent", name: "Agent" }] },
      }));
      mockAgent.onRequest(AGENT_METHODS.session_new, async () => ({
        sessionId: "sess_from_A",
        modes: { currentModeId: "agent", availableModes: [{ id: "agent", name: "Agent" }] },
        models: { currentModelId: "gpt-5.3-codex", availableModels: [{ modelId: "gpt-5.3-codex", name: "GPT-5.3 Codex" }] },
        configOptions: [],
      }));
      mockAgent.onRequest(AGENT_METHODS.session_list, async () => ({ sessions: [] }));
      mockAgent.onRequest(AGENT_METHODS.session_set_config_option, async () => ({}));

      const conn = mockAgent.connect({
        readable: clientToAgent.readable,
        writable: agentToClient.writable,
      });
      return {
        stream: { readable: agentToClient.readable, writable: clientToAgent.writable },
        dispose: () => conn.close(),
      };
    };

    const bridge = new CodexAcpBridge({
      dataDir,
      codexHome,
      defaultCwd: process.cwd(),
      createStream,
    });

    try {
      await bridge.getAuthStatus({ refresh: true });
      await bridge.startSession({ title: "账号 A 会话" });

      // 往保险库写入第二个账号 B
      const metaB = extractAccountMetaFromAuthSnapshot({
        auth_mode: "chatgpt",
        tokens: { id_token: jwtB, access_token: "b1", refresh_token: "r2", account_id: "uuid-B" },
      });
      assert.equal(metaB.id, "chatgpt:uuid-B");
      await bridge.accountManager.load();
      bridge.accountManager.accounts.set(metaB.id, {
        id: metaB.id,
        accountId: metaB.accountId,
        authMode: "chatgpt",
        email: metaB.email,
        planType: metaB.planType,
        alias: "Pro 备号",
        source: "login",
        addedAt: Date.now(),
        lastUsedAt: Date.now(),
        authSnapshot: {
          auth_mode: "chatgpt",
          tokens: { id_token: jwtB, access_token: "b1", refresh_token: "r2", account_id: "uuid-B" },
        },
      });
      await bridge.accountManager.save();

      // 按备注名一键切换
      const swRes = await bridge.switchManagedAccount({ query: "Pro 备号" });
      assert.equal(swRes.switched.accountId, "uuid-B");
      assert.equal(swRes.reconnected.authStatus.email, "b@example.com");

      // 切换后旧账号 A 会话被自动标记为跨账号
      const list = await bridge.listSessions();
      assert.equal(list.currentAccountId, "uuid-B");
      assert.equal(list.otherAccountCount, 1);
      assert.equal(list.activeSessionId, null);

      // 桌面端遗留的 .codex-global-state.json（旧 accountId=uuid-A）不应覆盖 auth.json 的指纹引发误报切号
      await fs.writeFile(
        path.join(codexHome, ".codex-global-state.json"),
        JSON.stringify({
          "electron-renderer-content-owner": "owner1",
          "electron-owner-atoms:owner1": {
            "local-document-identity": { accountId: "uuid-A" },
          },
        }),
        "utf-8",
      );
      bridge.connectedAuthFingerprint = readDiskAuthFingerprint(codexHome)?.fingerprint || null;
      assert.equal(bridge._hasDiskAuthChanged(), false);

      // API Key 切换后 readDiskAuthFingerprint 应生成与 AccountManager 一致的 apikey:<hash> 标识
      const apiMeta = extractAccountMetaFromAuthSnapshot({
        auth_mode: "apikey",
        OPENAI_API_KEY: "sk-demo-key-987654321",
      });
      await fs.writeFile(
        path.join(codexHome, "auth.json"),
        JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-demo-key-987654321" }),
        "utf-8",
      );
      const apiFp = readDiskAuthFingerprint(codexHome);
      assert.equal(apiFp?.accountId, apiMeta?.accountId);
    } finally {
      await bridge.close();
    }
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(codexHome, { recursive: true, force: true });
  }
});

test("AccountManager 支持在隔离目录探测各账号额度、回写更新凭据与重置时间", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-quota-data-"));
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "codex-quota-home-"));

  try {
    const jwtA = makeFakeJwt({
      email: "active@example.com",
      "https://api.openai.com/auth": { chatgpt_plan_type: "plus", chatgpt_account_id: "uuid-active" },
    });
    const jwtB = makeFakeJwt({
      email: "backup@example.com",
      "https://api.openai.com/auth": { chatgpt_plan_type: "pro", chatgpt_account_id: "uuid-backup" },
    });

    await fs.writeFile(
      path.join(codexHome, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { id_token: jwtA, access_token: "tok-a", refresh_token: "ref-a", account_id: "uuid-active" },
      }),
      "utf-8",
    );

    const createStream = () => {
      const clientToAgent = new TransformStream();
      const agentToClient = new TransformStream();
      const mockAgent = createAcpAgent({ name: "mock-codex" });
      mockAgent.onRequest(AGENT_METHODS.initialize, async () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: "mock-codex", version: "1.0.0" },
        agentCapabilities: {},
      }));
      mockAgent.onRequest("authentication/status", undefined, async () => ({
        type: "chat-gpt",
        email: "active@example.com",
      }));
      mockAgent.onRequest("session/options", undefined, async () => ({ configOptions: [], modes: {} }));
      mockAgent.onRequest(AGENT_METHODS.session_list, async () => ({ sessions: [] }));
      const conn = mockAgent.connect({
        readable: clientToAgent.readable,
        writable: agentToClient.writable,
      });
      return {
        stream: { readable: agentToClient.readable, writable: clientToAgent.writable },
        dispose: () => conn.close(),
      };
    };

    const bridge = new CodexAcpBridge({
      dataDir,
      codexHome,
      defaultCwd: process.cwd(),
      createStream,
      readRateLimits: async ({ isActive, accountId }) => {
        if (isActive || accountId === "uuid-active") {
          return {
            ordinaryUsageAllowed: true,
            rateLimits: {
              limitId: "codex",
              planType: "plus",
              primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1800003600 },
              secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1800500000 },
            },
          };
        }
        if (accountId === "uuid-backup") {
          return {
            ordinaryUsageAllowed: false,
            rateLimits: {
              limitId: "codex",
              planType: "pro",
              primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1800009000 },
              secondary: { usedPercent: 55, windowDurationMins: 10080, resetsAt: 1800600000 },
              credits: { hasCredits: true, unlimited: false, balance: "12.50" },
            },
          };
        }
        return null;
      },
    });

    try {
      await bridge.getAuthStatus({ refresh: true });
      await bridge.accountManager.load();

      // 加入备用 ChatGPT 账号和 API Key 账号
      const backupMeta = extractAccountMetaFromAuthSnapshot({
        auth_mode: "chatgpt",
        tokens: { id_token: jwtB, access_token: "tok-b", refresh_token: "ref-b", account_id: "uuid-backup" },
      });
      bridge.accountManager.accounts.set(backupMeta.id, {
        id: backupMeta.id,
        accountId: backupMeta.accountId,
        authMode: "chatgpt",
        email: "backup@example.com",
        planType: "pro",
        alias: "备用Pro",
        source: "login",
        addedAt: Date.now(),
        lastUsedAt: Date.now() - 1000,
        authSnapshot: {
          auth_mode: "chatgpt",
          tokens: { id_token: jwtB, access_token: "tok-b", refresh_token: "ref-b", account_id: "uuid-backup" },
        },
      });
      await bridge.accountManager.addAccountWithApiKey({ apiKey: "sk-test-skip-quota", alias: "API号" });

      // 验证 withIsolatedAccountHome 不会修改主 ~/.codex/auth.json 且可安全回写新 token
      const isolated = await bridge.accountManager.withIsolatedAccountHome(backupMeta.id, async (tmpHome) => {
        const cfg = await fs.readFile(path.join(tmpHome, "config.toml"), "utf-8");
        assert.match(cfg, /cli_auth_credentials_store = "file"/);
        const snap = JSON.parse(await fs.readFile(path.join(tmpHome, "auth.json"), "utf-8"));
        snap.tokens.access_token = "tok-b-refreshed";
        await fs.writeFile(path.join(tmpHome, "auth.json"), JSON.stringify(snap), "utf-8");
        return "ok";
      });
      assert.equal(isolated.result, "ok");
      assert.equal(isolated.refreshedAuthSnapshot?.tokens?.access_token, "tok-b-refreshed");
      const mainAuth = JSON.parse(await fs.readFile(path.join(codexHome, "auth.json"), "utf-8"));
      assert.equal(mainAuth.tokens.access_token, "tok-a");

      // 全量刷新额度应同时刷新当前号和备用 ChatGPT 号，并跳过 API Key 号
      const refreshAll = await bridge.refreshManagedAccountRateLimits();
      assert.equal(refreshAll.refreshedCount, 2);
      assert.equal(refreshAll.skippedCount, 1);
      assert.equal(refreshAll.failedCount, 0);

      const activeRec = refreshAll.accounts.find((a) => a.id === "chatgpt:uuid-active");
      const backupRec = refreshAll.accounts.find((a) => a.id === "chatgpt:uuid-backup");
      assert.equal(activeRec?.lastRateLimits?.primary?.leftPercent, 80);
      assert.equal(activeRec?.lastRateLimits?.primary?.resetsAtMs, 1800003600 * 1000);
      assert.equal(backupRec?.lastRateLimits?.primary?.leftPercent, 0);
      assert.equal(backupRec?.lastRateLimits?.primary?.resetsAtMs, 1800009000 * 1000);
      assert.equal(backupRec?.lastRateLimits?.secondary?.resetsAtMs, 1800600000 * 1000);
      assert.equal(backupRec?.lastRateLimits?.credits?.balance, "12.50");
    } finally {
      await bridge.close();
    }
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(codexHome, { recursive: true, force: true });
  }
});
