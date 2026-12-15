// 模型视图只投影需要的信息，不修改供侧边栏查看的原始快照。
const fields = ["RESULT", "CHANGES", "VERIFY", "RISKS", "NEXT"];
const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

// 长结论保留尾部，目标和路径则保留开头。
export function clip(text, limit, tail = false) {
  const s = String(text ?? "").trim();
  if (limit <= 0) return "";
  if (s.length <= limit) return s;
  if (limit === 1) return "…";
  return tail ? "…" + s.slice(1 - limit) : s.slice(0, limit - 1) + "…";
}

// 只接受完整的末组五行卡。普通回复从后向前找证据，工具标题不能证明验证成功。
export function turnCard(summary = {}, error = "", stopReason = "") {
  const text = String(summary?.assistantText || "").trim();
  const lines = text.split(/\r?\n/).map(clean).filter(Boolean);
  const parsed = {};
  for (const line of lines.slice(-5)) {
    const match = line.replace(/\*\*/g, "").match(/^(?:[-•]\s*)?(RESULT|CHANGES|VERIFY|RISKS|NEXT)\s*[:：|｜\s]\s*(.+)$/i);
    if (match) parsed[match[1].toUpperCase()] = clean(match[2]);
  }
  const facts = lines.slice(-100).flatMap((line) => line.split(/(?<=[。！？；])/)).map(clean).filter(Boolean);
  const last = (re) => clean(facts.findLast((line) => re.test(line)));
  const files = summary?.modifiedFiles || [];
  const images = summary?.generatedImages || [];
  const changesSummary = files.length
    ? files.length + " 个文件 " + files.slice(0, 3).join(", ")
    : images.length
      ? "生成 " + images.length + " 张图片 " + images.slice(0, 2).map((img) => img.path || img.name || "image").join(", ")
      : "未记录文件变更";
  const card = fields.every((k) => parsed[k]) ? parsed : {
    RESULT: last(/^(?:结论|结果|总结|最终|已完成|修复完成|result|done|blocked)/i) || lines.at(-1) || "暂无结论",
    CHANGES: changesSummary,
    VERIFY: last(/^(?!下一步|建议|风险|next|risk).*(验证|验收|测试|构建|编译|通过|test|build|verif)/i) || "未提供验证证据",
    RISKS: last(/风险|限制|未验证|未运行|未完成|未通过|阻塞|失败|异常|risk|fail|block|error/i) || "未说明",
    NEXT: last(/下一步|建议|待办|请继续|next/i) || "按需核验",
  };
  // 传输终态优先于模型自报的成功信息。
  if (error || (stopReason && stopReason !== "end_turn")) {
    card.RESULT = "回合中断 " + (stopReason || "");
    card.RISKS = error || stopReason;
    card.NEXT = "核对中断原因后继续";
  }
  return Object.fromEntries(fields.map((k) => [k, clip(clean(card[k]), 78, k !== "CHANGES")]));
}

export function cardText(card) {
  return fields.map((k) => k + " " + card[k]).join("\n");
}

