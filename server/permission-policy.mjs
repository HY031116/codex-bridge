// 审批策略只处理可验证的结构化操作，不解析命令标题，也不扩展执行器的权限。
import fs from "node:fs";
import path from "node:path";

// 策略来自宿主进程，工作区内容、聊天消息和会话参数都不能改写它。
export function hostPolicy() {
  try {
    return JSON.parse(process.env.CODEX_BRIDGE_PERMISSION_POLICY || "{}");
  } catch {
    return {};
  }
}

// 仅接受已存在的普通文件，逐层拒绝符号链接、目录联接和多硬链接。
// 文件系统最终隔离仍由宿主保证，无法保证时应保持观察模式。
function scopedFile(cwd, target) {
  if (typeof target !== "string" || !path.isAbsolute(target) || !path.isAbsolute(cwd) ||
      path.normalize(target) !== target || /^[\\/]{2}/.test(target)) return false;
  const relative = path.relative(cwd, target);
  if (!relative || path.isAbsolute(relative) || relative.startsWith("..")) return false;
  const parts = relative.split(path.sep);
  if (parts.some((part) => !part || part.startsWith(".") || /[:*?"<>|\x00-\x1f]|[. ]$/.test(part))) return false;
  if (/(?:secret|credential|password|token|private|\.pem$|\.key$|\.pfx$)/i.test(relative)) return false;
  try {
    if (fs.realpathSync.native(cwd) !== cwd) return false;
    let current = cwd;
    for (const part of parts) {
      current = path.join(current, part);
      if (fs.lstatSync(current).isSymbolicLink()) return false;
    }
    const stat = fs.statSync(current);
    return stat.isFile() && stat.nlink === 1 && fs.realpathSync.native(current) === target;
  } catch {
    return false;
  }
}

// 选项的种类和标识都必须是已知的单次语义。歧义选项留在原有审批流程内。
function singleOption(options, kind) {
  const matches = options.filter((o) => o.kind === kind || o.optionId === kind);
  return matches.length === 1 && matches[0].kind === kind && matches[0].optionId === kind;
}

function classify(session, params, files) {
  const call = params.toolCall || {};
  const input = call.rawInput;
  const mode = session.modes?.currentModeId;
  if (mode === "read-only" && ["edit", "move", "delete"].includes(call.kind)) return "deny_write";
  if (call.kind === "execute") return "review_execution";
  if (!["read-only", "workspace-write", "agent"].includes(mode) || call.kind !== "read" ||
      call.name !== "read_file" || !call.toolCallId || call._meta || params._meta ||
      call.content?.length || call.rawOutput != null ||
      !input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).length !== 1 || !Object.hasOwn(input, "path") ||
      !Array.isArray(call.locations) || call.locations.length !== 1 ||
      call.locations[0]?.path !== input.path) return "review_shape";
  if (!singleOption(params.options || [], "allow_once")) return "review_options";
  if (!scopedFile(session.cwd, input.path)) return "review_scope";
  return files.has(input.path) ? "allow_read" : "unlisted_read";
}

export class PermissionPolicy {
  constructor(config = {}) {
    this.mode = ["off", "observe", "enforce"].includes(config?.mode) ? config.mode : "observe";
    this.files = new Set(Array.isArray(config?.readFiles) ? config.readFiles.filter((f) => typeof f === "string") : []);
    this.counts = {};
  }

  // 仅累计固定枚举桶，绝不保存路径、命令、载荷键名、账号或任意工具提供的字符串。
  evaluate(session, params) {
    if (this.mode === "off") return null;
    const reason = classify(session, params, this.files);
    this.counts[reason] = (this.counts[reason] || 0) + 1;
    if (this.mode !== "enforce") return null;
    if (reason === "allow_read") return { outcome: "selected", optionId: "allow_once" };
    if (reason === "deny_write") {
      return singleOption(params.options || [], "reject_once")
        ? { outcome: "selected", optionId: "reject_once" } : { outcome: "cancelled" };
    }
    return null;
  }

  snapshot() {
    return { mode: this.mode, counts: { ...this.counts } };
  }
}
