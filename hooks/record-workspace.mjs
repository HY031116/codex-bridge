// 生命周期钩子：在 SessionStart / PreInvocation 时记录当前对话工作目录到 PLUGIN_DATA，供 MCP Server 读取。
import fs from "node:fs";
import path from "node:path";

const pluginRoot = path.resolve(process.env.PLUGIN_ROOT || process.cwd());
const pluginData = process.env.PLUGIN_DATA || path.join(pluginRoot, ".data");

let raw = "";
try {
  raw = fs.readFileSync(0, "utf-8");
} catch {
  // 无 stdin 时忽略
}

try {
  const input = raw ? JSON.parse(raw) : {};
  const rawPaths = Array.isArray(input.workspacePaths) ? input.workspacePaths : [];
  const candidates = [...rawPaths, input.cwd].filter(
    (p) => typeof p === "string" && p.trim() && path.resolve(p) !== pluginRoot,
  );
  const deduped = [];
  for (const p of candidates) {
    const resolved = path.resolve(p);
    if (!deduped.some((x) => x.toLowerCase() === resolved.toLowerCase())) {
      deduped.push(resolved);
    }
  }
  if (deduped.length > 0) {
    fs.mkdirSync(pluginData, { recursive: true });
    fs.writeFileSync(
      path.join(pluginData, "workspace-context.json"),
      JSON.stringify(
        {
          conversationId: input.conversationId || null,
          workspacePaths: deduped,
          cwd: deduped[0],
          updatedAt: Date.now(),
        },
        null,
        2,
      ),
      "utf-8",
    );
  }
} catch {
  // 钩子容错：不得阻断宿主执行流
}

process.stdout.write("{}\n");