// 按序列化后的体积限制可变内容。身份字段单独保留，审批对象不截断后冒充完整请求。
export function sessionView(snap, { view = "card", turnId, afterEventSeq, maxTimelineItems = 120, maxChars } = {}) {
  const limit = maxChars ?? (view === "full" ? Infinity : view === "card" ? 1200 : 6000);
  const current = !turnId || turnId === snap.lastTurnId;
  const rows = snap.timeline.filter((i) => !turnId || i.turnId === turnId);
  const items = rows.filter((i) => afterEventSeq == null || i.eventSeq > afterEventSeq);
  const base = {
    sessionId: snap.sessionId, title: clip(snap.title, 80), turnId: turnId ?? snap.lastTurnId, lastTurnId: snap.lastTurnId,
    eventSeq: snap.eventSeq, status: snap.status, requestedMode: snap.requestedMode,
    effectiveMode: snap.effectiveMode, modes: { currentModeId: snap.effectiveMode },
    pendingPermissionCount: current ? snap.pendingPermissions.length : 0,
  };
  if (!current && !rows.length) return { ...base, status: "turn_not_found" };
  if (afterEventSeq != null && afterEventSeq >= snap.eventSeq) return { ...base, unchanged: true };
  // 旧回合从带归属的时间线重建，禁止回退到其他回合的摘要。
  const selected = turnId ? rows : rows.filter((i) => !snap.lastTurnId || i.turnId === snap.lastTurnId);
  const summary = (current && snap.lastTurnSummary) || {
    assistantText: selected.filter((i) => i.kind === "assistant").map((i) => i.text).join("\n"),
    modifiedFiles: [...new Set(selected.flatMap((i) => [
      ...(i.content || []).filter((c) => c.type === "diff").map((c) => c.path),
      ...(["edit", "move", "delete"].includes(i.toolKind) ? (i.locations || []).map((l) => l.path) : []),
    ]).filter(Boolean))],
    generatedImages: selected.flatMap((i) => {
      if (i.kind === "assistant" && Array.isArray(i.images)) return i.images;
      if (i.kind === "tool_call" && i.status !== "failed" && i.toolKind !== "read" && !/^view\s+image\b/i.test(String(i.title || "").trim())) {
        return (i.content || []).filter((c) => c?.type === "image");
      }
      return [];
    }),
  };
  const card = turnCard(summary, current && snap.lastError, current && snap.lastStopReason);
  const result = { ...base };
  const budget = () => Math.max(0, limit - JSON.stringify(result).length - 48);
  function addList(key, entries, newest = false) {
    result[key] = [];
    let remaining = budget();
    for (const item of newest ? entries.slice().reverse() : entries) {
      const cost = JSON.stringify(item).length + 1;
      if (cost > remaining) {
        result.truncated = true;
        break;
      }
      result[key].push(item);
      remaining -= cost;
    }
    if (newest) result[key].reverse();
  }
  if (view === "full") {
    const full = { ...snap, ...base, title: snap.title, modes: snap.modes, timeline: items.slice(-maxTimelineItems),
      lastTurnSummary: summary, pendingPermissions: current ? snap.pendingPermissions : [],
      lastError: current ? snap.lastError : null, lastStopReason: current ? snap.lastStopReason : null };
    if (items.length > maxTimelineItems) full.truncated = true;
    if (limit === Infinity || JSON.stringify(full).length <= limit) return full;
    result.truncated = true;
    addList("timeline", full.timeline, true);
  } else if (view === "timeline") {
    if (items.length > maxTimelineItems) result.truncated = true;
    addList("timeline", items.slice(-maxTimelineItems).map(({ id, turnId, eventSeq, kind, text, title, status, deliveryStatus }) =>
      ({ id, turnId, eventSeq, kind, text: text && clip(text, Math.min(1500, budget() / 2), true), title, status, deliveryStatus })), true);
  } else if (view === "permissions") {
    addList("pendingPermissions", current ? snap.pendingPermissions : []);
  } else if (view === "files") {
    addList("modifiedFiles", summary.modifiedFiles || []);
    if (Array.isArray(summary.generatedImages) && summary.generatedImages.length > 0) {
      addList("generatedImages", summary.generatedImages);
    }
  } else if (view === "verification") {
    result.verification = card.VERIFY;
    result.risks = card.RISKS;
  } else if (view === "final") {
    const final = selected.findLast((i) => i.kind === "assistant")?.text || summary.assistantText || "";
    if (Array.isArray(summary.generatedImages) && summary.generatedImages.length > 0) {
      result.generatedImages = summary.generatedImages.slice(0, 8).map((img) => ({
        name: img.name,
        path: img.path || img.uri || "",
        mimeType: img.mimeType,
      }));
    }
    // 转义换行、引号等也占用 JSON 预算，收缩内容时保留最终结论。
    let size = Math.min(final.length, budget());
    result.assistantText = clip(final, size, true);
    while (size > 0 && JSON.stringify(result).length + 18 > limit) {
      size = Math.floor(size * 0.8);
      result.assistantText = clip(final, size, true);
    }
    if (result.assistantText !== final) result.truncated = true;
  } else if (view === "status") {
    result.worktree = snap.worktree;
    result.lastError = current ? clip(snap.lastError, 300, true) : null;
  } else {
    result.card = card;
    // 预算偏小时优先缩短各字段，避免因一行过长丢失整张卡。
    for (let n = 60; n >= 6 && JSON.stringify(result).length > limit; n -= 6) {
      result.truncated = true;
      result.card = Object.fromEntries(fields.map((k) => [k, clip(card[k], n, k !== "CHANGES")]));
    }
  }
  if (JSON.stringify(result).length <= limit) return result;
  return { ...base, truncated: true };
}

// 接力只带当前任务、已送达的纠偏和可执行的下一步，账号及历史路径留给显式完整视图。
export function compactHandover(snap, goals, updates, modifiedFiles, lastError, recommendedModelId) {
  const delivered = snap.timeline.filter((i) => i.kind === "user" && (!i.steering || i.deliveryStatus === "delivered"));
  const start = delivered.findLastIndex((i) => !i.steering);
  const task = delivered.slice(Math.max(0, start)).map((i) => i.text).filter(Boolean);
  const goal = task[0] || goals.at(-1) || snap.title;
  const changes = task.slice(1).slice(-3).map((s) => clip(clean(s), 130, true));
  const scope = (task.length ? task : [goal]).flatMap((t) => String(t).split(/\r?\n/)).filter((s) => /范围|约束|限制|禁止|仅限|scope/i.test(s));
  const card = turnCard({ assistantText: updates.slice(-3).join("\n"), modifiedFiles });
  const lines = [
    "目标 " + clip(clean(goal), 260),
    changes.length ? "后续修订优先 " + changes.join(" / ") : "",
    "范围 " + clip(clean(scope.join(" ")), 180, true) + " " + clip(snap.worktree?.branch || snap.cwd, 150, true),
    "状态 " + snap.status + " " + card.RESULT + " " + card.CHANGES,
    "验证 " + card.VERIFY,
    "阻塞与风险 " + (lastError ? clip(clean(lastError), 180, true) + " " : "") + card.RISKS,
    "下一步 " + card.NEXT,
  ];
  // 历史报错也可能回显原账号及日志位置。
  let handoverText = lines.filter(Boolean).join("\n");
  for (const value of [snap.accountEmail, snap.rolloutPath]) {
    if (value) handoverText = handoverText.replaceAll(value, "[已省略]");
  }
  return { sessionId: snap.sessionId, cwd: snap.cwd, recommendedModelId, handoverText };
}
