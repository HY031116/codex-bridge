// server/worktree.mjs 单元测试：在临时 Git 仓库中验证隔离 Worktree 的创建、状态检视与清理流程。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  cleanupWorktree,
  createIsolatedWorktree,
  getWorktreeStatus,
} from "../server/worktree.mjs";

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

test("Git Worktree 隔离创建、状态差异检视与清理流程", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codex-wt-test-"));
  const repoDir = path.join(tempRoot, "repo");
  const dataDir = path.join(tempRoot, "data");
  await fs.mkdir(repoDir, { recursive: true });

  try {
    // 复用已有历史，所有临时分支和工作树仅在测试目录创建。
    git(["clone", "--local", "--shared", process.cwd(), "."], repoDir);
    const original = await fs.readFile(path.join(repoDir, "README.md"), "utf8");

    // 两个未跟踪文件不能折叠成一个目录，也不能混入新工作树。
    const baseCommit = git(["rev-parse", "HEAD"], repoDir).trim();
    await fs.mkdir(path.join(repoDir, "draft"));
    await fs.writeFile(path.join(repoDir, "draft", "a.txt"), "a");
    await fs.writeFile(path.join(repoDir, "draft", "b.txt"), "b");
    const wt = await createIsolatedWorktree({
      repoDir,
      dataDir,
      title: "并行测试",
      branch: "codex/test-isolation",
      setupCommand: "node -e \"require('fs').writeFileSync('setup-ok.txt','ready')\"",
    });
    assert.equal(wt.branch, "codex/test-isolation");
    assert.equal(wt.sourceDirty, true);
    assert.equal(wt.sourceUncommittedFilesCount, 2);
    assert.equal(wt.baseCommit, baseCommit);
    assert.equal(wt.setupResult?.ok, true);
    assert.equal(await fs.readFile(path.join(wt.worktreePath, "setup-ok.txt"), "utf-8"), "ready");
    await assert.rejects(fs.access(path.join(wt.worktreePath, "draft")), { code: "ENOENT" });
    assert.ok(wt.worktreePath.startsWith(path.join(dataDir, "worktrees")));

    // 在隔离 worktree 内修改文件，不应影响主仓库工作区
    await fs.writeFile(path.join(wt.worktreePath, "README.md"), "# Modified in worktree\n", "utf-8");
    const mainReadme = await fs.readFile(path.join(repoDir, "README.md"), "utf-8");
    assert.equal(mainReadme, original);

    const status = await getWorktreeStatus(wt);
    assert.equal(status.exists, true);
    assert.equal(status.baseCommit, baseCommit);
    assert.equal(status.sourceUncommittedFilesCount, 2);
    assert.match(status.statusShort, /M README\.md/);
    assert.match(status.workingDiffStat, /README\.md/);

    const cleaned = await cleanupWorktree({
      ...wt,
      deleteBranch: true,
      force: true,
    });
    assert.equal(cleaned.removed, true);
    assert.equal(cleaned.branchDeleted, true);

    const statusAfter = await getWorktreeStatus(wt);
    assert.equal(statusAfter.exists, false);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
