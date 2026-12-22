// Codex 控制台前端：严格按宿主实际能力裁剪界面，支持预选模型/推理强度、乐观发送、斜杠命令补全与文件直达。
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

const STARTER_PROMPTS = [
  "只读审查当前工作区最近的改动，列出潜在风险",
  "梳理当前项目的核心架构与入口流程",
  "帮我排查最近遇到的报错并给出修复建议",
];

const FALLBACK_SLASH_COMMANDS = [
  { name: "review", description: "对当前工作区做独立代码审查" },
  { name: "review-branch", description: "审查当前分支相对主分支的改动" },
  { name: "review-commit", description: "审查最近一次提交的改动" },
  { name: "compact", description: "压缩当前 Codex 会话上下文" },
  { name: "plan", description: "进入或查看当前执行计划" },
  { name: "goal", description: "查看或设定当前会话目标" },
  { name: "status", description: "查看当前会话与认证状态" },
  { name: "skills", description: "列出 Codex 可用技能" },
  { name: "mcp", description: "查看已连接的 MCP 服务" },
];

const MODE_META = {
  "workspace-write": { label: "帮我批准", desc: "工作区可写，敏感操作需确认" },
  "read-only": { label: "只读模式", desc: "仅分析与审查，不修改文件" },
  agent: { label: "自动执行", desc: "自动安全审查，常规操作免打扰放行" },
  "agent-full-access": { label: "全权限", desc: "无沙盒限制（高风险）" },
};

const TOOL_KIND_LABELS = {
  execute: "终端",
  edit: "编辑",
  delete: "删除",
  move: "移动",
  read: "读取",
  search: "搜索",
  fetch: "网络",
  think: "思考",
};

const el = {
  shell: document.getElementById("shell"),
  sideBackdrop: document.getElementById("sideBackdrop"),
  sidebarToggleBtn: document.getElementById("sidebarToggleBtn"),
  searchToggleBtn: document.getElementById("searchToggleBtn"),
  sideSearchWrap: document.getElementById("sideSearchWrap"),
  sideSearchInput: document.getElementById("sideSearchInput"),
  sideSearchClearBtn: document.getElementById("sideSearchClearBtn"),
  addProjectWrap: document.getElementById("addProjectWrap"),
  addProjectInput: document.getElementById("addProjectInput"),
  addProjectConfirmBtn: document.getElementById("addProjectConfirmBtn"),
  sideRefreshBtn: document.getElementById("sideRefreshBtn"),
  newThreadBtn: document.getElementById("newThreadBtn"),
  sidebarList: document.getElementById("sidebarList"),
  sideQuota: document.getElementById("sideQuota"),
  quotaPlanBadge: document.getElementById("quotaPlanBadge"),
  quotaSwitchAcctBtn: document.getElementById("quotaSwitchAcctBtn"),
  quotaRefreshBtn: document.getElementById("quotaRefreshBtn"),
  quotaRows: document.getElementById("quotaRows"),
  sideFooter: document.getElementById("sideFooter"),
  accountStatusPill: document.getElementById("accountStatusPill"),
  accountStatusDot: document.getElementById("accountStatusDot"),
  accountStatusLabel: document.getElementById("accountStatusLabel"),
  reconnectBtn: document.getElementById("reconnectBtn"),
  settingsBtn: document.getElementById("settingsBtn"),
  drawerSettingsBtn: document.getElementById("drawerSettingsBtn"),
  settingsModal: document.getElementById("settingsModal"),
  settingsCloseBtn: document.getElementById("settingsCloseBtn"),
  setDefaultMode: document.getElementById("setDefaultMode"),
  setDefaultModel: document.getElementById("setDefaultModel"),
  setDefaultEffort: document.getElementById("setDefaultEffort"),
  setDefaultFastMode: document.getElementById("setDefaultFastMode"),
  setAutoHandoffDefault: document.getElementById("setAutoHandoffDefault"),
  setShowQuota: document.getElementById("setShowQuota"),
  setPermAutoDelegate: document.getElementById("setPermAutoDelegate"),
  setPermAutoDelegateSec: document.getElementById("setPermAutoDelegateSec"),
  settingsRuntimeMeta: document.getElementById("settingsRuntimeMeta"),
  setBinaryOverride: document.getElementById("setBinaryOverride"),
  settingsProjectList: document.getElementById("settingsProjectList"),
  settingsResetBtn: document.getElementById("settingsResetBtn"),
  settingsCancelBtn: document.getElementById("settingsCancelBtn"),
  settingsSaveBtn: document.getElementById("settingsSaveBtn"),
  accountsModal: document.getElementById("accountsModal"),
  accountsCloseBtn: document.getElementById("accountsCloseBtn"),
  accountsDoneBtn: document.getElementById("accountsDoneBtn"),
  acctLoginChatGptBtn: document.getElementById("acctLoginChatGptBtn"),
  acctCancelLoginBtn: document.getElementById("acctCancelLoginBtn"),
  acctToggleApiKeyBtn: document.getElementById("acctToggleApiKeyBtn"),
  acctImportCcSwitchBtn: document.getElementById("acctImportCcSwitchBtn"),
  acctRefreshAllQuotaBtn: document.getElementById("acctRefreshAllQuotaBtn"),
  acctLoginHint: document.getElementById("acctLoginHint"),
  acctBusyBanner: document.getElementById("acctBusyBanner"),
  acctBusyText: document.getElementById("acctBusyText"),
  acctApiKeyForm: document.getElementById("acctApiKeyForm"),
  acctApiKeyInput: document.getElementById("acctApiKeyInput"),
  acctApiKeyAliasInput: document.getElementById("acctApiKeyAliasInput"),
  acctApiKeyCancelBtn: document.getElementById("acctApiKeyCancelBtn"),
  acctApiKeySaveBtn: document.getElementById("acctApiKeySaveBtn"),
  acctList: document.getElementById("acctList"),
  headerTitleText: document.getElementById("headerTitleText"),
  headerProjectBadge: document.getElementById("headerProjectBadge"),
  headerWorktreeBadge: document.getElementById("headerWorktreeBadge"),
  headerOtherAcctBadge: document.getElementById("headerOtherAcctBadge"),
  hostWatchBadge: document.getElementById("hostWatchBadge"),
  headerQuotaPill: document.getElementById("headerQuotaPill"),
  autoHandoffBtn: document.getElementById("autoHandoffBtn"),
  attachCtxBtn: document.getElementById("attachCtxBtn"),
  syncBtn: document.getElementById("syncBtn"),
  configToggleBtn: document.getElementById("configToggleBtn"),
  configDrawer: document.getElementById("configDrawer"),
  closeConfigBtn: document.getElementById("closeConfigBtn"),
  titleInput: document.getElementById("titleInput"),
  renameApplyBtn: document.getElementById("renameApplyBtn"),
  extraConfigControls: document.getElementById("extraConfigControls"),
  forkSessionBtn: document.getElementById("forkSessionBtn"),
  deleteSessionBtn: document.getElementById("deleteSessionBtn"),
  timelineScroll: document.getElementById("timelineScroll"),
  timeline: document.getElementById("timeline"),
  scrollBottomBtn: document.getElementById("scrollBottomBtn"),
  handoverBanner: document.getElementById("handoverBanner"),
  handoverTitle: document.getElementById("handoverTitle"),
  handoverSub: document.getElementById("handoverSub"),
  handoverRelayBtn: document.getElementById("handoverRelayBtn"),
  handoverCopyBtn: document.getElementById("handoverCopyBtn"),
  permBanner: document.getElementById("permBanner"),
  permTitle: document.getElementById("permTitle"),
  permDetail: document.getElementById("permDetail"),
  permActions: document.getElementById("permActions"),
  permCountdownRow: document.getElementById("permCountdownRow"),
  permCountdownText: document.getElementById("permCountdownText"),
  permHoldBtn: document.getElementById("permHoldBtn"),
  composerAttachments: document.getElementById("composerAttachments"),
  timelineArea: document.querySelector(".timeline-area"),
  composerWrap: document.querySelector(".composer-wrap"),
  swarmBackBar: document.getElementById("swarmBackBar"),
  swarmBackLabel: document.getElementById("swarmBackLabel"),
  swarmBackBtn: document.getElementById("swarmBackBtn"),
  swarmView: document.getElementById("swarmView"),
  swarmHero: document.getElementById("swarmHero"),
  swarmPermStrip: document.getElementById("swarmPermStrip"),
  swarmReqStrip: document.getElementById("swarmReqStrip"),
  swarmWorkersCol: document.getElementById("swarmWorkersCol"),
  swarmTasksStrip: document.getElementById("swarmTasksStrip"),
  swarmBoardScroll: document.getElementById("swarmBoardScroll"),
  swarmTargetSelect: document.getElementById("swarmTargetSelect"),
  swarmPostInput: document.getElementById("swarmPostInput"),
  swarmPostBtn: document.getElementById("swarmPostBtn"),
  composerBox: document.querySelector(".composer-box"),
  promptInput: document.getElementById("promptInput"),
  imageFileInput: document.getElementById("imageFileInput"),
  slashBtn: document.getElementById("slashBtn"),
  mentionBtn: document.getElementById("mentionBtn"),
  imageAttachBtn: document.getElementById("imageAttachBtn"),
  timelineSearchToggleBtn: document.getElementById("timelineSearchToggleBtn"),
  changesToggleBtn: document.getElementById("changesToggleBtn"),
  changesCountBadge: document.getElementById("changesCountBadge"),
  changesDrawer: document.getElementById("changesDrawer"),
  changesDrawerTitle: document.getElementById("changesDrawerTitle"),
  changesRefreshBtn: document.getElementById("changesRefreshBtn"),
  changesCompactBtn: document.getElementById("changesCompactBtn"),
  changesReviewBtn: document.getElementById("changesReviewBtn"),
  changesCloseBtn: document.getElementById("changesCloseBtn"),
  changesList: document.getElementById("changesList"),
  changesDiffPreview: document.getElementById("changesDiffPreview"),
  timelineSearchBar: document.getElementById("timelineSearchBar"),
  timelineSearchInput: document.getElementById("timelineSearchInput"),
  timelineSearchCount: document.getElementById("timelineSearchCount"),
  timelineSearchPrevBtn: document.getElementById("timelineSearchPrevBtn"),
  timelineSearchNextBtn: document.getElementById("timelineSearchNextBtn"),
  timelineSearchCloseBtn: document.getElementById("timelineSearchCloseBtn"),
  archiveSessionBtn: document.getElementById("archiveSessionBtn"),
  fastModePill: document.getElementById("fastModePill"),
  projectPickerBtn: document.getElementById("projectPickerBtn"),
  projectPickerLabel: document.getElementById("projectPickerLabel"),
  modePickerBtn: document.getElementById("modePickerBtn"),
  modePickerLabel: document.getElementById("modePickerLabel"),
  modelPickerBtn: document.getElementById("modelPickerBtn"),
  modelPickerLabel: document.getElementById("modelPickerLabel"),
  effortPickerBtn: document.getElementById("effortPickerBtn"),
  effortPickerLabel: document.getElementById("effortPickerLabel"),
  usageText: document.getElementById("usageText"),
  stopBtn: document.getElementById("stopBtn"),
  sendBtn: document.getElementById("sendBtn"),
  popoverMenu: document.getElementById("popoverMenu"),
  imageLightboxModal: document.getElementById("imageLightboxModal"),
  lightboxImg: document.getElementById("lightboxImg"),
  lightboxCloseBtn: document.getElementById("lightboxCloseBtn"),
  toast: document.getElementById("toast"),
};

const state = {
  defaultCwd: "",
  pluginRoot: "",
  workspaceRoots: [],
  selectedCwd: "",
  userPickedCwd: false,
  draftModeId: "agent",
  draftModelId: "",
  draftEffort: "",
  defaultConfigOptions: [],
  sessions: [],
  projectPrefs: {
    pinnedProjects: [],
    hiddenProjects: [],
    collapsedProjects: [],
    projectDefaults: {},
  },
  activeSessionId: null,
  draftingNew: false,
  session: null,
  optimisticUserText: null,
  optimisticImages: [],
  filterText: "",
  editingSessionId: null,
  activePopoverKey: null,
  slashHighlightIdx: 0,
  menuSessionId: null,
  runStartedAt: null,
  runTimerInterval: null,
  pollingTimer: null,
  inFlightPoll: false,
  snapshotSeq: 0,
  lastPermSignature: "",
  respondingPermissionId: null,
  permCountdownTimer: null,
  delegatedPermissionIds: new Set(),
  heldPermissionIds: new Set(),
  connected: false,
  authStatus: null,
  currentAccountId: null,
  otherAccountCount: 0,
  showOtherAccountSessions: false,
  showArchivedSessions: false,
  pendingMentions: [],
  mentionResults: [],
  mentionHighlightIdx: 0,
  mentionQuery: "",
  mentionTimer: null,
  changesOpen: false,
  changesData: null,
  changesSelectedFile: "",
  searchOpen: false,
  searchQuery: "",
  searchHitIdx: 0,
  authStale: false,
  codexBinaryVersion: null,
  codexBinaryPath: null,
  dataDir: null,
  pluginSettings: {
    defaultModeId: "agent",
    defaultModelId: "",
    defaultEffort: "",
    defaultFastMode: false,
    autoHandoffDefault: false,
    showQuota: true,
    permissionAutoDelegateSec: 10,
    codexBinaryOverride: "",
  },
  settingsInitialized: false,
  savingSettings: false,
  rateLimits: null,
  rateLimitsLoading: false,
  backendNeedsReload: false,
  reconnecting: false,
  accountsData: {
    currentAccountKey: null,
    hasCcSwitch: false,
    loginInFlight: false,
    loginStatus: "idle",
    loginError: null,
    loginLastAccount: null,
    accounts: [],
  },
  accountsBusy: false,
  acctQuotaRefreshingAll: false,
  acctQuotaRefreshingIds: new Set(),
  accountsStatusMsg: "",
  accountsErrorMsg: "",
  acctLoginPollTimer: null,
  editingAccountId: null,
  expandedProjectGroups: new Set(),
  handoverInFlight: false,
  autoHydratingSessionId: null,
  loadingSessionId: null,
  submittingPrompt: false,
  canMessageHost: false,
  canUpdateContext: false,
  canOpenLinks: false,
  autoHandoff: false,
  prevSessionStatus: new Map(),
  lastAutoHandoffKey: new Map(),
  lastRenderedSignature: "",
  lastSidebarSignature: "",
  lastRenderedSessionId: null,
  lastFocusSyncAt: 0,
  openDetailKeys: new Set(),
  closedDefaultDetailKeys: new Set(),
  pendingImages: [],
  draftBySession: new Map(),
  imageDataCache: new Map(),
  pendingImageRequests: new Map(),
  hasUnreadBelow: false,
  toastTimer: null,
  swarms: [],
  activeSwarmId: null,
  activeSwarm: null,
  swarmDrillSessionId: null,
  swarmPostTarget: "",
  swarmReplyTo: null,
  swarmBusy: false,
  inFlightSwarmPoll: false,
  lastSwarmHeroSig: "",
  lastSwarmPermSig: "",
  lastSwarmReqSig: "",
  lastSwarmWorkersSig: "",
  lastSwarmTasksSig: "",
  lastSwarmBoardSig: "",
  lastSwarmTargetSig: "",
};

const copyStore = new Map();
let copySeq = 0;

function registerCopyText(text) {
  const id = `cp_${++copySeq}`;
  copyStore.set(id, String(text ?? ""));
  return id;
}

const app = new App({ name: "Codex", version: "1.0.0" }, {});

function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.add("show");
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el.toast.classList.remove("show");
  }, 1900);
}

function isImeComposing(e) {
  return Boolean(e?.isComposing || e?.keyCode === 229);
}

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isImageFilePathUi(target) {
  const clean = String(target || "").split(/[?#]/)[0].trim().toLowerCase();
  return /\.(png|jpe?g|webp|gif|bmp|svg)$/.test(clean);
}

function getImageCacheKey(img) {
  if (!img || typeof img !== "object") return "";
  if (img.imageId) return `id:${img.imageId}`;
  if (img.path) return `path:${img.path}`;
  if (img.uri) return `uri:${img.uri}`;
  return "";
}

function renderImageCardHtml(img, { compact = false } = {}) {
  const key = getImageCacheKey(img);
  const directSrc =
    typeof img?.dataUrl === "string" && /^data:image\//i.test(img.dataUrl)
      ? img.dataUrl
      : typeof img?.uri === "string" && (/^data:image\//i.test(img.uri) || /^https?:\/\//i.test(img.uri))
        ? img.uri
        : "";
  const cached = !directSrc && key ? state.imageDataCache.get(key) : null;
  const resolvedSrc = directSrc || (cached?.status === "ready" ? cached.dataUrl : "");
  const resolvedPath = img?.path || cached?.path || "";
  const displayName = img?.name || (resolvedPath ? folderBaseName(resolvedPath) : "生成图片");

  let frameBody = "";
  if (resolvedSrc) {
    frameBody = `<img class="gen-img-thumb" src="${escapeHtml(resolvedSrc)}" alt="${escapeHtml(displayName)}" title="点击放大查看 · ${escapeHtml(resolvedPath || displayName)}" />`;
  } else if (cached?.status === "error") {
    frameBody = `<div class="gen-img-placeholder">图片加载失败<br/><button type="button" class="mini-btn" data-retry-image-key="${escapeHtml(key)}" data-image-id="${escapeHtml(img?.imageId || "")}" data-image-path="${escapeHtml(img?.path || img?.uri || "")}" style="margin-top:4px">重试加载</button></div>`;
  } else {
    frameBody = `<div class="gen-img-placeholder" data-lazy-image-key="${escapeHtml(key)}" data-image-id="${escapeHtml(img?.imageId || "")}" data-image-path="${escapeHtml(img?.path || img?.uri || "")}">正在加载图片…</div>`;
  }

  const actionsHtml = [];
  if (resolvedPath) {
    const copyPathId = registerCopyText(resolvedPath);
    actionsHtml.push(`<button type="button" class="mini-btn" data-copy-id="${copyPathId}" title="复制图片路径">复制路径</button>`);
    if (state.canMessageHost) {
      actionsHtml.push(`<button type="button" class="mini-btn" data-open-file="${escapeHtml(resolvedPath)}" title="在编辑器中打开图片">打开</button>`);
    }
  }
  const promptHtml =
    !compact && img?.revisedPrompt
      ? `<div class="gen-img-prompt" title="${escapeHtml(img.revisedPrompt)}">${escapeHtml(img.revisedPrompt)}</div>`
      : "";

  return `
    <div class="gen-img-card">
      <div class="gen-img-frame">${frameBody}</div>
      <div class="gen-img-meta">
        <span class="gen-img-name" title="${escapeHtml(resolvedPath || displayName)}">${escapeHtml(displayName)}</span>
        ${actionsHtml.length ? `<span class="gen-img-actions">${actionsHtml.join("")}</span>` : ""}
      </div>
      ${promptHtml}
    </div>
  `;
}

function renderGeneratedImagesCardHtml(images, title = "生成图片") {
  if (!Array.isArray(images) || images.length === 0) return "";
  return `
    <div class="generated-images-card">
      <div class="generated-images-head">
        <span>${escapeHtml(title)} (${images.length})</span>
      </div>
      <div class="generated-images-grid">
        ${images.map((img) => renderImageCardHtml(img)).join("")}
      </div>
    </div>
  `;
}

function updateLazyImageNodes(key, result) {
  const nodes = el.timeline?.querySelectorAll(`[data-lazy-image-key]`) || [];
  for (const node of nodes) {
    if (node.getAttribute("data-lazy-image-key") !== key) continue;
    const isInline = node.hasAttribute("data-inline-md-img");
    if (result?.status === "ready" && result.dataUrl) {
      const alt = node.getAttribute("data-image-alt") || result.name || "image";
      const img = document.createElement("img");
      img.className = isInline ? "md-inline-img" : "gen-img-thumb";
      img.src = result.dataUrl;
      img.alt = alt;
      img.title = `点击放大查看 · ${result.path || alt}`;
      node.replaceWith(img);
    } else if (result?.status === "error") {
      if (isInline) {
        node.textContent = `图片无法预览（${result.name || "文件不存在或无权限"}）`;
      } else {
        const imgId = node.getAttribute("data-image-id") || "";
        const imgPath = node.getAttribute("data-image-path") || "";
        node.innerHTML = "";
        const msg = document.createTextNode("图片加载失败");
        const br = document.createElement("br");
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "mini-btn";
        retry.style.marginTop = "4px";
        retry.setAttribute("data-retry-image-key", key);
        retry.setAttribute("data-image-id", imgId);
        retry.setAttribute("data-image-path", imgPath);
        retry.textContent = "重试加载";
        node.append(msg, br, retry);
      }
    }
  }
}

async function requestImagePreview({ key, imageId, path: imgPath }) {
  if (!key) return;
  const cached = state.imageDataCache.get(key);
  if (cached?.status === "ready" || state.pendingImageRequests.has(key)) return;
  if (state.imageDataCache.size >= 80) {
    const oldest = state.imageDataCache.keys().next().value;
    if (oldest !== undefined) state.imageDataCache.delete(oldest);
  }
  state.imageDataCache.set(key, { status: "loading" });
  const req = (async () => {
    try {
      const res = await app.callServerTool({
        name: "codex_app_read_image",
        arguments: {
          sessionId: state.activeSessionId || undefined,
          imageId: imageId || undefined,
          path: imgPath || undefined,
        },
      });
      const image = res?.structuredContent?.image;
      if (!image?.dataUrl) throw new Error("未返回图片数据");
      const entry = {
        status: "ready",
        dataUrl: image.dataUrl,
        mimeType: image.mimeType || "image/png",
        path: image.path || imgPath || "",
        name: image.name || "",
      };
      state.imageDataCache.set(key, entry);
      updateLazyImageNodes(key, entry);
    } catch (err) {
      const entry = {
        status: "error",
        name: imgPath ? folderBaseName(imgPath) : "",
        error: err?.message || String(err),
      };
      state.imageDataCache.set(key, entry);
      updateLazyImageNodes(key, entry);
    } finally {
      state.pendingImageRequests.delete(key);
    }
  })();
  state.pendingImageRequests.set(key, req);
  await req;
}

function hydrateVisibleLazyImages() {
  const nodes = el.timeline?.querySelectorAll("[data-lazy-image-key]") || [];
  const seen = new Set();
  for (const node of nodes) {
    const key = node.getAttribute("data-lazy-image-key") || "";
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const cached = state.imageDataCache.get(key);
    if (cached?.status === "ready") {
      updateLazyImageNodes(key, cached);
      continue;
    }
    if (cached?.status === "error" || cached?.status === "loading") continue;
    void requestImagePreview({
      key,
      imageId: node.getAttribute("data-image-id") || "",
      path: node.getAttribute("data-image-path") || "",
    });
  }
}

function formatInlineMarkdown(raw) {
  const codeTokens = [];
  const rawSrc = String(raw ?? "");
  const protectedImgs = rawSrc.replace(/!\[([^\]]*)\]\(([^)\n]+)\)/g, (full, alt, target) => {
    const src = String(target || "").trim().replace(/^<(.*)>$/, "$1");
    if (/^(https?:\/\/|data:image\/)/i.test(src)) {
      const idx = codeTokens.length;
      codeTokens.push(
        `<img class="md-inline-img" src="${escapeHtml(src)}" alt="${escapeHtml(alt || "image")}" title="${escapeHtml(alt || "点击放大查看")}" />`,
      );
      return `\u0000CODE_${idx}\u0000`;
    }
    if (isImageFilePathUi(src) || src.startsWith("file://")) {
      const key = `path:${src}`;
      const cached = state.imageDataCache.get(key);
      const idx = codeTokens.length;
      if (cached?.status === "ready" && cached.dataUrl) {
        codeTokens.push(
          `<img class="md-inline-img" src="${escapeHtml(cached.dataUrl)}" alt="${escapeHtml(alt || "image")}" title="${escapeHtml(cached.path || alt || "点击放大查看")}" />`,
        );
      } else {
        codeTokens.push(
          `<span class="gen-img-placeholder" data-inline-md-img="1" data-lazy-image-key="${escapeHtml(key)}" data-image-path="${escapeHtml(src)}" data-image-alt="${escapeHtml(alt || folderBaseName(src))}" style="display:inline-block;padding:8px 10px;border:1px dashed var(--border-1);border-radius:8px;margin:4px 0">正在加载图片 ${escapeHtml(alt || folderBaseName(src))}…</span>`,
        );
      }
      return `\u0000CODE_${idx}\u0000`;
    }
    return full;
  });
  const withPlaceholders = escapeHtml(protectedImgs).replace(/`([^`]+)`/g, (_, code) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code>${code}</code>`);
    return `\u0000CODE_${idx}\u0000`;
  });
  return withPlaceholders
    .replace(/~~([^~]+)~~/g, "<del>$1</del>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    // 仅匹配规范闭合的单星斜体，避免 C++ 指针 `Actor* a, Component* b` 被吞掉星号
    .replace(/(^|[\s(（【"'：:])\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*(?=[\s).,，。；;：:！!？?）】"']|$)/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a data-ext-link="$2">$1</a>')
    .replace(/\u0000CODE_(\d+)\u0000/g, (_, i) => codeTokens[Number(i)] || "");
}

function splitMarkdownTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

function parseTableAlignRow(line, colCount) {
  if (!/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line)) return null;
  const cells = splitMarkdownTableRow(line);
  if (cells.length !== colCount) return null;
  return cells.map((c) => {
    if (c.startsWith(":") && c.endsWith(":")) return "center";
    if (c.endsWith(":")) return "right";
    return "left";
  });
}

function renderMarkdownPlainLines(lines) {
  if (lines.length === 0) return "";
  const chunks = [];
  let i = 0;

  const isUl = (l) => /^\s*[-*]\s+/.test(l);
  const isOl = (l) => /^\s*\d+\.\s+/.test(l);
  const isQuote = (l) => /^>\s?/.test(l);
  const isHr = (l) => /^---+$/.test(l.trim());
  const isHeading = (l) => /^#{1,4}\s+/.test(l);

  while (i < lines.length) {
    const cur = lines[i];
    if (isHr(cur)) {
      chunks.push("<hr>");
      i += 1;
      continue;
    }
    if (isHeading(cur)) {
      const m = cur.match(/^(#{1,4})\s+(.*)$/);
      const tag = `h${Math.min(3, m[1].length)}`;
      chunks.push(`<${tag}>${formatInlineMarkdown(m[2])}</${tag}>`);
      i += 1;
      continue;
    }
    if (isUl(cur)) {
      const items = [];
      while (i < lines.length && isUl(lines[i])) {
        items.push(`<li>${formatInlineMarkdown(lines[i].replace(/^\s*[-*]\s+/, ""))}</li>`);
        i += 1;
      }
      chunks.push(`<ul>${items.join("")}</ul>`);
      continue;
    }
    if (isOl(cur)) {
      const items = [];
      while (i < lines.length && isOl(lines[i])) {
        items.push(`<li>${formatInlineMarkdown(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`);
        i += 1;
      }
      chunks.push(`<ol>${items.join("")}</ol>`);
      continue;
    }
    if (isQuote(cur)) {
      const quotes = [];
      while (i < lines.length && isQuote(lines[i])) {
        quotes.push(formatInlineMarkdown(lines[i].replace(/^>\s?/, "")));
        i += 1;
      }
      chunks.push(`<blockquote>${quotes.join("<br>")}</blockquote>`);
      continue;
    }
    const para = [];
    while (
      i < lines.length &&
      !isHr(lines[i]) &&
      !isHeading(lines[i]) &&
      !isUl(lines[i]) &&
      !isOl(lines[i]) &&
      !isQuote(lines[i])
    ) {
      para.push(lines[i]);
      i += 1;
    }
    if (para.length > 0) {
      chunks.push(`<p>${para.map(formatInlineMarkdown).join("<br>")}</p>`);
    }
  }
  return chunks.join("");
}

function renderMarkdownLite(text) {
  let src = String(text ?? "").replace(/\r\n?/g, "\n");
  // 若流式输出中出现尚未闭合的围栏代码块，先虚拟补齐闭合避免后续 C++/命令内容被错当正文渲染
  const fenceMatches = src.match(/(^|\n)```/g);
  let unclosedFence = false;
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    src += "\n```";
    unclosedFence = true;
  }
  const parts = src.split(/```([a-zA-Z0-9_.+-]*)[ \t]*\n([\s\S]*?)```/g);
  let html = "";

  for (let i = 0; i < parts.length; i += 3) {
    const plain = parts[i] ?? "";
    if (plain) {
      const blocks = plain.split(/\n{2,}/);
      for (const block of blocks) {
        const lines = block.split("\n");
        let idx = 0;
        let textBuf = [];
        const flushText = () => {
          if (textBuf.length > 0) {
            html += renderMarkdownPlainLines(textBuf);
            textBuf = [];
          }
        };
        while (idx < lines.length) {
          const cur = lines[idx];
          const next = idx + 1 < lines.length ? lines[idx + 1] : "";
          if (cur.includes("|") && next) {
            const headers = splitMarkdownTableRow(cur);
            const aligns = headers.length > 0 ? parseTableAlignRow(next, headers.length) : null;
            if (aligns) {
              flushText();
              idx += 2;
              const bodyRows = [];
              while (idx < lines.length && lines[idx].includes("|") && lines[idx].trim()) {
                bodyRows.push(splitMarkdownTableRow(lines[idx]));
                idx += 1;
              }
              const thHtml = headers
                .map((h, ci) => `<th style="text-align:${aligns[ci] || "left"}">${formatInlineMarkdown(h)}</th>`)
                .join("");
              const tbHtml = bodyRows
                .map((row) => {
                  const tds = headers
                    .map((_, ci) => `<td style="text-align:${aligns[ci] || "left"}">${formatInlineMarkdown(row[ci] || "")}</td>`)
                    .join("");
                  return `<tr>${tds}</tr>`;
                })
                .join("");
              html += `<div class="md-table-wrap"><table class="md-table"><thead><tr>${thHtml}</tr></thead><tbody>${tbHtml}</tbody></table></div>`;
              continue;
            }
          }
          textBuf.push(cur);
          idx += 1;
        }
        flushText();
      }
    }

    if (i + 2 < parts.length) {
      const isTrailingUnclosed = unclosedFence && i + 3 >= parts.length;
      const lang = parts[i + 1] || "text";
      const code = parts[i + 2];
      const copyId = registerCopyText(code);
      html += `
        <div class="code-block">
          <div class="code-head">
            <span>${escapeHtml(lang)}${isTrailingUnclosed ? " · 生成中…" : ""}</span>
            <button type="button" class="mini-btn" data-copy-id="${copyId}">复制</button>
          </div>
          <pre><code>${escapeHtml(code)}</code></pre>
        </div>
      `;
    }
  }
  return html || "<p></p>";
}

function computeDiffStats(diffItem) {
  const countLines = (text) => (text ? String(text).split(/\r?\n/).length : 0);
  return {
    added: countLines(diffItem?.newText),
    removed: countLines(diffItem?.oldText),
  };
}

function renderDiffText(diffItem) {
  const { added, removed } = computeDiffStats(diffItem);
  const lines = [];
  const rawCopyLines = [];
  if (diffItem.oldText) {
    for (const l of String(diffItem.oldText).split("\n")) {
      lines.push(`<span class="diff-line-del">- ${escapeHtml(l)}</span>`);
      rawCopyLines.push(`- ${l}`);
    }
  }
  if (diffItem.newText) {
    for (const l of String(diffItem.newText).split("\n")) {
      lines.push(`<span class="diff-line-add">+ ${escapeHtml(l)}</span>`);
      rawCopyLines.push(`+ ${l}`);
    }
  }
  const copyId = registerCopyText(rawCopyLines.join("\n"));
  const filePath = diffItem.path || "未命名文件";
  return `
    <div class="diff-card">
      <div class="diff-card-head">
        <span class="diff-card-path" title="${escapeHtml(filePath)}">${escapeHtml(folderBaseName(filePath))}</span>
        <span class="diff-card-stats">
          ${added ? `<span class="file-stat-add">+${added}</span>` : ""}
          ${removed ? `<span class="file-stat-del">-${removed}</span>` : ""}
          <button type="button" class="mini-btn" data-copy-id="${copyId}">复制</button>
        </span>
      </div>
      <div class="diff-card-body">${lines.join("") || `<span class="hint" style="padding:4px 8px;display:block">无文本差异</span>`}</div>
    </div>
  `;
}

function flattenConfigOptions(opt) {
  const flat = [];
  for (const item of opt?.options || []) {
    if (Array.isArray(item.options)) {
      for (const sub of item.options) flat.push(sub);
    } else {
      flat.push(item);
    }
  }
  return flat;
}

function folderBaseName(cwd) {
  const parts = String(cwd || "").split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cwd || "workspace";
}

function pathKey(p) {
  return String(p || "").replace(/[\\/]+$/, "").toLowerCase();
}

function resolveSessionFilePath(filePath) {
  const raw = String(filePath || "").trim();
  if (!raw) return "";
  if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith("/") || raw.startsWith("\\\\")) {
    return raw;
  }
  const baseCwd = state.session?.cwd || state.selectedCwd || state.defaultCwd || "";
  if (!baseCwd) return raw;
  const sep = baseCwd.includes("\\") ? "\\" : "/";
  const cleanRel = raw.replace(/^\.[\\/]+/, "").replace(/[\\/]+/g, sep);
  return `${baseCwd.replace(/[\\/]+$/, "")}${sep}${cleanRel}`;
}

function toFileUri(filePath) {
  const resolved = resolveSessionFilePath(filePath);
  const normalized = resolved.replace(/\\/g, "/");
  if (/^[A-Za-z]:\//.test(normalized)) {
    return `file:///${normalized}`;
  }
  return `file://${normalized.startsWith("/") ? "" : "/"}${normalized}`;
}

function collectKnownProjects() {
  const map = new Map();
  const hiddenSet = new Set((state.projectPrefs.hiddenProjects || []).map(pathKey));
  const pluginKey = state.pluginRoot ? pathKey(state.pluginRoot) : "";

  const add = (cwd, { allowPluginRoot = false } = {}) => {
    if (!cwd) return;
    const key = pathKey(cwd);
    if (!key || hiddenSet.has(key) || (!allowPluginRoot && pluginKey && key === pluginKey)) return;
    if (!map.has(key)) map.set(key, cwd);
  };

  if (state.defaultCwd) add(state.defaultCwd);
  for (const r of state.workspaceRoots || []) add(r);
  for (const p of state.projectPrefs.pinnedProjects || []) add(p, { allowPluginRoot: true });
  for (const s of state.sessions) {
    if (s.cwd && (state.showOtherAccountSessions || !s.isOtherAccount)) {
      add(s.cwd, { allowPluginRoot: true });
    }
  }
  return Array.from(map.values());
}

function sanitizeDraftConfigFromOptions() {
  if (!Array.isArray(state.defaultConfigOptions) || state.defaultConfigOptions.length === 0) return;
  const modelOpt = state.defaultConfigOptions.find(
    (o) => o.id === "model" || o.category === "model",
  );
  if (modelOpt && Array.isArray(modelOpt.options) && modelOpt.options.length > 0) {
    const validModels = flattenConfigOptions(modelOpt).map((o) => o.value);
    if (state.draftModelId && !validModels.includes(state.draftModelId)) {
      state.draftModelId = modelOpt.currentValue || validModels[0] || "";
    }
  }
  const effortOpt = state.defaultConfigOptions.find(
    (o) => o.id === "reasoning_effort" || o.category === "thought_level",
  );
  if (effortOpt && Array.isArray(effortOpt.options) && effortOpt.options.length > 0) {
    const validEfforts = flattenConfigOptions(effortOpt).map((o) => o.value);
    if (state.draftEffort && !validEfforts.includes(state.draftEffort)) {
      state.draftEffort = effortOpt.currentValue || validEfforts[0] || "";
    }
  }
}

function applyProjectDefaults(cwd) {
  const gs = state.pluginSettings || {};
  const map = state.projectPrefs.projectDefaults || {};
  const matchedKey = Object.keys(map).find((k) => pathKey(k) === pathKey(cwd));
  const entry = matchedKey ? map[matchedKey] || {} : {};
  state.draftModeId = entry.modeId || gs.defaultModeId || "agent";
  state.draftModelId = entry.modelId || gs.defaultModelId || "";
  state.draftEffort = entry.effort || gs.defaultEffort || "";
  sanitizeDraftConfigFromOptions();
}

const checkSvg = `<svg class="popover-check" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`;

function closePopover() {
  if (!state.activePopoverKey && !state.menuSessionId) return;
  state.activePopoverKey = null;
  state.menuSessionId = null;
  el.popoverMenu.classList.remove("open");
  el.popoverMenu.innerHTML = "";
  renderSidebar();
}

function openPopover({ key, anchorEl, title, items, currentValue, preferUp = true, highlightIdx = -1 }) {
  if (state.activePopoverKey === key && el.popoverMenu.classList.contains("open") && highlightIdx < 0) {
    closePopover();
    return;
  }
  state.activePopoverKey = key;
  el.popoverMenu.innerHTML = "";

  if (title) {
    const t = document.createElement("div");
    t.className = "popover-title";
    t.textContent = title;
    el.popoverMenu.appendChild(t);
  }

  let optionIdx = 0;
  for (const item of items) {
    if (item.separator) {
      const sep = document.createElement("div");
      sep.className = "popover-sep";
      el.popoverMenu.appendChild(sep);
      continue;
    }
    const idx = optionIdx++;
    const btn = document.createElement("button");
    btn.type = "button";
    const isActive =
      currentValue !== undefined &&
      (item.matchKey ? item.matchKey === pathKey(currentValue) : item.value === currentValue);
    const isHl = idx === highlightIdx;
    btn.className = `popover-item ${isActive ? "active" : ""} ${isHl ? "highlighted" : ""} ${item.danger ? "danger" : ""}`;

    const main = document.createElement("div");
    main.className = "popover-item-main";
    const lbl = document.createElement("span");
    lbl.className = "popover-item-label";
    lbl.textContent = item.label;
    main.appendChild(lbl);
    if (item.sub) {
      const sub = document.createElement("span");
      sub.className = "popover-item-sub";
      sub.textContent = item.sub;
      main.appendChild(sub);
    }
    btn.appendChild(main);

    if (isActive) {
      const chk = document.createElement("span");
      chk.innerHTML = checkSvg;
      btn.appendChild(chk);
    }

    btn.onclick = async (ev) => {
      ev.stopPropagation();
      const keepOpen = await item.onSelect?.(btn);
      if (!keepOpen) closePopover();
    };
    el.popoverMenu.appendChild(btn);
  }

  el.popoverMenu.classList.add("open");
  const rect = anchorEl.getBoundingClientRect();
  const menuW = Math.max(194, Math.min(280, el.popoverMenu.offsetWidth || 220));
  const menuH = Math.min(280, el.popoverMenu.offsetHeight || 200);

  let left = rect.left;
  if (left + menuW > window.innerWidth - 10) {
    left = Math.max(8, rect.right - menuW);
  }
  let top;
  if (preferUp && rect.top - menuH - 8 > 8) {
    top = rect.top - menuH - 6;
  } else if (!preferUp && rect.bottom + menuH + 8 < window.innerHeight) {
    top = rect.bottom + 6;
  } else {
    top = Math.max(8, Math.min(window.innerHeight - menuH - 8, rect.top - menuH - 6));
  }

  el.popoverMenu.style.left = `${left}px`;
  el.popoverMenu.style.top = `${top}px`;
}

function updateRunTimer() {
  if (state.runStartedAt && state.session?.status === "running") {
    if (!state.runTimerInterval) {
      state.runTimerInterval = setInterval(() => {
        const span = document.getElementById("liveElapsed");
        if (span && state.runStartedAt) {
          const secs = Math.max(0, Math.floor((Date.now() - state.runStartedAt) / 1000));
          span.textContent = ` · ${secs}s`;
        }
      }, 1000);
    }
  } else if (state.runTimerInterval) {
    clearInterval(state.runTimerInterval);
    state.runTimerInterval = null;
  }
}

function applyServerSnapshot(payload, meta = null) {
  if (!payload || typeof payload !== "object") return;
  const isStaleRequest = Boolean(meta?.requestSeq && meta.requestSeq < state.snapshotSeq);
  const prevAccountId = state.currentAccountId;
  if (payload.pluginRoot) {
    state.pluginRoot = payload.pluginRoot;
  }
  if (payload.authStatus !== undefined) {
    state.authStatus = payload.authStatus;
  }
  if (payload.accountsData && typeof payload.accountsData === "object") {
    state.accountsData = payload.accountsData;
    if (el.accountsModal?.classList.contains("open")) {
      renderAccountsModal();
    }
  }
  if (payload.currentAccountId !== undefined) {
    state.currentAccountId = payload.currentAccountId;
  } else if (payload.authStatus?.accountId !== undefined) {
    state.currentAccountId = payload.authStatus.accountId;
  }
  if (typeof payload.otherAccountCount === "number") {
    state.otherAccountCount = payload.otherAccountCount;
  }
  const accountSwitched = Boolean(
    (state.currentAccountId && prevAccountId !== state.currentAccountId) ||
      payload.autoSwitchedFromLogin ||
      payload.switchedAccount,
  );
  if (payload.authStale !== undefined) {
    state.authStale = Boolean(payload.authStale);
  }
  if (payload.codexBinaryVersion !== undefined) {
    state.codexBinaryVersion = payload.codexBinaryVersion;
  }
  if (payload.codexBinaryPath !== undefined) {
    state.codexBinaryPath = payload.codexBinaryPath;
  }
  if (payload.dataDir !== undefined) {
    state.dataDir = payload.dataDir;
  }
  if (payload.pluginSettings && typeof payload.pluginSettings === "object") {
    state.pluginSettings = { ...state.pluginSettings, ...payload.pluginSettings };
    if (!state.settingsInitialized) {
      state.settingsInitialized = true;
      state.autoHandoff = Boolean(state.pluginSettings.autoHandoffDefault);
      applyProjectDefaults(state.selectedCwd || state.defaultCwd);
    }
  }
  if (payload.rateLimits !== undefined) {
    state.rateLimits = payload.rateLimits;
  }
  if (payload.rateLimitsLoading !== undefined) {
    state.rateLimitsLoading = Boolean(payload.rateLimitsLoading);
  }
  if (Array.isArray(payload.workspaceRoots)) {
    state.workspaceRoots = payload.workspaceRoots;
  }
  if (Array.isArray(payload.defaultConfigOptions)) {
    if (payload.defaultConfigOptions.length > 0 || accountSwitched) {
      state.defaultConfigOptions = payload.defaultConfigOptions;
      sanitizeDraftConfigFromOptions();
    }
  }
  if (payload.projectPrefs) {
    state.projectPrefs = payload.projectPrefs;
  }
  if (payload.defaultCwd) {
    const prevDefault = state.defaultCwd;
    const prevSelected = state.selectedCwd;
    state.defaultCwd = payload.defaultCwd;
    if (!state.userPickedCwd || !state.selectedCwd || state.selectedCwd === prevDefault) {
      state.selectedCwd = payload.defaultCwd;
      if (!prevSelected || prevDefault !== payload.defaultCwd) {
        applyProjectDefaults(state.selectedCwd);
      }
    }
  }
  if (Array.isArray(payload.sessions)) {
    state.sessions = payload.sessions;
    if (typeof payload.otherAccountCount !== "number") {
      state.otherAccountCount = payload.sessions.filter((s) => s.isOtherAccount).length;
    }
  }
  if (Array.isArray(payload.swarms)) {
    state.swarms = payload.swarms;
    if (state.activeSwarmId && !payload.swarms.some((sw) => sw.swarmId === state.activeSwarmId)) {
      state.activeSwarmId = null;
      state.activeSwarm = null;
      state.swarmDrillSessionId = null;
    }
  }
  if (accountSwitched && (prevAccountId || payload.autoSwitchedFromLogin || payload.switchedAccount)) {
    state.activeSessionId = payload.activeSessionId || null;
    state.lastRenderedSignature = "";
    state.lastRenderedSessionId = null;
    state.optimisticUserText = null;
    state.optimisticImages = [];
    state.pendingImages = [];
    state.editingSessionId = null;
    state.heldPermissionIds.clear();
    state.delegatedPermissionIds.clear();
    state.openDetailKeys.clear();
    state.closedDefaultDetailKeys.clear();
    renderComposerAttachments();
    if (!state.activeSessionId) {
      state.draftingNew = true;
      state.session = null;
    } else {
      state.draftingNew = false;
    }
  }
  if (!state.draftingNew && !isStaleRequest) {
    if (payload.activeSessionId !== undefined && !state.activeSessionId) {
      state.activeSessionId = payload.activeSessionId;
    }
    if (payload.session !== undefined) {
      state.loadingSessionId = null;
      const s = payload.session;
      const sid = s?.sessionId;
      // 若用户在后台轮询期间已切换到其他会话，丢弃旧会话快照避免弹回
      const switchedAway = Boolean(
        state.activeSessionId && sid && sid !== state.activeSessionId && meta?.expectedSessionId && meta.expectedSessionId !== state.activeSessionId,
      );
      if (!switchedAway) {
        if (!state.showOtherAccountSessions && (!s || s.isOtherAccount)) {
          state.activeSessionId = payload.activeSessionId || null;
          state.session = null;
          state.draftingNew = !state.activeSessionId;
          state.lastRenderedSignature = "";
        } else {
          const prevStatus = sid ? state.prevSessionStatus.get(sid) : undefined;
          state.session = s;
          if (sid) {
            state.activeSessionId = sid;
            if (document.activeElement !== el.titleInput) {
              el.titleInput.value = s.title || "";
            }
            state.prevSessionStatus.set(sid, s.status || "idle");
          }
          if (s?.status === "running" && !state.runStartedAt) {
            state.runStartedAt = Date.now();
          } else if (s?.status !== "running") {
            state.runStartedAt = null;
          }

          // 开启“自动回传”时，检测到会话完成或异常，自动把精简交接卡发回主对话
          if (
            state.autoHandoff &&
            state.canMessageHost &&
            s &&
            sid &&
            (prevStatus === "running" || prevStatus === "waiting_permission") &&
            (s.status === "idle" || s.status === "error")
          ) {
            const lastAssistant = [...(s.timeline || [])].reverse().find((i) => i.kind === "assistant");
            const handoffKey = `${sid}:${s.status}:${lastAssistant?.id || s.lastTurnId || s.updatedAt}`;
            if ((lastAssistant?.text || s.lastError) && state.lastAutoHandoffKey.get(sid) !== handoffKey) {
              state.lastAutoHandoffKey.set(sid, handoffKey);
              void app
                .sendMessage({
                  role: "user",
                  content: [{ type: "text", text: buildCompactAutoHandoffText(s) }],
                })
                .then(() => showToast(s.status === "error" ? "已自动将 Codex 异常回传给 Antigravity" : "已自动将 Codex 精简结果回传给 Antigravity"))
                .catch(() => {});
            }
          }
        }
      }
    }
  }
  render();
  updateRunTimer();
  schedulePolling();
  // 切号后若自动落到新账号的另一条活跃会话，自动拉取其时间线，避免视图停留在空白草稿态
  if (
    !state.draftingNew &&
    state.activeSessionId &&
    state.session?.sessionId !== state.activeSessionId &&
    state.autoHydratingSessionId !== state.activeSessionId
  ) {
    state.autoHydratingSessionId = state.activeSessionId;
    void fetchSnapshot(state.activeSessionId, { hydrate: true }).finally(() => {
      state.autoHydratingSessionId = null;
    });
  }
}

async function fetchSnapshot(
  sessionId = state.activeSessionId,
  { includeRemote = false, hydrate = false, background = false } = {},
) {
  if (!state.connected) return;
  if (background && state.inFlightPoll) return;
  const requestSeq = ++state.snapshotSeq;
  if (background) state.inFlightPoll = true;
  try {
    const res = await app.callServerTool({
      name: "codex_app_snapshot",
      arguments: {
        ...(sessionId ? { sessionId } : {}),
        ...(includeRemote ? { includeRemote: true } : {}),
        ...(hydrate ? { hydrate: true } : {}),
      },
    });
    if (res?.structuredContent) {
      applyServerSnapshot(res.structuredContent, {
        requestSeq,
        expectedSessionId: sessionId || null,
      });
    }
  } catch (err) {
    if (!background) {
      showToast(err?.message || "拉取状态失败");
    }
  } finally {
    if (background) state.inFlightPoll = false;
  }
}

function isSwarmBoardMode() {
  return Boolean(state.activeSwarmId && !state.swarmDrillSessionId);
}

function schedulePolling() {
  if (state.pollingTimer) {
    clearTimeout(state.pollingTimer);
    state.pollingTimer = null;
  }
  // 未连接宿主或面板处于后台隐藏态时暂停轮询，切回前台会立即同步
  if (!state.connected || document.hidden) return;

  if (isSwarmBoardMode()) {
    const sw = state.activeSwarm;
    const swActive =
      sw?.status === "active" ||
      (sw?.workers || []).some((w) => w.activeTurnId) ||
      (sw?.pendingPermissions || []).length > 0;
    const intervalMs = swActive ? 700 : 2500;
    state.pollingTimer = setTimeout(
      () => fetchSwarmDetail(state.activeSwarmId, { background: true }),
      intervalMs,
    );
    return;
  }

  const st = !state.draftingNew ? state.session?.status : null;
  const hasAnyActiveSession =
    state.sessions.some((s) => s.status === "running" || s.status === "waiting_permission") ||
    state.swarms.some((sw) => sw.status === "active" || sw.working > 0);
  // 当前打开会话运行/待审批时 300ms 实时刷新；其他会话或协作组在跑时 1s；全空闲时 2.5s 轻量保活
  const intervalMs =
    st === "running" || st === "waiting_permission"
      ? 300
      : hasAnyActiveSession
        ? 1000
        : 2500;
  state.pollingTimer = setTimeout(
    () =>
      fetchSnapshot(state.draftingNew ? null : state.activeSessionId, {
        background: true,
      }),
    intervalMs,
  );
}

function renderSidebar() {
  // 正在行内重命名时跳过侧栏全量重建，避免 300ms 轮询打断输入
  if (state.editingSessionId) {
    const activeInput = el.sidebarList.querySelector("[data-inline-rename]");
    if (activeInput && activeInput.getAttribute("data-inline-rename") === state.editingSessionId) {
      return;
    }
  }
  const query = state.filterText.trim().toLowerCase();
  const collapsedSet = new Set((state.projectPrefs.collapsedProjects || []).map(pathKey));
  const hiddenSet = new Set((state.projectPrefs.hiddenProjects || []).map(pathKey));
  const pluginKey = state.pluginRoot ? pathKey(state.pluginRoot) : "";

  const archivedSet = new Set(state.projectPrefs.archivedSessions || []);
  const accountScopedAll = state.showOtherAccountSessions
    ? state.sessions
    : state.sessions.filter((s) => !s.isOtherAccount);
  const archivedTotal = accountScopedAll.filter((s) => archivedSet.has(s.sessionId)).length;
  const accountScopedSessions = state.showArchivedSessions
    ? accountScopedAll
    : accountScopedAll.filter((s) => !archivedSet.has(s.sessionId));
  const otherAccountTotal = Math.max(
    state.otherAccountCount || 0,
    state.sessions.filter((s) => s.isOtherAccount).length,
  );

  const filteredSessions = accountScopedSessions.filter((s) => {
    if (!query) return true;
    return (
      String(s.title || "").toLowerCase().includes(query) ||
      String(s.cwd || "").toLowerCase().includes(query)
    );
  });

  const groups = new Map();
  for (const cwd of collectKnownProjects()) {
    const name = folderBaseName(cwd);
    if (query && !name.toLowerCase().includes(query) && !cwd.toLowerCase().includes(query)) {
      continue;
    }
    groups.set(pathKey(cwd), { cwd, items: [] });
  }
  for (const s of filteredSessions) {
    const cwd = s.cwd || state.defaultCwd || "workspace";
    const key = pathKey(cwd);
    if (hiddenSet.has(key)) continue;
    if (!groups.has(key)) groups.set(key, { cwd, items: [] });
    groups.get(key).items.push(s);
  }

  const filteredSwarms = (state.swarms || []).filter((sw) => {
    if (!query) return true;
    return String(sw.title || sw.swarmId || "").toLowerCase().includes(query);
  });

  const sidebarSig = JSON.stringify({
    query,
    collapsed: [...collapsedSet].sort(),
    hidden: [...hiddenSet].sort(),
    expanded: [...state.expandedProjectGroups].sort(),
    showOther: state.showOtherAccountSessions,
    showArchived: state.showArchivedSessions,
    archivedTotal,
    otherTotal: otherAccountTotal,
    editing: state.editingSessionId || "",
    menu: state.menuSessionId || "",
    draft: state.draftingNew,
    active: state.activeSessionId || "",
    activeSwarm: state.activeSwarmId || "",
    swarmDrill: state.swarmDrillSessionId || "",
    selectedCwd: state.selectedCwd || "",
    defaultCwd: state.defaultCwd || "",
    projects: collectKnownProjects(),
    swarms: filteredSwarms.map((sw) => [
      sw.swarmId,
      sw.title,
      sw.status,
      sw.working,
      sw.done,
      sw.total,
      sw.workerCount,
      sw.seq,
      sw.alert || "",
    ]),
    sessions: filteredSessions.map((s) => [
      s.sessionId,
      s.title,
      s.cwd,
      s.status,
      Boolean(s.isOtherAccount),
      Boolean(s.watchedByHost),
      s.accountEmail || "",
    ]),
    hiddenMatches: query && !state.showOtherAccountSessions ? state.sessions.length : 0,
  });
  if (sidebarSig === state.lastSidebarSignature) return;
  state.lastSidebarSignature = sidebarSig;
  const prevScrollTop = el.sidebarList.scrollTop;

  const chevronDown = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>`;
  const chevronRight = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>`;
  const folderSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`;
  const plusSvg = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>`;
  const closeSvg = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`;
  const dotsSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><circle cx="12" cy="12" r="1"></circle><circle cx="19" cy="12" r="1"></circle><circle cx="5" cy="12" r="1"></circle></svg>`;

  const renderThreadRow = (s, flat = false) => {
    if (state.editingSessionId === s.sessionId) {
      return `
        <div class="thread-row active">
          <input
            type="text"
            class="inline-rename-input ${flat ? "flat" : ""}"
            data-inline-rename="${escapeHtml(s.sessionId)}"
            value="${escapeHtml(s.title)}"
          />
        </div>
      `;
    }
    const active = !state.draftingNew && s.sessionId === state.activeSessionId ? "active" : "";
    const menuOpen = state.menuSessionId === s.sessionId ? "menu-open" : "";
    const watchDot = s.watchedByHost
      ? `<span class="thread-watch-dot" title="主对话联动监听中"></span>`
      : "";
    const acctBadge = s.isOtherAccount
      ? `<span class="thread-acct-badge" title="${escapeHtml(
          s.accountEmail
            ? `来自账号 ${s.accountEmail}（点击查看并可交给 Antigravity 接力继续）`
            : "属于其他 Codex 账号（点击查看并可交给 Antigravity 接力继续）",
        )}">跨账号</span>`
      : "";
    const spinning =
      s.status === "running" || s.status === "waiting_permission"
        ? `<span class="thread-spinner"></span>`
        : "";
    return `
      <div class="thread-row ${active} ${menuOpen}">
        <button type="button" class="thread-btn ${flat ? "flat" : ""}" data-select-session="${escapeHtml(s.sessionId)}" title="${escapeHtml(s.title)}">
          <span class="thread-title">${escapeHtml(s.title)}</span>
          ${acctBadge}
          ${watchDot}
          ${spinning}
        </button>
        <button type="button" class="icon-btn thread-more" data-thread-menu="${escapeHtml(s.sessionId)}" title="会话操作">${dotsSvg}</button>
      </div>
    `;
  };

  const assignedSessionIds = new Set();
  const projectBlocks = [];
  for (const [key, group] of groups.entries()) {
    const collapsed = collapsedSet.has(key);
    const name = folderBaseName(group.cwd);
    const selectedCls =
      state.draftingNew && pathKey(state.selectedCwd) === key ? "selected-project" : "";
    for (const item of group.items) assignedSessionIds.add(item.sessionId);
    const isExpanded = state.expandedProjectGroups.has(key);
    const visibleLimit = query || isExpanded ? group.items.length : 8;
    const visibleItems = group.items.slice(0, visibleLimit);
    const rows = collapsed ? "" : visibleItems.map((s) => renderThreadRow(s, false)).join("");
    const moreBtnHtml =
      !collapsed && !query && group.items.length > 8
        ? `<button type="button" class="side-more-btn" data-toggle-more-proj="${escapeHtml(key)}">${
            isExpanded ? "收起较早会话" : `显示全部 ${group.items.length} 条历史会话`
          }</button>`
        : "";
    const countBadge =
      group.items.length > 0 ? `<span class="project-count">${group.items.length}</span>` : "";
    projectBlocks.push(`
      <div class="project-group">
        <div class="project-row ${selectedCls}" data-toggle-project="${escapeHtml(group.cwd)}" title="${escapeHtml(group.cwd)}">
          <div class="project-row-left">
            ${collapsed ? chevronRight : chevronDown}
            ${folderSvg}
            <span class="project-name">${escapeHtml(name)}</span>
            ${countBadge}
          </div>
          <div class="project-actions">
            <button type="button" class="icon-btn" data-new-in-project="${escapeHtml(group.cwd)}" title="在此项目新建聊天">${plusSvg}</button>
            <button type="button" class="icon-btn" data-remove-project="${escapeHtml(group.cwd)}" title="从项目栏隐藏">${closeSvg}</button>
          </div>
        </div>
        ${rows}${moreBtnHtml}
      </div>
    `);
  }

  // 仅在“其他会话”展示未归入上方可见项目的会话，避免同会话上下重复占屏
  const orphanSessions = filteredSessions.filter(
    (s) => !assignedSessionIds.has(s.sessionId),
  );
  const recentRows = orphanSessions.slice(0, 12).map((s) => renderThreadRow(s, true)).join("");

  const hiddenMatchingQuery =
    query && !state.showOtherAccountSessions
      ? state.sessions.filter(
          (s) =>
            s.isOtherAccount &&
            (String(s.title || "").toLowerCase().includes(query) ||
              String(s.cwd || "").toLowerCase().includes(query)),
        ).length
      : 0;
  const archivedToggleHtml =
    archivedTotal > 0 || state.showArchivedSessions
      ? `
        <div class="other-acct-toggle-wrap">
          <button id="toggleArchivedBtn" type="button" class="other-acct-toggle-btn ${state.showArchivedSessions ? "active" : ""}" title="查看或恢复已归档的会话">
            <span>${state.showArchivedSessions ? "隐藏已归档" : `显示已归档 (${archivedTotal})`}</span>
            <span>${state.showArchivedSessions ? "已展开" : "归档"}</span>
          </button>
        </div>
      `
      : "";

  const otherAcctToggleHtml =
    otherAccountTotal > 0 || state.showOtherAccountSessions
      ? `
        <div class="other-acct-toggle-wrap">
          <button id="toggleOtherAccountsBtn" type="button" class="other-acct-toggle-btn ${state.showOtherAccountSessions ? "active" : ""}" title="切换账号后默认只显示当前账号的对话记录；开启后可查看其他账号未完成任务并交给 Antigravity 接力继续">
            <span>${
              state.showOtherAccountSessions
                ? "仅看当前账号"
                : hiddenMatchingQuery > 0
                  ? `显示其他账号 (含 ${hiddenMatchingQuery} 条匹配)`
                  : `显示其他账号 (${otherAccountTotal})`
            }</span>
            <span>${state.showOtherAccountSessions ? "已展开" : "接力"}</span>
          </button>
        </div>
      `
      : "";

  const swarmRowsHtml =
    filteredSwarms.length > 0
      ? `
        <div class="side-section-head">
          <span class="side-section-label">Swarm 协作组</span>
        </div>
        ${filteredSwarms
          .map((sw) => {
            const activeCls = state.activeSwarmId === sw.swarmId ? "active" : "";
            const dotCls =
              sw.alert
                ? "warn"
                : sw.status === "active" && sw.working > 0
                  ? "active"
                  : sw.status === "stopped"
                    ? ""
                    : "";
            const statusText =
              sw.status === "completed"
                ? "已完成"
                : sw.status === "paused"
                  ? "已暂停"
                  : sw.status === "stopped"
                    ? "已停"
                    : `${sw.done || 0}/${sw.total || 0}`;
            const spinHtml = sw.working > 0 ? `<span class="thread-spinner"></span>` : "";
            return `
              <button type="button" class="swarm-side-row ${activeCls}" data-select-swarm="${escapeHtml(sw.swarmId)}" title="${escapeHtml(sw.title || sw.swarmId)}">
                <span class="swarm-side-left">
                  <span class="swarm-dot ${dotCls}"></span>
                  <span class="swarm-side-title">${escapeHtml(sw.title || "Swarm 协作")}</span>
                </span>
                <span class="swarm-side-meta">
                  <span>${sw.workerCount || 0}人 · ${escapeHtml(statusText)}</span>
                  ${spinHtml}
                </span>
              </button>
            `;
          })
          .join("")}
      `
      : "";

  el.sidebarList.innerHTML = `
    ${swarmRowsHtml}
    <div class="side-section-head">
      <span class="side-section-label">项目</span>
      <button id="addProjectToggleBtn" type="button" class="icon-btn" title="添加项目目录">${plusSvg}</button>
    </div>
    ${projectBlocks.join("") || `<div class="hint" style="padding:4px 10px">暂无项目</div>`}
    ${
      recentRows
        ? `<div class="side-section-head"><span class="side-section-label">其他会话</span></div>${recentRows}`
        : ""
    }
    ${archivedToggleHtml}
    ${otherAcctToggleHtml}
  `;
  el.sidebarList.scrollTop = prevScrollTop;

  if (state.editingSessionId) {
    const input = el.sidebarList.querySelector("[data-inline-rename]");
    if (input instanceof HTMLInputElement) {
      input.focus();
      input.select();
    }
  }
}

function getActiveConfigValues() {
  const s = state.session;
  const isDraft = state.draftingNew || !s;
  const hasSessionOpts = Array.isArray(s?.configOptions) && s.configOptions.length > 0;
  const configOpts = !isDraft
    ? hasSessionOpts
      ? s.configOptions
      : state.defaultConfigOptions
    : state.defaultConfigOptions;

  const modeOpt = configOpts.find((o) => o.id === "mode" || o.category === "mode") || null;
  const modelOpt = configOpts.find((o) => o.id === "model" || o.category === "model") || null;
  const effortOpt =
    configOpts.find((o) => o.id === "reasoning_effort" || o.category === "thought_level") || null;

  const currentMode = isDraft
    ? state.draftModeId || modeOpt?.currentValue || "agent"
    : (hasSessionOpts ? modeOpt?.currentValue : null) ||
      s?.modes?.currentModeId ||
      modeOpt?.currentValue ||
      state.draftModeId;

  const sessionModelRaw = s?.models?.currentModelId || "";
  const sessionModelId =
    sessionModelRaw && modelOpt
      ? flattenConfigOptions(modelOpt).find(
          (o) => o.value === sessionModelRaw || sessionModelRaw.startsWith(`${o.value}/`),
        )?.value || sessionModelRaw
      : sessionModelRaw;

  const currentModel = isDraft
    ? state.draftModelId || modelOpt?.currentValue || ""
    : (hasSessionOpts ? modelOpt?.currentValue : null) || sessionModelId || modelOpt?.currentValue || "";

  const currentEffort = isDraft
    ? state.draftEffort || effortOpt?.currentValue || ""
    : (hasSessionOpts ? effortOpt?.currentValue : null) || effortOpt?.currentValue || "";

  return { isDraft, modeOpt, modelOpt, effortOpt, currentMode, currentModel, currentEffort };
}

function renderHeaderAndControls() {
  if (isSwarmBoardMode()) {
    const sw =
      state.activeSwarm ||
      (state.swarms || []).find((x) => x.swarmId === state.activeSwarmId) ||
      null;
    el.headerTitleText.textContent = sw?.title ? `Swarm · ${sw.title}` : "Swarm 协作看板";
    if (sw?.cwd) {
      el.headerProjectBadge.style.display = "inline-block";
      el.headerProjectBadge.textContent = folderBaseName(sw.cwd);
    } else {
      el.headerProjectBadge.style.display = "none";
    }
    el.headerWorktreeBadge.style.display = "none";
    if (el.headerOtherAcctBadge) el.headerOtherAcctBadge.style.display = "none";
    if (el.hostWatchBadge) el.hostWatchBadge.style.display = "none";
    el.autoHandoffBtn.style.display = state.canMessageHost ? "inline-flex" : "none";
    el.syncBtn.style.display = "none";
    el.attachCtxBtn.style.display = "none";
    el.configToggleBtn.style.display = "none";
    return;
  }
  el.configToggleBtn.style.display = "inline-flex";

  const s = state.session;
  const isDraft = state.draftingNew || !s;
  const activeCwd = isDraft ? state.selectedCwd || state.defaultCwd : s.cwd;

  el.headerTitleText.textContent = isDraft ? "新聊天" : s.title;
  if (activeCwd) {
    el.headerProjectBadge.style.display = "inline-block";
    el.headerProjectBadge.textContent = folderBaseName(activeCwd);
  } else {
    el.headerProjectBadge.style.display = "none";
  }

  if (!isDraft && s?.worktree?.branch) {
    el.headerWorktreeBadge.style.display = "inline-block";
    el.headerWorktreeBadge.textContent = `⎇ ${s.worktree.branch}`;
    el.headerWorktreeBadge.title = `隔离 Worktree: ${s.worktree.worktreePath}`;
  } else {
    el.headerWorktreeBadge.style.display = "none";
    el.headerWorktreeBadge.textContent = "";
    el.headerWorktreeBadge.title = "";
  }

  if (el.headerOtherAcctBadge) {
    el.headerOtherAcctBadge.style.display = !isDraft && s?.isOtherAccount ? "inline-block" : "none";
  }

  if (el.hostWatchBadge) {
    el.hostWatchBadge.style.display = !isDraft && s?.watchedByHost ? "inline-flex" : "none";
  }

  const isOtherAcct = Boolean(!isDraft && s?.isOtherAccount);
  const st = s?.status || "idle";
  const isRunning = !isDraft && (st === "running" || st === "waiting_permission");
  el.stopBtn.style.display = isRunning ? "inline-flex" : "none";
  el.promptInput.disabled = isOtherAcct;
  el.sendBtn.disabled = isOtherAcct;
  if (el.imageAttachBtn) el.imageAttachBtn.disabled = isOtherAcct;
  if (el.slashBtn) el.slashBtn.disabled = isOtherAcct;
  el.promptInput.placeholder = isOtherAcct
    ? "该会话属于其他账号，请点击上方「交给 Antigravity 接力继续」"
    : st === "waiting_permission"
      ? "等待审批中，请先确认上方审批请求或输入补充说明…"
      : isRunning
        ? "运行中，输入内容可直接向 Codex 插话"
        : "和 Codex 一起工作，支持粘贴图片、输入 / 查看快捷命令";

  // 严格按宿主能力显示/隐藏（如左侧全局视图没有关联对话，隐藏对话联动按钮）
  el.autoHandoffBtn.style.display = state.canMessageHost ? "inline-flex" : "none";
  el.autoHandoffBtn.classList.toggle("auto-on", Boolean(state.autoHandoff));
  el.syncBtn.style.display = state.canMessageHost ? "inline-flex" : "none";
  el.syncBtn.disabled = isDraft;
  el.attachCtxBtn.style.display = state.canUpdateContext ? "inline-flex" : "none";
  el.attachCtxBtn.disabled = isDraft;

  if (!isDraft && s?.usage?.used != null && s?.usage?.size) {
    const pct = Math.max(0, Math.min(100, Math.round((s.usage.used / s.usage.size) * 100)));
    const circ = 2 * Math.PI * 4.5;
    const offset = circ * (1 - pct / 100);
    const toneCls = pct >= 90 ? "err" : pct >= 75 ? "warn" : "";
    const costVal = s.usage.cost?.amount != null ? ` · 预估 ${s.usage.cost.currency || "$"}${s.usage.cost.amount}` : "";
    el.usageText.innerHTML = `<span class="usage-pill ${toneCls}"><svg class="usage-ring" viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.5" fill="none" stroke="currentColor" stroke-opacity="0.22" stroke-width="1.6"></circle><circle cx="6" cy="6" r="4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" stroke-linecap="round"></circle></svg><span>${pct}%</span></span>`;
    el.usageText.title = `上下文占用 ${s.usage.used.toLocaleString()} / ${s.usage.size.toLocaleString()} tokens (${pct}%)${costVal}`;
  } else {
    el.usageText.innerHTML = "";
    el.usageText.title = "";
  }

  if (isDraft) {
    el.projectPickerBtn.style.display = "inline-flex";
    el.projectPickerLabel.textContent = folderBaseName(activeCwd);
  } else {
    el.projectPickerBtn.style.display = "none";
  }

  const { modeOpt, modelOpt, effortOpt, currentMode, currentModel, currentEffort } =
    getActiveConfigValues();
  el.modePickerLabel.textContent = MODE_META[currentMode]?.label || currentMode || "自动执行";

  if (modelOpt && Array.isArray(modelOpt.options)) {
    const found = flattenConfigOptions(modelOpt).find((o) => o.value === currentModel);
    el.modelPickerBtn.style.display = "inline-flex";
    el.modelPickerLabel.textContent = found?.name || currentModel || "Model";
  } else {
    el.modelPickerBtn.style.display = "none";
  }

  if (effortOpt && Array.isArray(effortOpt.options)) {
    const found = flattenConfigOptions(effortOpt).find((o) => o.value === currentEffort);
    el.effortPickerBtn.style.display = "inline-flex";
    el.effortPickerLabel.textContent = found?.name || currentEffort || "";
  } else {
    el.effortPickerBtn.style.display = "none";
  }

  if (el.fastModePill) {
    const fastOpt = (!isDraft && Array.isArray(s?.configOptions) ? s.configOptions : state.defaultConfigOptions || []).find(
      (o) => o.id === "fast-mode" || o.category === "speed",
    );
    if (fastOpt) {
      const fastOn = fastOpt.type === "boolean" ? fastOpt.currentValue === true : fastOpt.currentValue === "on" || fastOpt.currentValue === "fast";
      el.fastModePill.style.display = "inline-flex";
      el.fastModePill.classList.toggle("on", fastOn);
      el.fastModePill.disabled = isOtherAcct;
      el.fastModePill.title = fastOn ? "Fast mode 已开启（点击关闭）" : "Fast mode 已关闭（点击开启）";
    } else {
      el.fastModePill.style.display = "none";
    }
  }
}

function renderConfigDrawer() {
  const s = state.session;
  const hasSession = Boolean(s && !state.draftingNew);
  el.renameApplyBtn.disabled = !hasSession;
  el.forkSessionBtn.disabled = !hasSession;
  el.deleteSessionBtn.disabled = !hasSession;
  if (el.archiveSessionBtn) {
    el.archiveSessionBtn.disabled = !hasSession;
    const isArchived = hasSession && (state.projectPrefs.archivedSessions || []).includes(s.sessionId);
    el.archiveSessionBtn.textContent = isArchived ? "取消归档" : "归档会话";
  }

  const extra = [];
  if (hasSession && Array.isArray(s.configOptions)) {
    for (const opt of s.configOptions) {
      if (
        opt.id === "mode" ||
        opt.category === "mode" ||
        opt.id === "model" ||
        opt.category === "model" ||
        opt.id === "reasoning_effort" ||
        opt.category === "thought_level" ||
        !Array.isArray(opt.options)
      ) {
        continue;
      }
      const found = flattenConfigOptions(opt).find((o) => o.value === opt.currentValue);
      extra.push(`
        <div class="field-group">
          <label>${escapeHtml(opt.name || opt.id)}</label>
          <button type="button" class="picker-pill outlined" data-extra-picker="${escapeHtml(opt.id)}" style="max-width:100%;justify-content:space-between">
            <span class="picker-pill-text">${escapeHtml(found?.name || opt.currentValue || "选择")}</span>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="6 9 12 15 18 9"></polyline></svg>
          </button>
        </div>
      `);
    }
  }
  const html = extra.join("");
  if (el.extraConfigControls.innerHTML !== html) {
    el.extraConfigControls.innerHTML = html;
  }
}

function toolKindIconSvg(kind) {
  if (kind === "execute") {
    return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"></polyline><line x1="12" y1="19" x2="20" y2="19"></line></svg>`;
  }
  if (kind === "edit" || kind === "delete" || kind === "move") {
    return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>`;
  }
  if (kind === "search") {
    return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>`;
  }
  return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>`;
}

function updateScrollBottomBtn() {
  if (!el.scrollBottomBtn || !el.timelineScroll) return;
  const gap =
    el.timelineScroll.scrollHeight - el.timelineScroll.scrollTop - el.timelineScroll.clientHeight;
  const show = gap > 140;
  el.scrollBottomBtn.classList.toggle("show", show);
  if (!show) state.hasUnreadBelow = false;
  el.scrollBottomBtn.classList.toggle("has-new", show && state.hasUnreadBelow);
}

function captureOpenDetailsState() {
  for (const det of el.timeline.querySelectorAll("details[data-detail-key]")) {
    const key = det.getAttribute("data-detail-key");
    if (!key) continue;
    const defaultOpen = det.getAttribute("data-default-open") === "1";
    if (det.open) {
      state.openDetailKeys.add(key);
      state.closedDefaultDetailKeys.delete(key);
    } else {
      state.openDetailKeys.delete(key);
      if (defaultOpen) state.closedDefaultDetailKeys.add(key);
    }
  }
}

function isTimelineTextSelected() {
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || !String(sel.toString() || "").trim()) return false;
  return Boolean(
    (sel.anchorNode && el.timeline.contains(sel.anchorNode)) ||
      (sel.focusNode && el.timeline.contains(sel.focusNode)),
  );
}

function collectTurnModifiedFiles(items, beforeIdx) {
  const statsByPath = new Map();
  for (let i = beforeIdx - 1; i >= 0; i--) {
    const prev = items[i];
    if (!prev || prev.kind === "user" || prev.kind === "assistant") break;
    if (prev.kind !== "tool_call") continue;
    for (const c of prev.content || []) {
      if (c?.type === "diff" && c.path) {
        const cur = statsByPath.get(c.path) || { path: c.path, added: 0, removed: 0 };
        const st = computeDiffStats(c);
        cur.added += st.added;
        cur.removed += st.removed;
        statsByPath.set(c.path, cur);
      }
    }
    if (prev.toolKind === "edit" || prev.toolKind === "delete" || prev.toolKind === "move") {
      for (const loc of prev.locations || []) {
        if (loc?.path && !statsByPath.has(loc.path)) {
          statsByPath.set(loc.path, { path: loc.path, added: 0, removed: 0 });
        }
      }
    }
  }
  return Array.from(statsByPath.values());
}

function isReadOnlyViewImageToolUi(item) {
  if (!item) return false;
  if (item.toolKind === "read") return true;
  return /^view\s+image\b/i.test(String(item.title || "").trim());
}

function dedupeImageEntries(list) {
  const out = [];
  const seen = new Set();
  for (const img of list) {
    if (!img || typeof img !== "object") continue;
    const key = getImageCacheKey(img) || img.name;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(img);
  }
  return out;
}

function collectGroupGeneratedImages(groupItems) {
  const imgs = [];
  for (const item of groupItems) {
    if (item?.kind !== "tool_call" || item.status === "failed" || isReadOnlyViewImageToolUi(item)) continue;
    for (const c of item.content || []) {
      if (c?.type === "image") imgs.push(c);
    }
  }
  return dedupeImageEntries(imgs);
}

function collectTurnGeneratedImages(items, beforeIdx, directImages = []) {
  const imgs = [];
  for (let i = beforeIdx - 1; i >= 0; i--) {
    const prev = items[i];
    if (!prev || prev.kind === "user" || prev.kind === "assistant") break;
    if (prev.kind !== "tool_call" || prev.status === "failed" || isReadOnlyViewImageToolUi(prev)) continue;
    for (const c of prev.content || []) {
      if (c?.type === "image") imgs.push(c);
    }
  }
  if (Array.isArray(directImages)) {
    imgs.push(...directImages);
  }
  return dedupeImageEntries(imgs);
}

function renderSingleActivityItem(item, chevronSvg) {
  if (item.kind === "thought") {
    const key = `thought:${item.id}`;
    const defaultOpen = Boolean(item.streaming);
    const isOpen =
      state.openDetailKeys.has(key) || (defaultOpen && !state.closedDefaultDetailKeys.has(key));
    return `
      <details class="activity-row" data-detail-key="${escapeHtml(key)}" data-default-open="${defaultOpen ? "1" : "0"}" ${isOpen ? "open" : ""}>
        <summary>
          ${chevronSvg}
          <span class="act-dot ${item.streaming ? "running" : "completed"}"></span>
          <span class="act-title">${item.streaming ? "思考中…" : "已思考"}</span>
        </summary>
        <div class="activity-body">${escapeHtml(item.text)}</div>
      </details>
    `;
  }

  const key = `tool:${item.id}`;
  const isOpen = state.openDetailKeys.has(key);
  const filePaths = new Set();
  for (const loc of item.locations || []) {
    if (loc?.path) filePaths.add(loc.path);
  }
  for (const c of item.content || []) {
    if (c?.type === "diff" && c.path) filePaths.add(c.path);
  }
  const fileRow =
    filePaths.size > 0
      ? `<div class="file-link-row">${Array.from(filePaths)
          .map(
            (p) =>
              `<button type="button" class="file-chip" data-open-file="${escapeHtml(p)}" title="${state.canMessageHost ? "在 Antigravity 中打开文件" : "复制文件路径"}">${escapeHtml(folderBaseName(p))}</button>`,
          )
          .join("")}</div>`
      : "";

  const trimToolText = (raw) => {
    const str = String(raw ?? "");
    if (str.length <= 12000) return str;
    return `${str.slice(0, 8000)}\n\n... [中间已省略 ${(str.length - 11000).toLocaleString()} 字以保持流畅] ...\n\n${str.slice(-3000)}`;
  };
  const rawObj = item.rawInput && typeof item.rawInput === "object" && !Array.isArray(item.rawInput)
    ? item.rawInput
    : null;
  const cmdStr =
    typeof rawObj?.command === "string"
      ? rawObj.command
      : typeof rawObj?.cmd === "string"
        ? rawObj.cmd
        : Array.isArray(rawObj?.command)
          ? rawObj.command.join(" ")
          : "";
  const isExecuteTool = item.toolKind === "execute" || Boolean(cmdStr) || typeof item.terminalOutput === "string";
  const isMcpTool = Boolean(rawObj?.server && rawObj?.tool);
  const isSearchTool = item.toolKind === "search" && (rawObj?.query || rawObj?.action?.url);
  const hasDiff = (item.content || []).some((c) => c?.type === "diff");
  const hasExitCode = typeof item.exitCode === "number";

  const parts = [];
  if (isExecuteTool && (cmdStr || item.terminalOutput || hasExitCode)) {
    const cmdText = cmdStr || item.title || "command";
    const textChunks = (item.content || [])
      .filter((c) => c?.type === "text" && c.text)
      .map((c) => c.text)
      .join("\n");
    const outText = item.terminalOutput || textChunks || (typeof item.rawOutput === "string" ? item.rawOutput : "");
    const copyCmdId = registerCopyText(cmdText);
    const exitBadge = hasExitCode
      ? `<span class="term-exit ${item.exitCode === 0 ? "ok" : "err"}">exit ${item.exitCode}</span>`
      : item.status === "failed"
        ? `<span class="term-exit err">失败</span>`
        : "";
    parts.push(`
      <div class="term-card">
        <div class="term-card-head">
          <span class="term-cmd" title="${escapeHtml(cmdText)}"><span class="term-cmd-prompt">$</span>${escapeHtml(cmdText)}</span>
          <span class="term-card-right">${exitBadge}<button type="button" class="mini-btn" data-copy-id="${copyCmdId}">复制</button></span>
        </div>
        ${rawObj?.cwd ? `<div class="term-cwd">${escapeHtml(rawObj.cwd)}</div>` : ""}
        ${outText ? `<pre class="term-output">${escapeHtml(trimToolText(outText))}</pre>` : `<div class="hint" style="padding:6px 9px">${item.status === "completed" ? "无输出" : "正在执行…"}</div>`}
      </div>
    `);
    for (const c of item.content || []) {
      if (c?.type === "image") parts.push(renderImageCardHtml(c, { compact: true }));
      else if (c?.type === "diff") parts.push(renderDiffText(c));
    }
  } else {
    if (isMcpTool) {
      parts.push(`<div class="native-meta-head"><span class="native-tag accent">MCP ${escapeHtml(rawObj.server)} / ${escapeHtml(rawObj.tool)}</span>${item.mcpProgress ? `<span class="hint">${escapeHtml(item.mcpProgress)}</span>` : ""}</div>`);
      if (rawObj.arguments && Object.keys(rawObj.arguments).length > 0) {
        parts.push(`<pre class="term-output">${escapeHtml(trimToolText(JSON.stringify(rawObj.arguments, null, 2)))}</pre>`);
      }
    } else if (isSearchTool) {
      const target = rawObj.query || rawObj.action?.url || "";
      parts.push(`<div class="native-meta-head"><span class="native-tag accent">搜索</span><span style="min-width:0;overflow:hidden;text-overflow:ellipsis">${escapeHtml(target)}</span></div>`);
    } else if (item.rawInput && !hasDiff) {
      parts.push(
        `<pre class="term-output">${escapeHtml(
          trimToolText(
            typeof item.rawInput === "string"
              ? item.rawInput
              : JSON.stringify(item.rawInput, null, 2),
          ),
        )}</pre>`,
      );
    }
    for (const c of item.content || []) {
      if (c.type === "diff") parts.push(renderDiffText(c));
      else if (c.type === "text") parts.push(`<pre class="term-output">${escapeHtml(trimToolText(c.text))}</pre>`);
      else if (c.type === "image") parts.push(renderImageCardHtml(c, { compact: true }));
      else if (c.type === "terminal") continue;
      else parts.push(`<pre class="term-output">${escapeHtml(trimToolText(JSON.stringify(c)))}</pre>`);
    }
  }

  let titleSuffix = "";
  if (hasDiff) {
    let added = 0;
    let removed = 0;
    for (const c of item.content || []) {
      if (c?.type === "diff") {
        const st = computeDiffStats(c);
        added += st.added;
        removed += st.removed;
      }
    }
    if (added || removed) {
      titleSuffix = ` <span class="file-stat-add">+${added}</span> <span class="file-stat-del">-${removed}</span>`;
    }
  } else if (hasExitCode && item.exitCode !== 0) {
    titleSuffix = ` <span class="term-exit err">exit ${item.exitCode}</span>`;
  }
  const kindTag = TOOL_KIND_LABELS[item.toolKind] || "";
  const prefix = kindTag ? `[${kindTag}] ` : "";
  return `
    <details class="activity-row" data-detail-key="${escapeHtml(key)}" data-default-open="0" ${isOpen ? "open" : ""}>
      <summary>
        ${chevronSvg}
        <span class="act-dot ${escapeHtml(item.status || "pending")}"></span>
        ${toolKindIconSvg(item.toolKind)}
        <span class="act-title">${escapeHtml(prefix + item.title)}${titleSuffix}</span>
      </summary>
      <div class="activity-body">${fileRow}${parts.join("\n\n") || "无输出"}</div>
    </details>
  `;
}

function summarizeActivityGroup(groupItems) {
  const counts = { read: 0, edit: 0, execute: 0, search: 0, thought: 0, other: 0 };
  let totalAdded = 0;
  let totalRemoved = 0;
  let failedCount = 0;
  let activeTitle = "";
  let hasFailed = false;
  let isActive = false;

  for (const item of groupItems) {
    if (item.kind === "thought") {
      counts.thought += 1;
      if (item.streaming) {
        isActive = true;
        activeTitle = "思考中…";
      }
      continue;
    }
    const k = item.toolKind;
    if (k === "read") counts.read += 1;
    else if (k === "edit" || k === "delete" || k === "move") counts.edit += 1;
    else if (k === "execute") counts.execute += 1;
    else if (k === "search") counts.search += 1;
    else counts.other += 1;

    for (const c of item.content || []) {
      if (c?.type === "diff") {
        const st = computeDiffStats(c);
        totalAdded += st.added;
        totalRemoved += st.removed;
      }
    }

    if (item.status === "failed" || (typeof item.exitCode === "number" && item.exitCode !== 0)) {
      hasFailed = true;
      failedCount += 1;
    }
    if (item.status === "running" || item.status === "in_progress" || item.status === "pending") {
      isActive = true;
      activeTitle = `${TOOL_KIND_LABELS[k] ? `[${TOOL_KIND_LABELS[k]}] ` : ""}${item.title || "处理中"}`;
    }
  }

  const statParts = [];
  if (counts.read > 0) statParts.push(`读 ${counts.read}`);
  if (counts.edit > 0) {
    statParts.push(totalAdded || totalRemoved ? `改 ${counts.edit} (+${totalAdded}/-${totalRemoved})` : `改 ${counts.edit}`);
  }
  if (counts.execute > 0) statParts.push(`终端 ${counts.execute}`);
  if (counts.search > 0) statParts.push(`搜 ${counts.search}`);
  if (counts.other > 0) statParts.push(`工具 ${counts.other}`);
  if (counts.thought > 0) statParts.push(`思考 ${counts.thought}`);
  if (failedCount > 0) statParts.push(`失败 ${failedCount}`);

  const label = isActive
    ? `进行中 (${groupItems.length} 步) · ${activeTitle || statParts.join(" / ")}`
    : `过程步骤 (${groupItems.length} 步) · ${statParts.join(" / ")}`;
  const dotClass = isActive ? "running" : hasFailed ? "failed" : "completed";
  return { label, dotClass };
}

function renderTimeline() {
  if (state.loadingSessionId && state.loadingSessionId === state.activeSessionId && state.session?.sessionId !== state.activeSessionId) {
    const loadingSig = `loading:${state.loadingSessionId}`;
    if (state.lastRenderedSignature !== loadingSig) {
      state.lastRenderedSignature = loadingSig;
      el.timeline.innerHTML = `<div class="empty-state"><div class="live-indicator" style="justify-content:center"><span class="thread-spinner"></span><span>正在加载会话记录…</span></div></div>`;
    }
    return;
  }
  const s = state.session;
  const currentSid = s?.sessionId || null;
  const hasRealTimeline =
    !state.draftingNew && s && Array.isArray(s.timeline) && s.timeline.length > 0;

  if (!hasRealTimeline && !state.optimisticUserText) {
    state.lastRenderedSessionId = currentSid;
    const cwdDisplay =
      (!state.draftingNew && s?.cwd) || state.selectedCwd || state.defaultCwd || "当前工作区";
    const folderName = folderBaseName(cwdDisplay);
    const emptySig = `empty:${state.draftingNew ? "draft" : s?.sessionId || "none"}:${cwdDisplay}:${state.sessions.length}`;
    if (state.lastRenderedSignature !== emptySig) {
      state.lastRenderedSignature = emptySig;

      const chipsHtml = STARTER_PROMPTS.map(
        (p) =>
          `<button type="button" class="starter-item" data-starter="${escapeHtml(p)}"><span>${escapeHtml(p)}</span><span class="hint">↗</span></button>`,
      ).join("");

      el.timeline.innerHTML = `
        <div class="empty-state">
          <div class="empty-mark">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="4 17 10 11 4 5"></polyline>
              <line x1="12" y1="19" x2="20" y2="19"></line>
            </svg>
          </div>
          <h2>${s && !state.draftingNew ? escapeHtml(s.title) : "和 Codex 一起工作"}</h2>
          <p class="empty-sub">默认与当前 Antigravity 对话共享工作区，随时协作与接力</p>
          <div class="empty-project-row">
            <button id="emptyProjectPickerBtn" type="button" class="picker-pill outlined" title="${escapeHtml(cwdDisplay)}">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
              <span id="emptyProjectLabel" class="picker-pill-text">${escapeHtml(folderName)}</span>
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="6 9 12 15 18 9"></polyline></svg>
            </button>
          </div>
          <div class="starter-grid">${chipsHtml}</div>
        </div>
      `;
    } else {
      const lbl = document.getElementById("emptyProjectLabel");
      if (lbl) lbl.textContent = folderName;
    }
    updateScrollBottomBtn();
    return;
  }

  const timelineItems = hasRealTimeline ? [...s.timeline] : [];
  if (state.optimisticUserText) {
    const lastUser = [...timelineItems].reverse().find((i) => i.kind === "user");
    if (!lastUser || lastUser.text !== state.optimisticUserText) {
      timelineItems.push({
        id: "optimistic_user",
        kind: "user",
        author: "user",
        text: state.optimisticUserText,
        images: state.optimisticImages.length > 0 ? state.optimisticImages : undefined,
      });
    }
  }

  const isRunning = Boolean(state.optimisticUserText || s?.status === "running");
  const sig = JSON.stringify([
    currentSid || "",
    s?.status || "optimistic",
    s?.lastError || "",
    state.optimisticUserText || "",
    timelineItems.map((i) => [
      i.id,
      i.updatedAt,
      i.status,
      i.text?.length || 0,
      i.content?.length || 0,
      Array.isArray(i.content) ? i.content.filter((c) => c?.type === "image").map((c) => c.imageId || c.path || "").join(",") : "",
      i.terminalOutput?.length || 0,
      i.exitCode ?? "",
      i.removed ? 1 : 0,
      i.entries?.length || 0,
      i.images?.length || 0,
    ]),
  ]);
  if (sig === state.lastRenderedSignature) return;

  const switchedSession = state.lastRenderedSessionId !== currentSid;
  if (switchedSession) {
    state.openDetailKeys.clear();
    state.closedDefaultDetailKeys.clear();
  } else if (isTimelineTextSelected()) {
    // 同一会话轮询刷新期间，若用户正在选中回复文本准备复制，则暂缓重绘避免冲掉选区
    return;
  } else {
    captureOpenDetailsState();
  }

  state.lastRenderedSignature = sig;
  state.lastRenderedSessionId = currentSid;

  const nearBottom =
    el.timelineScroll.scrollHeight - el.timelineScroll.scrollTop - el.timelineScroll.clientHeight < 72;

  copyStore.clear();
  copySeq = 0;

  const chevronSvg = `<svg class="act-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>`;
  const copySvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`;
  const sendSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"></path><polyline points="16 6 12 2 8 6"></polyline><line x1="12" y1="2" x2="12" y2="15"></line></svg>`;

  const renderedChunks = [];
  for (let i = 0; i < timelineItems.length; i++) {
    const item = timelineItems[i];
    if (item.kind === "thought" || item.kind === "tool_call") {
      const group = [item];
      while (
        i + 1 < timelineItems.length &&
        (timelineItems[i + 1].kind === "thought" || timelineItems[i + 1].kind === "tool_call")
      ) {
        group.push(timelineItems[++i]);
      }
      if (group.length === 1) {
        renderedChunks.push(renderSingleActivityItem(group[0], chevronSvg));
      } else {
        const gKey = `grp:${group[0].id}`;
        const isGroupOpen = state.openDetailKeys.has(gKey);
        const { label, dotClass } = summarizeActivityGroup(group);
        const childrenHtml = group.map((g) => renderSingleActivityItem(g, chevronSvg)).join("");
        renderedChunks.push(`
          <details class="activity-group" data-detail-key="${escapeHtml(gKey)}" data-default-open="0" ${isGroupOpen ? "open" : ""}>
            <summary>
              ${chevronSvg}
              <span class="act-dot ${dotClass}"></span>
              <span class="act-title">${escapeHtml(label)}</span>
            </summary>
            <div class="activity-group-list">${childrenHtml}</div>
          </details>
        `);
      }
      // 若工具组内生成了图片且后面尚未紧跟同回合助手回复，则直接在对话流内展开预览卡片
      const nextItem = timelineItems[i + 1];
      if (!nextItem || nextItem.kind !== "assistant") {
        const groupImages = collectGroupGeneratedImages(group);
        if (groupImages.length > 0) {
          renderedChunks.push(renderGeneratedImagesCardHtml(groupImages));
        }
      }
      continue;
    }

    if (item.kind === "user") {
      const isModel = item.author === "model";
      const cls = isModel ? "user-bubble from-model" : "user-bubble";
      const metaParts = [];
      if (isModel) metaParts.push(`<span class="tag-model">Antigravity</span>`);
      if (item.steering) metaParts.push(`<span>插话</span>`);
      const userCopyId = registerCopyText(item.text || "");
      const imgsHtml =
        Array.isArray(item.images) && item.images.length > 0
          ? `<div class="user-images">${item.images
              .map(
                (img) =>
                  `<img class="user-img-thumb" src="${escapeHtml(img.dataUrl)}" alt="${escapeHtml(img.name || "image")}" title="${escapeHtml(img.name || "附带图片")}" />`,
              )
              .join("")}</div>`
          : "";
      const mentionsHtml =
        Array.isArray(item.mentions) && item.mentions.length > 0
          ? `<div class="user-mentions">${item.mentions
              .map(
                (m) =>
                  `<button type="button" class="mention-chip" data-open-file="${escapeHtml(m.path || m.relPath || m.name)}" title="${escapeHtml(m.path || m.name)}" style="cursor:pointer">@${escapeHtml(m.name || m.relPath)}</button>`,
              )
              .join("")}</div>`
          : "";
      renderedChunks.push(`
        <div class="user-turn">
          ${metaParts.length ? `<div class="user-meta">${metaParts.join(" · ")}</div>` : ""}
          <div class="${cls}">${mentionsHtml}${imgsHtml}${renderMarkdownLite(item.text)}</div>
          ${item.text ? `<div class="user-actions"><button type="button" class="mini-icon-btn" data-copy-id="${userCopyId}" title="复制">${copySvg}</button><button type="button" class="mini-btn" data-edit-prompt="${userCopyId}" title="回填到输入框修改重发">编辑重发</button></div>` : ""}
        </div>
      `);
      continue;
    }

    if (item.kind === "assistant") {
      const copyId = registerCopyText(item.text);
      const modifiedFiles = collectTurnModifiedFiles(timelineItems, i);
      const generatedImages = collectTurnGeneratedImages(timelineItems, i, item.images || []);
      const generatedImagesHtml =
        generatedImages.length > 0 ? renderGeneratedImagesCardHtml(generatedImages) : "";
      const filesCardHtml =
        !item.streaming && modifiedFiles.length > 0
          ? `<div class="turn-files-card"><span class="turn-files-label">本轮改动 (${modifiedFiles.length})</span>${modifiedFiles
              .map((f) => {
                const statHtml =
                  f.added || f.removed
                    ? ` ${f.added ? `<span class="file-stat-add">+${f.added}</span>` : ""}${f.removed ? ` <span class="file-stat-del">-${f.removed}</span>` : ""}`
                    : "";
                return `<button type="button" class="file-chip" data-open-file="${escapeHtml(f.path)}" title="${state.canMessageHost ? "在 Antigravity 中打开文件" : "复制文件路径"}">${escapeHtml(folderBaseName(f.path))}${statHtml}</button>`;
              })
              .join("")}</div>`
          : "";
      const bodyHtml = item.text
        ? `<div class="assistant-body">${renderMarkdownLite(item.text)}</div>`
        : "";
      renderedChunks.push(`
        <div class="assistant-turn">
          ${bodyHtml}
          ${generatedImagesHtml}
          ${filesCardHtml}
          <div class="turn-actions">
            <button type="button" class="mini-icon-btn" data-copy-id="${copyId}" title="复制">${copySvg}</button>
            ${state.canMessageHost ? `<button type="button" class="mini-icon-btn" data-send-reply="${copyId}" title="发回 Antigravity 对话">${sendSvg}</button>` : ""}
            ${item.streaming ? `<span class="hint">输出中…</span>` : ""}
          </div>
        </div>
      `);
      continue;
    }

    if (item.kind === "plan") {
      if (item.removed) continue;
      const pKey = `plan:${item.id}`;
      const isPlanOpen = state.openDetailKeys.has(pKey) || !state.closedDefaultDetailKeys.has(pKey);
      const isMdPlan = item.planType === "markdown" && item.text;
      const list = Array.isArray(item.entries) ? item.entries : [];
      const doneCount = list.filter((e) => e.status === "completed").length;
      const pct = list.length > 0 ? Math.round((doneCount / list.length) * 100) : 0;
      const bodyHtml = isMdPlan
        ? `<div class="assistant-body" style="font-size:12.5px">${renderMarkdownLite(item.text)}</div>`
        : `${list.length > 0 ? `<div class="plan-progress"><div class="plan-progress-fill ${doneCount === list.length ? "done" : ""}" style="width:${pct}%"></div></div>` : ""}${list
            .map((e) => {
              const mark = e.status === "completed" ? "✓" : e.status === "in_progress" ? "●" : "○";
              const stCls = e.status === "completed" ? "completed" : e.status === "in_progress" ? "in_progress" : "";
              return `<div class="plan-entry ${stCls}"><span class="plan-mark">${mark}</span><span>${escapeHtml(e.content)}</span></div>`;
            })
            .join("")}`;
      const titleText = isMdPlan ? "执行计划" : `执行计划 (${doneCount}/${list.length})`;
      renderedChunks.push(`
        <details class="activity-row plan-card" data-detail-key="${escapeHtml(pKey)}" data-default-open="1" ${isPlanOpen ? "open" : ""}>
          <summary>
            ${chevronSvg}
            <span class="act-dot ${!isMdPlan && list.length > 0 && doneCount === list.length ? "completed" : "running"}"></span>
            <span class="act-title">${escapeHtml(titleText)}</span>
          </summary>
          <div style="margin-top:6px">${bodyHtml}</div>
        </details>
      `);
      continue;
    }

    if (item.kind === "compaction") {
      const label =
        item.status === "in_progress"
          ? "正在自动压缩上下文…"
          : item.status === "failed"
            ? `上下文压缩失败${item.error ? `：${item.error}` : ""}`
            : "已自动压缩上下文以释放窗口";
      renderedChunks.push(`<div class="compaction-divider ${item.status === "failed" ? "err" : ""}">${escapeHtml(label)}</div>`);
      continue;
    }

    if (item.kind === "notice") {
      renderedChunks.push(`<div class="notice-banner ${escapeHtml(item.level || "info")}">${escapeHtml(item.text || "")}</div>`);
      continue;
    }

    if (item.kind === "subagent") {
      const sa = item.subagent || {};
      renderedChunks.push(`
        <div class="native-meta-card">
          <div class="native-meta-head">
            <span>子代理：${escapeHtml(item.text || sa.title || sa.sessionId || "subagent")}</span>
            ${sa.status ? `<span class="native-tag accent">${escapeHtml(sa.status)}</span>` : ""}
          </div>
          ${sa.sessionId ? `<span class="hint">会话 ID: ${escapeHtml(sa.sessionId)}</span>` : ""}
        </div>
      `);
      continue;
    }

    if (item.kind === "session_message") {
      const fromId = item.senderSessionId ? folderBaseName(item.senderSessionId).slice(-12) : "其他会话";
      const toId = item.recipientSessionId ? folderBaseName(item.recipientSessionId).slice(-12) : "当前会话";
      renderedChunks.push(`
        <div class="native-meta-card">
          <div class="native-meta-head">
            <span class="native-tag">跨会话消息</span>
            <span class="hint">${escapeHtml(fromId)} → ${escapeHtml(toId)}</span>
          </div>
          <div>${renderMarkdownLite(item.text || "")}</div>
        </div>
      `);
    }
  }

  const html = renderedChunks.join("");

  const lastAssistantText = [...(s?.timeline || [])]
    .reverse()
    .find((i) => i.kind === "assistant")
    ?.text?.slice(-800) || "";
  const isRateLimitZero = Boolean(
    state.rateLimits &&
      (state.rateLimits.ordinaryUsageAllowed === false ||
        state.rateLimits.spendControlReached ||
        (state.rateLimits.primary && state.rateLimits.primary.leftPercent <= 0)),
  );
  const quotaErrRe =
    /usage limit|quota|rate limit|insufficient_quota|not supported when using codex|401|unauthorized|upgrade to pro/i;
  const isQuotaOrAuthErr = Boolean(
    quotaErrRe.test(s?.lastError || "") ||
      quotaErrRe.test(lastAssistantText) ||
      (s?.lastError && isRateLimitZero),
  );
  const errorTipHtml =
    isQuotaOrAuthErr && !s?.isOtherAccount
      ? `<div class="error-card-tip">提示：检测到账号额度或授权受限。可点击下方「切换账号」一键切换其他可用账号，或点「${state.canMessageHost ? "交给 Antigravity 接力" : "复制接力上下文"}」由主助手切换账号/直接接手继续。</div>`
      : "";
  const errorHtml =
    s?.lastError && !isRunning
      ? `<div class="error-card">
          <div class="error-card-msg">${escapeHtml(s.lastError)}</div>
          ${errorTipHtml}
          <div class="error-card-actions">
            ${isQuotaOrAuthErr && !s.isOtherAccount ? `<button type="button" class="btn" data-open-accounts="1" style="height:26px">切换账号</button>` : ""}
            ${(isQuotaOrAuthErr || state.authStale) && !s.isOtherAccount ? `<button type="button" class="btn" data-reconnect-now="1" style="height:26px">重连并刷新</button>` : ""}
            ${!s.isOtherAccount ? `<button type="button" class="btn danger" data-retry-last="1" style="height:26px">重试</button>` : ""}
            <button type="button" class="btn primary" data-handover-session="${escapeHtml(s.sessionId)}" style="height:26px">${state.canMessageHost ? "交给 Antigravity 接力" : "复制接力上下文"}</button>
          </div>
        </div>`
      : "";

  const elapsedSecs = state.runStartedAt
    ? Math.max(0, Math.floor((Date.now() - state.runStartedAt) / 1000))
    : 0;
  const liveHtml = isRunning
    ? `<div class="live-indicator"><span class="thread-spinner"></span><span>Codex 正在处理<span id="liveElapsed">${elapsedSecs > 0 ? ` · ${elapsedSecs}s` : ""}</span></span></div>`
    : "";

  el.timeline.innerHTML = html + errorHtml + liveHtml;
  hydrateVisibleLazyImages();
  if (nearBottom || switchedSession) {
    el.timelineScroll.scrollTop = el.timelineScroll.scrollHeight;
    state.hasUnreadBelow = false;
  } else {
    state.hasUnreadBelow = true;
  }
  updateScrollBottomBtn();
}

function formatPermissionDetail(current) {
  const tc = current?.toolCall || {};
  const raw = tc.rawInput;
  const lines = [];
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (typeof raw.command === "string" && raw.command.trim()) {
      lines.push(`执行命令：\n${raw.command.trim()}`);
    } else if (typeof raw.cmd === "string" && raw.cmd.trim()) {
      lines.push(`执行命令：\n${raw.cmd.trim()}`);
    }
    const pathVal = raw.path || raw.file_path || raw.target_file;
    if (typeof pathVal === "string" && pathVal.trim()) {
      lines.push(`目标文件：${pathVal.trim()}`);
    }
    if (typeof raw.cwd === "string" && raw.cwd.trim()) {
      lines.push(`工作目录：${raw.cwd.trim()}`);
    }
  }
  const locs = (tc.locations || []).map((l) => l?.path).filter(Boolean);
  if (locs.length > 0) {
    lines.push(`涉及路径：${locs.join(", ")}`);
  }
  if (lines.length > 0) {
    return lines.join("\n\n");
  }
  const fallback = raw || tc.locations || tc;
  return typeof fallback === "string" ? fallback : JSON.stringify(fallback, null, 2);
}

function formatPermissionOptionLabel(rawName) {
  const text = String(rawName || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  const prefixMatch = text.match(/^(Yes,\s*and don't ask again for commands that start with\s+)`([\s\S]+)`$/i);
  if (prefixMatch) {
    const cmd = prefixMatch[2];
    if (cmd.length > 42) {
      return `${prefixMatch[1]}\`${cmd.slice(0, 42)}…\``;
    }
    return `${prefixMatch[1]}\`${cmd}\``;
  }
  if (text.length > 72) {
    return `${text.slice(0, 70)}…`;
  }
  return text;
}

function clearPermCountdownTimer() {
  if (state.permCountdownTimer) {
    clearInterval(state.permCountdownTimer);
    state.permCountdownTimer = null;
  }
}

function formatPermDelegationPrompt(session, current) {
  const detail = formatPermissionDetail(current);
  const opts = (current?.options || [])
    .map((o) => `${o.optionId}(${o.name || o.kind || ""})`)
    .join(", ");
  return [
    `[Codex 审批超时委托] 用户在 ${Math.max(1, Math.round((current?.delegateAfterMs || 10000) / 1000))} 秒内未手动处理以下审批，请由 Antigravity 评估安全性并代理审批：`,
    `- 会话：${session?.title || session?.sessionId} (${session?.sessionId})`,
    `- permissionId：${current.permissionId}`,
    `- 操作：${current.toolCall?.title || current.toolCall?.kind || "操作"}`,
    detail ? `- 详情：\n${detail.slice(0, 600)}` : null,
    opts ? `- 可选项：${opts}` : null,
    ``,
    "1. 请核对 permissions 视图的完整操作、选项和用户授权，仅在明确允许时调用 codex_respond_permission 单次响应。不要重新派发任务。",
    `2. 若属于高危不可逆操作（删除目录/数据、强推 Git、访问敏感凭据等），请勿私自放行，向用户明确告警等待确认。`,
  ]
    .filter((x) => x !== null)
    .join("\n");
}

function updatePermCountdownBanner() {
  if (!el.permCountdownRow || !el.permCountdownText) return;
  const perms = state.session?.pendingPermissions || [];
  const current = perms[0];
  if (!current) {
    el.permCountdownRow.classList.remove("show");
    clearPermCountdownTimer();
    return;
  }

  const isHeld = Boolean(current.holdAutoDelegate || state.heldPermissionIds.has(current.permissionId));
  const hasHost = Boolean(state.session?.watchedByHost || state.canMessageHost);
  if (!hasHost || (!current.delegateAt && !isHeld && !state.delegatedPermissionIds.has(current.permissionId))) {
    el.permCountdownRow.classList.remove("show");
    clearPermCountdownTimer();
    return;
  }

  el.permCountdownRow.classList.add("show");
  if (isHeld) {
    el.permCountdownText.innerHTML = "已暂停自动代审，等待你手动确认";
    if (el.permHoldBtn) el.permHoldBtn.style.display = "none";
    clearPermCountdownTimer();
    return;
  }

  const remainingMs = Math.max(0, (current.delegateAt || 0) - Date.now());
  if (remainingMs > 0) {
    const secs = Math.ceil(remainingMs / 1000);
    el.permCountdownText.innerHTML = `若未处理，<strong>${secs}s</strong> 后将自动交由 Antigravity 代理审批`;
    if (el.permHoldBtn) {
      el.permHoldBtn.style.display = "inline-flex";
      el.permHoldBtn.disabled = false;
    }
    return;
  }

  if (el.permHoldBtn) el.permHoldBtn.style.display = "none";
  clearPermCountdownTimer();

  if (current.delegatedByHost || state.session?.watchedByHost) {
    el.permCountdownText.innerHTML = "已超时，正由 Antigravity 后台接管审批…";
    return;
  }

  if (state.canMessageHost) {
    el.permCountdownText.innerHTML = "已超时，已自动交由 Antigravity 代理审批";
    if (!state.delegatedPermissionIds.has(current.permissionId)) {
      state.delegatedPermissionIds.add(current.permissionId);
      const msg = formatPermDelegationPrompt(state.session, current);
      // 由服务端与后台监听器竞争同一个通知标记，避免面板重复唤醒主对话。
      void app.callServerTool({
          name: "codex_app_permission",
          arguments: { action: "claim", permissionId: current.permissionId },
        })
        .then(async (res) => {
          if (res?.isError) throw new Error("无法确认委托状态");
          if (!res?.structuredContent?.claimed) return;
          await app.sendMessage({ role: "user", content: [{ type: "text", text: msg }] });
          showToast("审批超时，已自动交由 Antigravity 处理");
        })
        .catch(() => {
          el.permCountdownText.innerHTML = "自动代审通知发送失败，请手动点击上方按钮确认";
        });
    }
  }
}

function renderPermissions() {
  const perms = state.session?.pendingPermissions || [];
  if (perms.length === 0) {
    state.lastPermSignature = "";
    state.respondingPermissionId = null;
    el.permBanner.classList.remove("open");
    clearPermCountdownTimer();
    if (el.permCountdownRow) el.permCountdownRow.classList.remove("show");
    return;
  }
  const current = perms[0];
  el.permBanner.classList.add("open");

  const sig = JSON.stringify([
    current.permissionId,
    perms.length,
    current.toolCall?.title || "",
    current.options || [],
    Boolean(current.holdAutoDelegate),
    current.delegateAt || 0,
  ]);
  const busy = state.respondingPermissionId === current.permissionId;

  if (sig === state.lastPermSignature) {
    for (const b of el.permActions.querySelectorAll("button")) {
      b.disabled = busy;
    }
    updatePermCountdownBanner();
    return;
  }
  state.lastPermSignature = sig;

  const fullTitle = `需要批准 (${perms.length})：${current.toolCall?.title || current.toolCall?.kind || "操作"}`;
  el.permTitle.textContent = fullTitle;
  el.permTitle.title = fullTitle;
  el.permDetail.textContent = formatPermissionDetail(current);

  el.permActions.innerHTML = "";
  for (const opt of current.options || []) {
    const btn = document.createElement("button");
    btn.type = "button";
    const rawLabel = opt.name || opt.optionId;
    btn.textContent = formatPermissionOptionLabel(rawLabel);
    btn.title = rawLabel;
    // 仅将单次允许突出为主按钮，永久/前缀放行作为次级按钮，拒绝作为危险按钮
    btn.className =
      opt.kind === "allow_once"
        ? "btn primary"
        : opt.kind === "reject_once" || opt.kind === "reject_always"
          ? "btn danger"
          : "btn";
    btn.disabled = busy;
    btn.onclick = async () => {
      if (state.respondingPermissionId === current.permissionId) return;
      state.respondingPermissionId = current.permissionId;
      for (const b of el.permActions.querySelectorAll("button")) {
        b.disabled = true;
      }
      try {
        const decision = await app.callServerTool({
          name: "codex_app_permission",
          arguments: { action: "respond", permissionId: current.permissionId, optionId: opt.optionId },
        });
        if (decision?.isError) throw new Error(decision.content?.[0]?.text || "审批失败");
        state.respondingPermissionId = null;
        showToast(decision.structuredContent?.outcome === "already_resolved" ? "该审批已结束" : "已提交审批");
        await fetchSnapshot(state.activeSessionId);
      } catch (err) {
        state.respondingPermissionId = null;
        showToast(err?.message || "审批失败");
        for (const b of el.permActions.querySelectorAll("button")) {
          b.disabled = false;
        }
      }
    };
    el.permActions.appendChild(btn);
  }

  updatePermCountdownBanner();
  if (
    !state.permCountdownTimer &&
    !current.holdAutoDelegate &&
    !state.heldPermissionIds.has(current.permissionId) &&
    current.delegateAt &&
    (state.session?.watchedByHost || state.canMessageHost)
  ) {
    state.permCountdownTimer = setInterval(updatePermCountdownBanner, 250);
  }
}

function formatResetShort(resetsAtMs) {
  if (!resetsAtMs || !Number.isFinite(resetsAtMs)) return "";
  const d = new Date(resetsAtMs);
  const now = new Date();
  const diffMs = resetsAtMs - now.getTime();
  if (d.toDateString() === now.toDateString() || (diffMs > -300000 && diffMs < 12 * 3600000)) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function formatResetFull(resetsAtMs) {
  if (!resetsAtMs || !Number.isFinite(resetsAtMs)) return "";
  const d = new Date(resetsAtMs);
  return d.toLocaleString([], {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function formatCountdownZh(diffMs) {
  const mins = Math.max(1, Math.round(diffMs / 60000));
  if (mins < 60) return `${mins}分钟后`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0 ? `${hours}小时${remMins}分后` : `${hours}小时后`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}天${remHours}小时后` : `${days}天后`;
}

function formatAccountQuotaReset(resetsAtMs, nowMs = Date.now()) {
  if (!resetsAtMs || !Number.isFinite(resetsAtMs)) {
    return { text: "", title: "" };
  }
  const d = new Date(resetsAtMs);
  const now = new Date(nowMs);
  const sameDay = d.toDateString() === now.toDateString();
  const timeText = d.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const dateTimeText = sameDay
    ? `今天 ${timeText}`
    : `${d.getMonth() + 1}/${d.getDate()} ${timeText}`;
  const diffMs = resetsAtMs - nowMs;
  if (diffMs <= 0) {
    return {
      text: `应已重置(${dateTimeText})`,
      title: `原定 ${formatResetFull(resetsAtMs)} 重置，建议点击刷新确认最新额度`,
      passed: true,
    };
  }
  const countdown = formatCountdownZh(diffMs);
  return {
    text: `${dateTimeText} 重置`,
    title: `将于 ${formatResetFull(resetsAtMs)} 重置（约 ${countdown}）`,
    passed: false,
  };
}

function quotaLevelClass(leftPercent, exhausted = false) {
  if (exhausted || leftPercent <= 10) return "err";
  if (leftPercent <= 30) return "warn";
  return "";
}

function renderQuotaDisplay() {
  const showQuota = state.pluginSettings?.showQuota !== false;
  if (!showQuota) {
    if (el.sideQuota) el.sideQuota.style.display = "none";
    if (el.headerQuotaPill) el.headerQuotaPill.style.display = "none";
    return;
  }
  const rl = state.rateLimits;
  const isApiKey = state.authStatus?.type === "api-key";
  if (el.sideQuota) {
    if (!state.connected || (isApiKey && !rl)) {
      el.sideQuota.style.display = "none";
    } else if (!rl) {
      el.sideQuota.style.display = "flex";
      if (el.quotaPlanBadge) el.quotaPlanBadge.style.display = "none";
      if (el.quotaRows) {
        el.quotaRows.innerHTML = `<div class="hint">${
          state.rateLimitsLoading
            ? "正在获取额度…"
            : state.backendNeedsReload
              ? "需重载插件以启用额度读取"
              : "暂无额度数据（点击右上刷新）"
        }</div>`;
      }
    } else {
      el.sideQuota.style.display = "flex";
      if (el.quotaPlanBadge) {
        const badgeText = rl.credits?.unlimited
          ? "无限"
          : rl.credits?.hasCredits && Number(rl.credits.balance) > 0
            ? `$${rl.credits.balance}`
            : rl.planType || "";
        if (badgeText) {
          el.quotaPlanBadge.textContent = badgeText;
          el.quotaPlanBadge.style.display = "inline-block";
        } else {
          el.quotaPlanBadge.style.display = "none";
        }
      }

      const windows = [rl.primary, rl.secondary].filter(Boolean);
      const exhausted = rl.ordinaryUsageAllowed === false || Boolean(rl.spendControlReached);
      if (el.quotaRows) {
        if (windows.length === 0) {
          el.quotaRows.innerHTML = `<div class="hint">${rl.credits?.unlimited ? "无限制额度" : "已连接账号"}</div>`;
        } else {
          el.quotaRows.innerHTML = windows
            .map((w) => {
              const cls = quotaLevelClass(w.leftPercent, exhausted);
              const shortReset = formatResetShort(w.resetsAtMs);
              const fullReset = formatResetFull(w.resetsAtMs);
              const title = `${w.windowLabel} 窗口：剩余 ${w.leftPercent}%（已用 ${w.usedPercent}%）${fullReset ? `，${fullReset} 重置` : ""}`;
              return `
                <div class="quota-row" title="${escapeHtml(title)}">
                  <span class="quota-label">${escapeHtml(w.windowLabel)}</span>
                  <div class="quota-bar"><div class="quota-bar-fill ${cls}" style="width:${w.leftPercent}%"></div></div>
                  <span class="quota-val">${w.leftPercent}%${shortReset ? `<span class="quota-reset">${escapeHtml(shortReset)}</span>` : ""}</span>
                </div>
              `;
            })
            .join("");
        }
      }
    }
  }

  if (el.quotaSwitchAcctBtn) {
    const showSwitch = Boolean(
      state.connected &&
        rl &&
        (rl.ordinaryUsageAllowed === false ||
          rl.spendControlReached ||
          (rl.primary && rl.primary.leftPercent <= 10)),
    );
    el.quotaSwitchAcctBtn.style.display = showSwitch ? "inline-flex" : "none";
  }

  if (el.quotaRefreshBtn) {
    el.quotaRefreshBtn.disabled = !state.connected || state.rateLimitsLoading;
  }

  if (el.headerQuotaPill) {
    if (!state.connected || !rl) {
      el.headerQuotaPill.style.display = "none";
    } else {
      const windows = [rl.primary, rl.secondary].filter(Boolean);
      if (windows.length === 0) {
        el.headerQuotaPill.style.display = "none";
      } else {
        const exhausted = rl.ordinaryUsageAllowed === false || Boolean(rl.spendControlReached);
        const minLeft = Math.min(...windows.map((w) => w.leftPercent));
        const levelCls = quotaLevelClass(minLeft, exhausted);
        const loadingCls = state.rateLimitsLoading ? "loading" : "";
        el.headerQuotaPill.className = `header-quota-pill ${levelCls} ${loadingCls}`.trim();
        el.headerQuotaPill.textContent = windows
          .map((w) => `${w.windowLabel} ${w.leftPercent}%`)
          .join(" · ");
        el.headerQuotaPill.title = windows
          .map((w) => {
            const fullReset = formatResetFull(w.resetsAtMs);
            return `${w.windowLabel}：剩余 ${w.leftPercent}%（已用 ${w.usedPercent}%）${fullReset ? ` · 重置 ${fullReset}` : ""}`;
          })
          .join("\n") + (state.rateLimitsLoading ? "\n正在刷新额度…" : "\n点击刷新额度");
        el.headerQuotaPill.style.display = "inline-flex";
      }
    }
  }
}

function renderAccountFooter() {
  if (!el.sideFooter || !el.accountStatusDot || !el.accountStatusLabel) return;
  const auth = state.authStatus;
  const ver = state.codexBinaryVersion ? ` · CLI ${state.codexBinaryVersion}` : "";
  const isUnauth = auth?.type === "unauthenticated" || auth?.type === "none";

  el.sideFooter.classList.toggle("stale", Boolean(state.authStale));
  el.accountStatusDot.className = "account-dot";

  if (!state.connected) {
    el.accountStatusDot.classList.add("off");
    el.accountStatusLabel.textContent = "未连接";
    el.accountStatusPill.title = "尚未连接到 Codex";
  } else if (state.authStale) {
    el.accountStatusDot.classList.add("warn");
    el.accountStatusLabel.textContent = "检测到切号 · 点击重连";
    el.accountStatusPill.title = `检测到外部账号切换（当前仍使用旧进程${ver}），请点击右侧重连刷新模型权限`;
  } else if (isUnauth) {
    el.accountStatusDot.classList.add("warn");
    el.accountStatusLabel.textContent = "未登录 Codex";
    el.accountStatusPill.title = `请在 Codex 中登录后点击右侧重连${ver}`;
  } else if (auth?.label) {
    const activeSaved = (state.accountsData?.accounts || []).find(
      (a) => a.isActive || (state.currentAccountId && a.accountId === state.currentAccountId),
    );
    const displayLabel = activeSaved?.alias
      ? `${activeSaved.alias} (${auth.email || activeSaved.email || auth.label})`
      : auth.label;
    el.accountStatusLabel.textContent = displayLabel;
    el.accountStatusPill.title = `当前账号：${displayLabel}${ver}（点击管理与切换）`;
  } else {
    el.accountStatusLabel.textContent = `Codex 已连接${ver}`;
    el.accountStatusPill.title = `Codex 已连接${ver}`;
  }

  if (el.reconnectBtn) {
    el.reconnectBtn.disabled = !state.connected || state.reconnecting;
  }
}

function renderHandoverBanner() {
  if (!el.handoverBanner) return;
  const s = state.session;
  const isDraft = state.draftingNew || !s;
  const show = !isDraft && Boolean(s?.isOtherAccount);
  el.handoverBanner.classList.toggle("open", show);
  if (!show) return;

  const acctHint = s.accountEmail || s.accountId ? `（${s.accountEmail || s.accountId.slice(0, 8)}）` : "";
  if (el.handoverTitle) {
    el.handoverTitle.textContent = `跨账号只读会话${acctHint}`;
  }
  if (el.handoverSub) {
    el.handoverSub.textContent = state.canMessageHost
      ? "该会话属于其他 Codex 账号，无法在当前账号直接续跑；点击右侧由 Antigravity 读取原进度并在当前账号接力继续。"
      : "该会话属于其他 Codex 账号，可复制完整接力上下文并粘贴到 Antigravity 对话中继续任务。";
  }
  if (el.handoverRelayBtn) {
    el.handoverRelayBtn.style.display = state.canMessageHost ? "inline-flex" : "none";
    el.handoverRelayBtn.disabled = state.handoverInFlight;
    el.handoverRelayBtn.textContent = state.handoverInFlight
      ? "正在交接…"
      : "交给 Antigravity 接力继续";
  }
  if (el.handoverCopyBtn) {
    el.handoverCopyBtn.disabled = state.handoverInFlight;
  }
}

const SWARM_STATUS_LABELS = {
  active: { text: "协作中", cls: "active" },
  paused: { text: "已暂停", cls: "warn" },
  completed: { text: "已收尾", cls: "" },
  stopped: { text: "已停止", cls: "err" },
};

const WORKER_STATE_LABELS = {
  starting: { text: "待启动", cls: "" },
  working: { text: "工作中", cls: "active" },
  waiting: { text: "休眠等待", cls: "" },
  waiting_permission: { text: "待审批", cls: "warn" },
  blocked: { text: "已阻塞", cls: "err" },
  stopped: { text: "已停止", cls: "" },
  released: { text: "已释放", cls: "" },
  killed: { text: "已终止", cls: "err" },
  error: { text: "异常", cls: "err" },
};

const MSG_TYPE_LABELS = {
  brief: "派单",
  question: "提问",
  escalation: "升级求助",
  worker_done: "完成交卷",
  decision_gate: "决策门",
  review: "审查",
  update: "汇报",
  handoff: "交接",
  system: "系统",
};

const DELIVERY_LABELS = {
  delivered: "已送达",
  queued: "已入队",
  steered: "已插话",
  pending_approval: "待审批阻塞",
  rejected: "已拒绝",
};

function resetSwarmRenderSignatures() {
  state.lastSwarmHeroSig = "";
  state.lastSwarmPermSig = "";
  state.lastSwarmReqSig = "";
  state.lastSwarmWorkersSig = "";
  state.lastSwarmTasksSig = "";
  state.lastSwarmBoardSig = "";
  state.lastSwarmTargetSig = "";
}

async function fetchSwarmDetail(swarmId = state.activeSwarmId, { background = false } = {}) {
  if (!state.connected || !swarmId) return;
  if (background && state.inFlightSwarmPoll) return;
  if (background) state.inFlightSwarmPoll = true;
  try {
    const res = await app.callServerTool({
      name: "codex_app_swarm",
      arguments: { action: "get", swarmId },
    });
    const sc = res?.structuredContent;
    if (Array.isArray(sc?.swarms)) {
      state.swarms = sc.swarms;
    }
    if (sc?.swarm && sc.swarm.swarmId === state.activeSwarmId) {
      state.activeSwarm = sc.swarm;
    }
    render();
    schedulePolling();
  } catch (err) {
    if (!background) {
      showToast(err?.message || "拉取 Swarm 详情失败");
    }
  } finally {
    if (background) state.inFlightSwarmPoll = false;
  }
}

async function runSwarmAction(action, args = {}, toastMsg = "") {
  if (!state.connected || !state.activeSwarmId || state.swarmBusy) return null;
  state.swarmBusy = true;
  renderSwarmDashboard();
  try {
    const res = await app.callServerTool({
      name: "codex_app_swarm",
      arguments: {
        action,
        swarmId: state.activeSwarmId,
        ...args,
      },
    });
    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || "操作失败");
    }
    const sc = res?.structuredContent;
    if (Array.isArray(sc?.swarms)) state.swarms = sc.swarms;
    if (sc?.swarm) state.activeSwarm = sc.swarm;
    if (toastMsg) showToast(toastMsg);
    return sc;
  } catch (err) {
    showToast(err?.message || "Swarm 操作失败");
    return null;
  } finally {
    state.swarmBusy = false;
    render();
    schedulePolling();
  }
}

function buildSwarmSummaryText(sw) {
  if (!sw) return "";
  const done = (sw.tasks || []).filter((t) => t.status === "done").length;
  const total = (sw.tasks || []).length;
  const lines = [
    `[Codex Swarm 协作汇总] ${sw.title || sw.swarmId}`,
    `- 目标：${sw.goal || "-"}`,
    `- 状态：${SWARM_STATUS_LABELS[sw.status]?.text || sw.status} · 任务完成 ${done}/${total}`,
  ];
  for (const t of sw.tasks || []) {
    lines.push(`- @${t.owner} [${t.status}] ${t.summary || t.title || "-"}`);
  }
  const wtList = (sw.worktreeDiffs || []).filter((d) => !d.error);
  if (wtList.length > 0) {
    lines.push("- 分支改动：");
    for (const d of wtList) {
      lines.push(`  - @${d.workerName}: ${d.branch}（${d.changedFiles || 0} 个文件，${d.worktreePath}）`);
    }
  }
  return lines.join("\n");
}

function renderSwarmDashboard() {
  if (!el.swarmView) return;
  const sw = state.activeSwarm;
  if (!sw || sw.swarmId !== state.activeSwarmId) {
    if (el.swarmHero) {
      el.swarmHero.innerHTML = `<div class="hint">正在加载 Swarm 协作看板…</div>`;
    }
    if (el.swarmWorkersCol) el.swarmWorkersCol.innerHTML = "";
    if (el.swarmTasksStrip) el.swarmTasksStrip.innerHTML = "";
    if (el.swarmBoardScroll) el.swarmBoardScroll.innerHTML = "";
    return;
  }

  const doneCount = (sw.tasks || []).filter((t) => t.status === "done").length;
  const totalCount = (sw.tasks || []).length;
  const statusMeta = SWARM_STATUS_LABELS[sw.status] || { text: sw.status || "未知", cls: "" };
  const canStopAll = sw.status === "active";
  const canFinish = sw.status === "active" || sw.status === "paused";
  const hasWorking = (sw.workers || []).some(
    (w) => w.activeTurnId || w.pendingWake || w.state === "starting",
  );

  // 1. 顶部总览栏
  const heroSig = JSON.stringify([
    sw.swarmId,
    sw.title,
    sw.goal,
    sw.status,
    sw.alert || "",
    sw.readyToFinish,
    sw.hopCount,
    sw.maxAutoHops,
    sw.maxConcurrent,
    doneCount,
    totalCount,
    hasWorking,
    state.swarmBusy,
    state.canMessageHost,
  ]);
  if (el.swarmHero && heroSig !== state.lastSwarmHeroSig) {
    state.lastSwarmHeroSig = heroSig;
    el.swarmHero.innerHTML = `
      <div class="swarm-hero-top">
        <div class="swarm-hero-info">
          <div class="swarm-hero-title-row">
            <span class="swarm-hero-title">${escapeHtml(sw.title || "Swarm 协作")}</span>
            <span class="swarm-badge ${statusMeta.cls}">${escapeHtml(statusMeta.text)}</span>
            ${sw.readyToFinish ? `<span class="swarm-badge active">可收尾</span>` : ""}
            <span class="swarm-badge">任务 ${doneCount}/${totalCount}</span>
            <span class="swarm-badge" title="自动互唤次数 / 上限">互唤 ${sw.hopCount || 0}/${sw.maxAutoHops ?? 6}</span>
            <span class="swarm-badge" title="同账号最大并发成员数">并发 ≤ ${sw.maxConcurrent ?? 3}</span>
          </div>
          <div class="swarm-hero-goal">${escapeHtml(sw.goal || "")}</div>
        </div>
        <div class="swarm-hero-actions">
          <button type="button" class="btn" data-swarm-action="refresh" ${state.swarmBusy ? "disabled" : ""} style="height:26px">刷新</button>
          ${
            canFinish
              ? `<button type="button" class="btn primary" data-swarm-action="finish" ${state.swarmBusy || hasWorking ? "disabled" : ""} title="${hasWorking ? "仍有活动或排队中的成员，请等待完成或先停止" : "汇总成果并正式结束该 Swarm（保留分支供检视）"}" style="height:26px">收尾汇总</button>`
              : ""
          }
          ${
            canStopAll
              ? `<button type="button" class="btn danger" data-swarm-action="stop_swarm" ${state.swarmBusy ? "disabled" : ""} style="height:26px">停止全部</button>`
              : ""
          }
          <button type="button" class="btn" data-swarm-action="handoff" style="height:26px">${state.canMessageHost ? "回传 Antigravity" : "复制汇总"}</button>
          <button type="button" class="btn ghost" data-swarm-action="exit" style="height:26px">退出看板</button>
        </div>
      </div>
      ${sw.alert ? `<div class="swarm-alert-banner"><span>⚠ ${escapeHtml(sw.alert)}</span></div>` : ""}
    `;
  }

  // 2. 集中权限审批条
  const perms = sw.pendingPermissions || [];
  const permSig = JSON.stringify(
    perms.map((p) => [p.permissionId, p.workerName, p.toolCall?.title, (p.options || []).length]),
  );
  if (el.swarmPermStrip && permSig !== state.lastSwarmPermSig) {
    state.lastSwarmPermSig = permSig;
    if (perms.length === 0) {
      el.swarmPermStrip.style.display = "none";
      el.swarmPermStrip.innerHTML = "";
    } else {
      el.swarmPermStrip.style.display = "flex";
      el.swarmPermStrip.innerHTML = perms
        .map((p) => {
          const title = p.toolCall?.title || p.toolCall?.name || p.toolCall?.kind || "执行操作";
          const optsHtml = (p.options || [])
            .map(
              (o) =>
                `<button type="button" class="btn ${o.kind?.startsWith("allow") ? "primary" : ""}" data-swarm-perm-id="${escapeHtml(p.permissionId)}" data-swarm-perm-opt="${escapeHtml(o.optionId)}" style="height:24px;font-size:11px;padding:0 8px">${escapeHtml(o.name || o.optionId)}</button>`,
            )
            .join("");
          return `
            <div class="swarm-perm-item">
              <div class="swarm-perm-meta">
                <strong>[@${escapeHtml(p.workerName)}]</strong> 请求权限：${escapeHtml(title)}
              </div>
              <div class="swarm-perm-btns">${optsHtml}</div>
            </div>
          `;
        })
        .join("");
    }
  }

  // 2.5 待回复请求（question / escalation）、待决议决策门（decision_gate）与停机未报告提醒条
  const openReqs = sw.openRequests || [];
  const openGates = (sw.gates || []).filter((g) => g.status === "open");
  const silentTasks = (sw.tasks || []).filter((t) => t.stoppedWithoutReport);
  const reqSig = JSON.stringify([
    openReqs.map((r) => [r.messageId, r.from, r.type, r.body]),
    openGates.map((g) => [g.gateId, g.taskId, g.question, g.options]),
    silentTasks.map((t) => [t.taskId, t.owner]),
  ]);
  if (el.swarmReqStrip && reqSig !== state.lastSwarmReqSig) {
    state.lastSwarmReqSig = reqSig;
    if (openReqs.length === 0 && openGates.length === 0 && silentTasks.length === 0) {
      el.swarmReqStrip.style.display = "none";
      el.swarmReqStrip.innerHTML = "";
    } else {
      el.swarmReqStrip.style.display = "flex";
      const gateItems = openGates.map((g) => {
        const opts = Array.isArray(g.options) && g.options.length
          ? g.options
              .map(
                (opt) =>
                  `<button type="button" class="btn primary" data-swarm-gate-id="${escapeHtml(g.gateId)}" data-swarm-gate-res="${escapeHtml(opt)}" style="height:24px;font-size:11px;padding:0 8px">${escapeHtml(opt)}</button>`,
              )
              .join("")
          : `<input type="text" class="swarm-gate-input" data-swarm-gate-input="${escapeHtml(g.gateId)}" placeholder="输入决议" style="height:24px;width:110px;font-size:11px;padding:0 6px;border-radius:4px;border:1px solid var(--border);background:var(--bg);color:var(--fg)" /><button type="button" class="btn primary" data-swarm-gate-submit="${escapeHtml(g.gateId)}" style="height:24px;font-size:11px;padding:0 8px">决议</button>`;
        return `
          <div class="swarm-req-item">
            <div class="swarm-req-meta" title="${escapeHtml(g.question || "")}">
              <strong>[决策门 · ${escapeHtml(g.taskId)}]</strong> ${escapeHtml(g.question || "")}
            </div>
            <div class="swarm-perm-btns">${opts}</div>
          </div>`;
      });
      const reqItems = openReqs.map(
        (r) => `
          <div class="swarm-req-item">
            <div class="swarm-req-meta" title="${escapeHtml(r.body || "")}">
              <strong>[@${escapeHtml(r.from)}]</strong> ${escapeHtml(MSG_TYPE_LABELS[r.type] || r.type)}：${escapeHtml(r.body || "")}
            </div>
            <button type="button" class="btn primary" data-swarm-reply-to="${escapeHtml(r.messageId)}" data-swarm-reply-worker="${escapeHtml(r.from)}" style="height:24px;font-size:11px;padding:0 8px">回复</button>
          </div>`,
      );
      const silentItems = silentTasks.map(
        (t) => `
          <div class="swarm-req-item">
            <div class="swarm-req-meta">
              <strong>[@${escapeHtml(t.owner)}]</strong> 回合结束未调用 task_report 提交状态
            </div>
            <button type="button" class="btn" data-swarm-nudge-worker="${escapeHtml(t.owner)}" style="height:24px;font-size:11px;padding:0 8px">提醒汇报</button>
          </div>`,
      );
      el.swarmReqStrip.innerHTML = [...gateItems, ...reqItems, ...silentItems].join("");
    }
  }

  // 3. 左侧 Worker 状态树
  const diffByWorker = new Map((sw.worktreeDiffs || []).map((d) => [d.workerName, d]));
  const taskByOwner = new Map();
  for (const t of sw.tasks || []) {
    const prev = taskByOwner.get(t.owner);
    if (!prev || t.status !== "done") taskByOwner.set(t.owner, t);
  }
  const workersSig = JSON.stringify([
    (sw.workers || []).map((w) => {
      const d = diffByWorker.get(w.name);
      const t = taskByOwner.get(w.name);
      return [
        w.name,
        w.role,
        w.state,
        w.activeTurnId || "",
        w.sessionId || "",
        w.workspaceMode,
        w.accountId || "",
        w.parentWorker || "",
        w.worktree?.branch || "",
        w.worktree?.cleanedAt || 0,
        w.worktree?.setupResult?.ok ?? "",
        w.lastError || "",
        d?.changedFiles || 0,
        t?.status || "",
        t?.attempt || 0,
        Boolean(t?.stoppedWithoutReport),
      ];
    }),
    state.swarmBusy,
  ]);
  if (el.swarmWorkersCol && workersSig !== state.lastSwarmWorkersSig) {
    state.lastSwarmWorkersSig = workersSig;
    const cardsHtml = (sw.workers || [])
      .map((w) => {
        const stMeta = WORKER_STATE_LABELS[w.state] || { text: w.state, cls: "" };
        const diff = diffByWorker.get(w.name);
        const curTask = taskByOwner.get(w.name);
        const cardCls =
          w.state === "working"
            ? "running"
            : w.state === "waiting_permission"
              ? "perm"
              : "";
        const wsText =
          w.workspaceMode === "branch" && w.worktree?.branch
            ? `分支 ${w.worktree.branch}${w.worktree.cleanedAt ? "（已清理）" : diff ? ` · ${diff.changedFiles || 0} 文件改动` : ""}`
            : "只读共享 (inherit)";
        const isTerminal = w.state === "killed" || w.state === "stopped" || w.state === "released";
        const canCleanup = Boolean(isTerminal && w.worktree && !w.worktree.cleanedAt);
        const canRetry = Boolean(
          sw.status === "active" &&
            !w.activeTurnId &&
            curTask &&
            (curTask.status === "failed" ||
              curTask.status === "blocked" ||
              curTask.stoppedWithoutReport ||
              w.state === "error"),
        );
        const canRelease = Boolean(!isTerminal && !w.activeTurnId && w.sessionId);
        const acctTag = w.accountId ? ` · 账号 ${String(w.accountId).slice(-6)}` : "";
        const parentTag = w.parentWorker ? ` ↳@${w.parentWorker}` : "";
        const attemptTag = curTask?.attempt > 1 ? ` · #${curTask.attempt}` : "";
        const setupTag =
          w.worktree?.setupResult && w.worktree.setupResult.ok === false
            ? " · 初始化失败"
            : w.worktree?.setupResult?.ok
              ? " · 已初始化"
              : "";
        const diffTitle = diff?.statusShort ? `变更文件：\n${diff.statusShort}` : wsText;
        return `
          <div class="swarm-worker-card ${cardCls}">
            <div class="swarm-worker-head">
              <span class="swarm-worker-name">
                @${escapeHtml(w.name)}${parentTag ? `<small style="opacity:.7;font-weight:400">${escapeHtml(parentTag)}</small>` : ""}
                ${w.state === "working" ? `<span class="thread-spinner"></span>` : ""}
              </span>
              <span class="swarm-badge ${stMeta.cls}">${escapeHtml(stMeta.text)}</span>
            </div>
            <div class="swarm-worker-meta" title="${escapeHtml(diffTitle)}">
              <span>${escapeHtml(wsText + setupTag + acctTag + attemptTag)}</span>
              ${w.modelId ? `<span>${escapeHtml(w.modelId)}</span>` : ""}
            </div>
            ${
              w.lastError
                ? `<div class="swarm-worker-brief" style="color:var(--err)">${escapeHtml(w.lastError)}</div>`
                : w.brief
                  ? `<div class="swarm-worker-brief" title="${escapeHtml(w.brief)}">${escapeHtml(w.brief)}</div>`
                  : ""
            }
            <div class="swarm-worker-actions">
              ${
                w.sessionId
                  ? `<button type="button" class="btn" data-swarm-drill="${escapeHtml(w.sessionId)}" style="height:23px;font-size:11px;padding:0 8px">查看对话</button>`
                  : ""
              }
              ${
                canRetry
                  ? `<button type="button" class="btn primary" data-swarm-retry-worker="${escapeHtml(w.name)}" data-swarm-retry-task="${escapeHtml(curTask.taskId)}" ${state.swarmBusy ? "disabled" : ""} style="height:23px;font-size:11px;padding:0 8px">重试</button>`
                  : ""
              }
              ${
                canRelease
                  ? `<button type="button" class="btn" data-swarm-release-worker="${escapeHtml(w.name)}" ${state.swarmBusy ? "disabled" : ""} style="height:23px;font-size:11px;padding:0 8px" title="归档结果并释放会话资源">释放</button>`
                  : ""
              }
              ${
                !isTerminal
                  ? `<button type="button" class="btn danger" data-swarm-stop-worker="${escapeHtml(w.name)}" ${state.swarmBusy ? "disabled" : ""} style="height:23px;font-size:11px;padding:0 8px">停止</button>`
                  : ""
              }
              ${
                canCleanup
                  ? `<button type="button" class="btn" data-swarm-cleanup-worker="${escapeHtml(w.name)}" ${state.swarmBusy ? "disabled" : ""} style="height:23px;font-size:11px;padding:0 8px" title="清理临时 Worktree 目录">清理分支</button>`
                  : ""
              }
            </div>
          </div>
        `;
      })
      .join("");
    el.swarmWorkersCol.innerHTML = `
      <div class="swarm-sec-label">
        <span>协作组成员 (${(sw.workers || []).length})</span>
      </div>
      ${cardsHtml || `<div class="hint">暂无成员</div>`}
    `;
  }

  // 4. 任务条
  const tasksSig = JSON.stringify(
    (sw.tasks || []).map((t) => [
      t.taskId,
      t.owner,
      t.status,
      t.outcome || "",
      t.attempt || 0,
      Boolean(t.stoppedWithoutReport),
      t.summary || "",
    ]),
  );
  if (el.swarmTasksStrip && tasksSig !== state.lastSwarmTasksSig) {
    state.lastSwarmTasksSig = tasksSig;
    el.swarmTasksStrip.innerHTML = (sw.tasks || [])
      .map((t) => {
        const icon = t.stoppedWithoutReport
          ? "?"
          : t.status === "done"
            ? "✓"
            : t.status === "in_progress"
              ? "●"
              : t.status === "blocked" || t.status === "failed"
                ? "!"
                : "○";
        const suffix = [
          t.stoppedWithoutReport ? "未报告" : "",
          t.attempt > 1 ? `尝试#${t.attempt}` : "",
          t.outcome === "failed" ? "失败" : "",
        ]
          .filter(Boolean)
          .join("/");
        return `<span class="swarm-task-chip ${escapeHtml(t.status)}${t.stoppedWithoutReport ? " silent" : ""}" title="${escapeHtml(t.evidence ? t.summary + "\n验证: " + t.evidence : t.summary || t.title || "")}">${icon} @${escapeHtml(t.owner)}${suffix ? " (" + escapeHtml(suffix) + ")" : ""}: ${escapeHtml(t.summary || t.title || t.taskId)}</span>`;
      })
      .join("");
  }

  // 5. 实时 Message Board（仅用户贴近底部时自动滚底）
  const boardSig = JSON.stringify((sw.board || []).map((m) => [m.seq, m.delivery]));
  if (el.swarmBoardScroll && boardSig !== state.lastSwarmBoardSig) {
    const nearBottom =
      el.swarmBoardScroll.scrollHeight -
        el.swarmBoardScroll.scrollTop -
        el.swarmBoardScroll.clientHeight <
      70;
    state.lastSwarmBoardSig = boardSig;
    const msgs = sw.board || [];
    el.swarmBoardScroll.innerHTML =
      msgs.length === 0
        ? `<div class="hint">暂无消息板通信记录</div>`
        : msgs
            .map((m) => {
              const typeLabel = MSG_TYPE_LABELS[m.type] || m.type || "消息";
              const deliveryLabel = DELIVERY_LABELS[m.delivery] || m.delivery || "";
              const toText = Array.isArray(m.to)
                ? m.to.map((x) => (x === "all" || x === "coordinator" ? x : `@${x}`)).join(", ")
                : String(m.to || "");
              const fromText =
                m.from === "coordinator" || m.from === "user" ? m.from : `@${m.from}`;
              const timeStr = m.createdAt
                ? new Date(m.createdAt).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                    second: "2-digit",
                    hour12: false,
                  })
                : "";
              return `
                <div class="swarm-msg ${m.type === "system" ? "system" : ""}${m.priority === "actionable" ? " actionable" : ""}">
                  <div class="swarm-msg-head">
                    <span class="swarm-msg-route">#${m.seq} ${escapeHtml(fromText)} → ${escapeHtml(toText)}</span>
                    <span>${escapeHtml(typeLabel)}${deliveryLabel ? ` · ${escapeHtml(deliveryLabel)}` : ""}${timeStr ? ` · ${timeStr}` : ""}</span>
                  </div>
                  <div class="swarm-msg-body">${escapeHtml(m.body || "")}</div>
                </div>
              `;
            })
            .join("");
    if (nearBottom) {
      el.swarmBoardScroll.scrollTop = el.swarmBoardScroll.scrollHeight;
    }
  }

  // 6. 底部发消息目标选择器
  const activeWorkers = (sw.workers || []).filter((w) => !["killed", "stopped"].includes(w.state));
  const targetSig = JSON.stringify([
    activeWorkers.map((w) => [w.name, w.state, w.activeTurnId || ""]),
    sw.status,
    state.swarmPostTarget,
    state.swarmBusy,
  ]);
  if (el.swarmTargetSelect && targetSig !== state.lastSwarmTargetSig) {
    state.lastSwarmTargetSig = targetSig;
    const validTargets = new Set([...activeWorkers.map((w) => w.name), "all"]);
    if (!state.swarmPostTarget || !validTargets.has(state.swarmPostTarget)) {
      state.swarmPostTarget = activeWorkers[0]?.name || "all";
    }
    const opts = [
      ...activeWorkers.map((w) => {
        const st = w.activeTurnId ? "工作中·可插话" : WORKER_STATE_LABELS[w.state]?.text || w.state;
        return `<option value="${escapeHtml(w.name)}">@${escapeHtml(w.name)} (${escapeHtml(st)})</option>`;
      }),
      `<option value="all">all (全体成员·仅入队)</option>`,
    ];
    el.swarmTargetSelect.innerHTML = opts.join("");
    el.swarmTargetSelect.value = state.swarmPostTarget;
    const disabledComposer = sw.status !== "active" || activeWorkers.length === 0 || state.swarmBusy;
    el.swarmTargetSelect.disabled = disabledComposer;
    if (el.swarmPostInput) {
      const selectedWorker = activeWorkers.find((w) => w.name === state.swarmPostTarget);
      el.swarmPostInput.disabled = disabledComposer;
      el.swarmPostInput.placeholder =
        sw.status !== "active"
          ? "协作组未在运行，无法发送消息"
          : state.swarmReplyTo
            ? `回复 @${state.swarmPostTarget} 的待处理请求（发送后自动关闭提醒）…`
            : selectedWorker?.activeTurnId
              ? `@${selectedWorker.name} 工作中，发送内容将自动插话纠偏…`
              : state.swarmPostTarget === "all"
                ? "向全体未停止成员广播消息（不自动唤醒休眠成员）…"
                : `向 @${state.swarmPostTarget} 发送指示（休眠时将自动唤醒）…`;
      if (el.swarmPostBtn) {
        el.swarmPostBtn.disabled = disabledComposer;
        el.swarmPostBtn.textContent = selectedWorker?.activeTurnId ? "插话" : "发送";
      }
    }
  }
}

function render() {
  const boardMode = isSwarmBoardMode();
  const drillMode = Boolean(state.activeSwarmId && state.swarmDrillSessionId);

  if (el.swarmBackBar) {
    el.swarmBackBar.style.display = drillMode ? "flex" : "none";
    if (drillMode && el.swarmBackLabel) {
      const sw = state.activeSwarm;
      const worker = (sw?.workers || []).find((w) => w.sessionId === state.swarmDrillSessionId);
      el.swarmBackLabel.textContent = worker
        ? `正在查看成员 @${worker.name} 对话 · ${sw?.title || ""}`
        : `正在查看协作组成员对话`;
    }
  }
  if (el.swarmView) el.swarmView.style.display = boardMode ? "flex" : "none";
  if (el.timelineArea) el.timelineArea.style.display = boardMode ? "none" : "flex";
  if (el.composerWrap) el.composerWrap.style.display = boardMode ? "none" : "block";

  renderSidebar();
  renderQuotaDisplay();
  renderAccountFooter();
  renderHeaderAndControls();
  if (boardMode) {
    setConfigOpen(false);
    el.handoverBanner?.classList.remove("open");
    el.permBanner?.classList.remove("open");
    clearPermCountdownTimer();
    renderSwarmDashboard();
  } else {
    renderConfigDrawer();
    renderTimeline();
    renderHandoverBanner();
    renderPermissions();
  }
  if (el.settingsModal?.classList.contains("open")) {
    renderSettingsRuntimeAndProjects();
  }
}

function getAllModelOptionsForSettings() {
  const opts =
    (Array.isArray(state.defaultConfigOptions) && state.defaultConfigOptions.length > 0
      ? state.defaultConfigOptions
      : state.session?.configOptions) || [];
  const modelOpt = opts.find((o) => o.id === "model" || o.category === "model");
  const effortOpt = opts.find((o) => o.id === "reasoning_effort" || o.category === "thought_level");
  return {
    models: modelOpt ? flattenConfigOptions(modelOpt) : [],
    efforts: effortOpt ? flattenConfigOptions(effortOpt) : [],
  };
}

function renderSettingsRuntimeAndProjects() {
  if (el.settingsRuntimeMeta) {
    const binVer = state.codexBinaryVersion ? `v${state.codexBinaryVersion}` : "未识别";
    const binPath = state.codexBinaryPath || "（等待连接后自动探测）";
    const dataDir = state.dataDir || "（插件独立数据目录）";
    el.settingsRuntimeMeta.innerHTML = [
      `<div><strong>Codex 内核：</strong>${escapeHtml(binVer)} · ${escapeHtml(binPath)}</div>`,
      `<div><strong>插件配置目录：</strong>${escapeHtml(dataDir)}</div>`,
    ].join("");
  }

  if (el.settingsProjectList) {
    const defaultsMap = state.projectPrefs?.projectDefaults || {};
    const hidden = state.projectPrefs?.hiddenProjects || [];
    const rows = [];

    for (const [cwd, prefs] of Object.entries(defaultsMap)) {
      if (!prefs || typeof prefs !== "object") continue;
      const tags = [];
      if (prefs.modeId) tags.push(`模式: ${MODE_META[prefs.modeId]?.label || prefs.modeId}`);
      if (prefs.modelId) tags.push(`模型: ${prefs.modelId}`);
      if (prefs.effort) tags.push(`推理: ${prefs.effort}`);
      if (tags.length === 0) continue;
      rows.push(`
        <div class="settings-item-row">
          <div class="settings-item-info" title="${escapeHtml(cwd)}">
            <span class="settings-item-name">${escapeHtml(folderBaseName(cwd))}（项目偏好）</span>
            <span class="settings-item-sub">${escapeHtml(tags.join(" · "))} · ${escapeHtml(cwd)}</span>
          </div>
          <button type="button" class="btn" data-clear-proj-default="${escapeHtml(cwd)}">清除</button>
        </div>
      `);
    }

    for (const cwd of hidden) {
      rows.push(`
        <div class="settings-item-row">
          <div class="settings-item-info" title="${escapeHtml(cwd)}">
            <span class="settings-item-name">${escapeHtml(folderBaseName(cwd))}（已从项目栏隐藏）</span>
            <span class="settings-item-sub">${escapeHtml(cwd)}</span>
          </div>
          <button type="button" class="btn" data-unhide-proj="${escapeHtml(cwd)}">恢复显示</button>
        </div>
      `);
    }

    el.settingsProjectList.innerHTML =
      rows.join("") || `<div class="hint">暂无单独保存的项目偏好或隐藏项目</div>`;
  }
}

function populateSettingsForm() {
  const gs = state.pluginSettings || {};
  if (el.setDefaultMode) el.setDefaultMode.value = gs.defaultModeId || "agent";
  if (el.setDefaultFastMode) el.setDefaultFastMode.checked = Boolean(gs.defaultFastMode);
  if (el.setAutoHandoffDefault) el.setAutoHandoffDefault.checked = Boolean(gs.autoHandoffDefault);
  if (el.setShowQuota) el.setShowQuota.checked = gs.showQuota !== false;
  const delegateSec = Number(gs.permissionAutoDelegateSec ?? 10);
  const delegateOn = Number.isFinite(delegateSec) && delegateSec > 0;
  if (el.setPermAutoDelegate) el.setPermAutoDelegate.checked = delegateOn;
  if (el.setPermAutoDelegateSec) {
    el.setPermAutoDelegateSec.value = String(delegateOn ? delegateSec : 10);
    el.setPermAutoDelegateSec.disabled = !delegateOn;
  }
  if (el.setBinaryOverride) el.setBinaryOverride.value = gs.codexBinaryOverride || "";

  const { models, efforts } = getAllModelOptionsForSettings();
  if (el.setDefaultModel) {
    const opts = [{ value: "", name: "跟随 Codex 配置 (config.toml)" }, ...models];
    if (gs.defaultModelId && !opts.some((o) => o.value === gs.defaultModelId)) {
      opts.push({ value: gs.defaultModelId, name: gs.defaultModelId });
    }
    el.setDefaultModel.innerHTML = opts
      .map((o) => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.name || o.value)}</option>`)
      .join("");
    el.setDefaultModel.value = gs.defaultModelId || "";
  }
  if (el.setDefaultEffort) {
    const fallbackEfforts =
      efforts.length > 0
        ? efforts
        : [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra High" },
          ];
    const opts = [{ value: "", name: "跟随 Codex 配置" }, ...fallbackEfforts];
    if (gs.defaultEffort && !opts.some((o) => o.value === gs.defaultEffort)) {
      opts.push({ value: gs.defaultEffort, name: gs.defaultEffort });
    }
    el.setDefaultEffort.innerHTML = opts
      .map((o) => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.name || o.value)}</option>`)
      .join("");
    el.setDefaultEffort.value = gs.defaultEffort || "";
  }

  renderSettingsRuntimeAndProjects();
}

function closeSettingsModal() {
  el.settingsModal?.classList.remove("open");
}

function stopAccountLoginPolling() {
  if (state.acctLoginPollTimer) {
    clearInterval(state.acctLoginPollTimer);
    state.acctLoginPollTimer = null;
  }
}

function startAccountLoginPolling() {
  if (state.acctLoginPollTimer) return;
  state.acctLoginPollTimer = setInterval(async () => {
    if (!state.connected) {
      stopAccountLoginPolling();
      return;
    }
    try {
      const res = await app.callServerTool({
        name: "codex_app_accounts",
        arguments: { action: "list" },
      });
      const sc = res?.structuredContent;
      if (sc?.autoSwitchedFromLogin) {
        stopAccountLoginPolling();
        state.accountsBusy = false;
        state.accountsStatusMsg = "";
        state.accountsErrorMsg = "";
        applyServerSnapshot(sc);
        showToast(`已登录并切换账号${state.authStatus?.label ? `（${state.authStatus.label}）` : ""}`);
        closeAccountsModal();
        return;
      }
      if (sc?.accountsData) {
        state.accountsData = sc.accountsData;
        if (!sc.accountsData.loginInFlight) {
          stopAccountLoginPolling();
          if (state.accountsBusy === "login") state.accountsBusy = false;
          state.accountsStatusMsg = "";
          if (sc.accountsData.loginStatus === "failed" && sc.accountsData.loginError) {
            state.accountsErrorMsg = sc.accountsData.loginError;
          }
          renderAccountsModal();
        }
      }
    } catch {
      // 忽略单次轮询波动
    }
  }, 1500);
}

function closeAccountsModal() {
  stopAccountLoginPolling();
  state.accountsErrorMsg = "";
  el.accountsModal?.classList.remove("open");
}

function renderAccountsModal() {
  const data = state.accountsData || {};
  const list = Array.isArray(data.accounts) ? data.accounts : [];
  const loginInFlight = Boolean(data.loginInFlight || state.accountsBusy === "login");
  const busy = Boolean(state.accountsBusy);

  if (el.acctImportCcSwitchBtn) {
    el.acctImportCcSwitchBtn.style.display = data.hasCcSwitch ? "inline-flex" : "none";
    el.acctImportCcSwitchBtn.disabled = busy || loginInFlight;
  }
  if (el.acctLoginChatGptBtn) {
    el.acctLoginChatGptBtn.style.display = loginInFlight ? "none" : "inline-flex";
    el.acctLoginChatGptBtn.disabled = busy;
  }
  if (el.acctCancelLoginBtn) {
    el.acctCancelLoginBtn.style.display = loginInFlight ? "inline-flex" : "none";
  }
  if (el.acctLoginHint) {
    el.acctLoginHint.style.display = loginInFlight ? "block" : "none";
  }
  if (el.acctBusyBanner && el.acctBusyText) {
    if (state.accountsStatusMsg) {
      el.acctBusyBanner.className = "acct-status-banner show";
      el.acctBusyText.textContent = state.accountsStatusMsg;
    } else if (state.accountsErrorMsg) {
      el.acctBusyBanner.className = "acct-status-banner show err";
      el.acctBusyText.textContent = state.accountsErrorMsg;
    } else {
      el.acctBusyBanner.className = "acct-status-banner";
    }
  }
  if (el.acctToggleApiKeyBtn) {
    el.acctToggleApiKeyBtn.disabled = busy || loginInFlight;
  }
  if (el.acctRefreshAllQuotaBtn) {
    const anyRefreshing =
      state.acctQuotaRefreshingAll || state.acctQuotaRefreshingIds.size > 0;
    const hasProbeable = list.some((a) => a.authMode !== "api_key");
    el.acctRefreshAllQuotaBtn.disabled =
      !state.connected || busy || loginInFlight || anyRefreshing || !hasProbeable;
    el.acctRefreshAllQuotaBtn.classList.toggle("acct-spin", state.acctQuotaRefreshingAll);
    const labelSpan = el.acctRefreshAllQuotaBtn.querySelector("span");
    if (labelSpan) {
      labelSpan.textContent = state.acctQuotaRefreshingAll ? "刷新中…" : "刷新全部额度";
    }
  }

  if (!el.acctList) return;
  if (list.length === 0) {
    el.acctList.innerHTML = `<div class="hint">暂未保存任何 Codex 账号，点击上方「+ 登录 ChatGPT 账号」或「+ 添加 API Key」即可添加并切换。</div>`;
    return;
  }

  const sourceLabels = {
    codex: "本地同步",
    login: "浏览器登录",
    api_key: "API Key",
    "cc-switch": "CC Switch",
  };

  const nowMs = Date.now();
  el.acctList.innerHTML = list
    .map((acct) => {
      const planBadge = acct.planType
        ? `<span class="acct-tag">${escapeHtml(acct.planType)}</span>`
        : "";
      const activeBadge = acct.isActive
        ? `<span class="acct-tag active">当前使用</span>`
        : "";
      const srcTag = sourceLabels[acct.source]
        ? `<span>来源: ${escapeHtml(sourceLabels[acct.source])}</span>`
        : "";
      const rl = acct.lastRateLimits;
      const isRefreshingThis =
        state.acctQuotaRefreshingAll || state.acctQuotaRefreshingIds.has(acct.id);
      const windows = [rl?.primary, rl?.secondary].filter(Boolean);
      const quotaPills = windows.map((w) => {
        const cls = quotaLevelClass(w.leftPercent, rl?.ordinaryUsageAllowed === false);
        const resetInfo = formatAccountQuotaReset(w.resetsAtMs, nowMs);
        const resetHtml = resetInfo.text
          ? `<span class="acct-quota-reset">· ${escapeHtml(resetInfo.text)}</span>`
          : "";
        const tip = `${w.windowLabel} 窗口：剩余 ${w.leftPercent}%（已用 ${w.usedPercent ?? 100 - w.leftPercent}%）${resetInfo.title ? ` · ${resetInfo.title}` : ""}`;
        return `<span class="acct-quota-pill ${cls}" title="${escapeHtml(tip)}"><span>${escapeHtml(w.windowLabel)}</span><strong>${w.leftPercent}%</strong>${resetHtml}</span>`;
      });
      if (rl?.credits?.unlimited) {
        quotaPills.push(`<span class="acct-quota-pill"><strong>无限额度</strong></span>`);
      } else if (rl?.credits?.hasCredits && Number(rl.credits.balance) > 0) {
        quotaPills.push(`<span class="acct-quota-pill">余额 <strong>$${escapeHtml(rl.credits.balance)}</strong></span>`);
      }
      const updatedHint = rl?.updatedAt
        ? `<span class="acct-quota-updated">更新于 ${escapeHtml(
            new Date(rl.updatedAt).toLocaleTimeString([], {
              hour: "2-digit",
              minute: "2-digit",
              hour12: false,
            }),
          )}</span>`
        : "";
      const quotaBlock =
        quotaPills.length > 0
          ? `<div class="acct-quota-row">${quotaPills.join("")}${updatedHint}</div>`
          : acct.authMode === "api_key"
            ? `<div class="acct-quota-row"><span class="acct-quota-updated">API Key 账号（按量计费）</span></div>`
            : `<div class="acct-quota-row"><span class="acct-quota-updated">${
                isRefreshingThis ? "正在读取最新额度与刷新时间…" : "暂无额度记录，点击右侧「查额度」获取"
              }</span></div>`;

      if (state.editingAccountId === acct.id) {
        return `
          <div class="acct-card ${acct.isActive ? "active" : ""}">
            <div class="acct-info">
              <input type="text" class="field" data-acct-alias-input="${escapeHtml(acct.id)}" value="${escapeHtml(acct.alias || "")}" placeholder="输入备注名（如 主力 Plus / 备用号）" />
            </div>
            <div class="acct-actions">
              <button type="button" class="btn primary" data-acct-alias-save="${escapeHtml(acct.id)}" style="height:26px">保存</button>
              <button type="button" class="btn" data-acct-alias-cancel="1" style="height:26px">取消</button>
            </div>
          </div>
        `;
      }

      return `
        <div class="acct-card ${acct.isActive ? "active" : ""}">
          <div class="acct-info">
            <div class="acct-name-row">
              <span class="acct-name" title="${escapeHtml(acct.label)}">${escapeHtml(acct.label)}</span>
              ${activeBadge}
              ${planBadge}
            </div>
            <div class="acct-meta">
              ${acct.email ? `<span>${escapeHtml(acct.email)}</span>` : ""}
              ${srcTag}
            </div>
            ${quotaBlock}
          </div>
          <div class="acct-actions">
            ${
              acct.authMode === "api_key"
                ? ""
                : `<button type="button" class="btn" data-acct-refresh-quota="${escapeHtml(acct.id)}" ${busy || isRefreshingThis ? "disabled" : ""} style="height:26px" title="查询该账号最新剩余额度与刷新时间">${isRefreshingThis ? "查询中…" : "查额度"}</button>`
            }
            ${
              acct.isActive
                ? ""
                : `<button type="button" class="btn primary" data-acct-switch="${escapeHtml(acct.id)}" ${busy ? "disabled" : ""} style="height:26px">切换</button>`
            }
            <button type="button" class="btn" data-acct-rename="${escapeHtml(acct.id)}" ${busy ? "disabled" : ""} style="height:26px">备注</button>
            ${
              acct.isActive
                ? ""
                : `<button type="button" class="btn danger" data-acct-remove="${escapeHtml(acct.id)}" ${busy ? "disabled" : ""} style="height:26px">移除</button>`
            }
          </div>
        </div>
      `;
    })
    .join("");
}

async function refreshAccountsQuota(targetId = null, { silent = false } = {}) {
  if (!state.connected) return;
  if (targetId) {
    if (state.acctQuotaRefreshingAll || state.acctQuotaRefreshingIds.has(targetId)) return;
    state.acctQuotaRefreshingIds.add(targetId);
  } else {
    if (state.acctQuotaRefreshingAll) return;
    state.acctQuotaRefreshingAll = true;
  }
  if (!silent) {
    state.accountsErrorMsg = "";
    state.accountsStatusMsg = targetId
      ? "正在查询该账号最新额度与刷新时间…"
      : "正在刷新所有账号额度与刷新时间…";
  }
  renderAccountsModal();
  try {
    const res = await app.callServerTool({
      name: "codex_app_accounts",
      arguments: {
        action: "refresh_rate_limits",
        ...(targetId ? { id: targetId } : {}),
      },
    });
    const sc = res?.structuredContent;
    if (sc?.accountsData) {
      state.accountsData = sc.accountsData;
    }
    if (sc && sc.rateLimits !== undefined) {
      state.rateLimits = sc.rateLimits;
    }
    renderQuotaDisplay();
    renderAccountFooter();
    if (!silent) {
      const okN = sc?.refreshedCount ?? 0;
      const failN = sc?.failedCount ?? 0;
      if (okN > 0 && failN === 0) {
        showToast(targetId ? "已更新该账号额度信息" : `已刷新 ${okN} 个账号额度`);
      } else if (okN > 0 && failN > 0) {
        showToast(`已刷新 ${okN} 个账号额度（${failN} 个未能读取）`);
      } else if (failN > 0) {
        state.accountsErrorMsg = "未能获取到额度数据，请确认账号登录状态或稍后重试";
        showToast(state.accountsErrorMsg);
      } else {
        showToast("当前无可查询订阅额度的账号");
      }
    }
  } catch (err) {
    if (!silent) {
      state.accountsErrorMsg = err?.message || "刷新账号额度失败";
      showToast(state.accountsErrorMsg);
    }
  } finally {
    if (targetId) {
      state.acctQuotaRefreshingIds.delete(targetId);
    } else {
      state.acctQuotaRefreshingAll = false;
    }
    if (!silent) {
      state.accountsStatusMsg = "";
    }
    renderAccountsModal();
  }
}

async function openAccountsModal() {
  closePopover();
  state.editingAccountId = null;
  state.accountsErrorMsg = "";
  if (el.acctApiKeyForm) el.acctApiKeyForm.classList.remove("open");
  el.accountsModal?.classList.add("open");
  renderAccountsModal();
  if (!state.connected) return;
  try {
    const res = await app.callServerTool({
      name: "codex_app_accounts",
      arguments: { action: "list" },
    });
    if (res?.structuredContent?.autoSwitchedFromLogin) {
      applyServerSnapshot(res.structuredContent);
      showToast(`已登录并切换账号${state.authStatus?.label ? `（${state.authStatus.label}）` : ""}`);
      closeAccountsModal();
      return;
    }
    if (res?.structuredContent?.accountsData) {
      state.accountsData = res.structuredContent.accountsData;
      if (state.accountsData.loginInFlight) {
        startAccountLoginPolling();
      }
      renderAccountsModal();
      renderAccountFooter();
      // 打开弹窗时若当前活跃 ChatGPT 账号尚无额度缓存或已超过 45 秒，顺便静默更新当前账号
      const activeAcct = (state.accountsData.accounts || []).find((a) => a.isActive);
      const stale =
        activeAcct &&
        activeAcct.authMode !== "api_key" &&
        (!activeAcct.lastRateLimits?.updatedAt ||
          Date.now() - activeAcct.lastRateLimits.updatedAt > 45_000);
      if (stale) {
        void refreshAccountsQuota(activeAcct.id, { silent: true });
      }
    }
  } catch (err) {
    if (isToolNotFoundError(err)) {
      state.backendNeedsReload = true;
      state.accountsErrorMsg = "后台服务尚未更新，请在插件管理中重载 codex-bridge";
    } else {
      state.accountsErrorMsg = err?.message || "读取账号列表失败";
    }
    renderAccountsModal();
  }
}

async function openSettingsModal() {
  closePopover();
  populateSettingsForm();
  el.settingsModal?.classList.add("open");
  if (!state.connected) return;
  try {
    const res = await app.callServerTool({
      name: "codex_app_settings",
      arguments: { action: "get" },
    });
    if (res?.structuredContent) {
      applyServerSnapshot(res.structuredContent);
      populateSettingsForm();
    }
  } catch (err) {
    if (isToolNotFoundError(err)) {
      state.backendNeedsReload = true;
    }
  }
}

function setConfigOpen(open) {
  el.configDrawer.classList.toggle("open", open);
  el.configToggleBtn.classList.toggle("active", open);
  if (open && state.changesOpen) toggleChangesDrawer(false);
}

function closeMobileSidebar() {
  el.shell.classList.remove("sidebar-mobile-open");
}

function selectDraftProject(cwd, manual = true) {
  state.userPickedCwd = manual;
  state.selectedCwd = cwd;
  applyProjectDefaults(cwd);
  state.lastRenderedSignature = "";
  render();
}

function getCurrentDraftKey() {
  return state.draftingNew || !state.activeSessionId ? "__draft__" : state.activeSessionId;
}

function saveCurrentPromptDraft() {
  if (!el.promptInput) return;
  const key = getCurrentDraftKey();
  const val = el.promptInput.value;
  if (val) state.draftBySession.set(key, val);
  else state.draftBySession.delete(key);
}

function restorePromptDraft(key) {
  if (!el.promptInput) return;
  el.promptInput.value = state.draftBySession.get(key) || "";
  autoResizePrompt();
}

function startNewDraft(cwd = state.defaultCwd, manual = false) {
  saveCurrentPromptDraft();
  state.userPickedCwd = manual;
  state.draftingNew = true;
  state.activeSwarmId = null;
  state.swarmDrillSessionId = null;
  state.activeSessionId = null;
  state.session = null;
  state.optimisticUserText = null;
  state.pendingMentions = [];
  state.runStartedAt = null;
  state.lastPermSignature = "";
  state.respondingPermissionId = null;
  state.selectedCwd = cwd || state.defaultCwd;
  applyProjectDefaults(state.selectedCwd);
  state.lastRenderedSignature = "";
  setConfigOpen(false);
  closeMobileSidebar();
  renderComposerAttachments();
  render();
  restorePromptDraft("__draft__");
  el.promptInput.focus();
}

function openProjectPopover(anchorEl, preferUp) {
  const projects = collectKnownProjects();
  const currentCwd = state.selectedCwd || state.defaultCwd;
  const defKey = pathKey(state.defaultCwd);
  const items = projects.map((cwd) => ({
    value: cwd,
    matchKey: pathKey(cwd),
    label: folderBaseName(cwd) + (pathKey(cwd) === defKey ? " · 当前对话" : ""),
    sub: cwd,
    onSelect: () => selectDraftProject(cwd, true),
  }));
  items.push({ separator: true });
  items.push({
    value: "__add__",
    label: "添加新项目目录…",
    onSelect: () => {
      if (window.innerWidth < 680) el.shell.classList.add("sidebar-mobile-open");
      else el.shell.classList.remove("sidebar-collapsed");
      el.addProjectWrap.classList.add("open");
      el.addProjectInput.focus();
    },
  });

  openPopover({
    key: "project-picker",
    anchorEl,
    title: "选择工作项目",
    items,
    currentValue: currentCwd,
    preferUp,
  });
}

function openModePopover(anchorEl) {
  const { modeOpt, currentMode } = getActiveConfigValues();
  const s = state.session;
  const rawModes =
    !state.draftingNew && modeOpt?.options
      ? flattenConfigOptions(modeOpt).map((o) => ({ value: o.value, name: o.name }))
      : !state.draftingNew && s?.modes?.availableModes?.length
        ? s.modes.availableModes.map((m) => ({ value: m.id, name: m.name }))
        : Object.entries(MODE_META).map(([value, meta]) => ({ value, name: meta.label }));

  const items = rawModes.map((m) => ({
    value: m.value,
    label: MODE_META[m.value]?.label || m.name || m.value,
    sub: MODE_META[m.value]?.desc || "",
    onSelect: async () => {
      state.draftModeId = m.value;
      if (!state.draftingNew && state.activeSessionId) {
        await applyLiveConfig({ modeId: m.value });
      } else {
        renderHeaderAndControls();
        if (state.selectedCwd || state.defaultCwd) {
          try {
            await app.callServerTool({
              name: "codex_app_manage_project",
              arguments: {
                action: "set_defaults",
                cwd: state.selectedCwd || state.defaultCwd,
                defaults: { modeId: m.value },
              },
            });
          } catch {
            // 忽略默认值记录失败
          }
        }
      }
    },
  }));

  openPopover({
    key: "mode-picker",
    anchorEl,
    title: "权限与执行模式",
    items,
    currentValue: currentMode,
    preferUp: true,
  });
}

function openConfigOptionPopover(key, anchorEl, opt, title, currentOverride) {
  if (!opt) return;
  const activeVal = currentOverride !== undefined ? currentOverride : opt.currentValue;
  const items = flattenConfigOptions(opt).map((o) => ({
    value: o.value,
    label: o.name || o.value,
    sub: o.description || "",
    onSelect: async () => {
      if (state.draftingNew || !state.activeSessionId) {
        if (opt.id === "model" || opt.category === "model") state.draftModelId = o.value;
        if (opt.id === "reasoning_effort" || opt.category === "thought_level") {
          state.draftEffort = o.value;
        }
        renderHeaderAndControls();
        if (state.selectedCwd || state.defaultCwd) {
          const defaults = {};
          if (opt.id === "model" || opt.category === "model") defaults.modelId = o.value;
          if (opt.id === "reasoning_effort" || opt.category === "thought_level") {
            defaults.effort = o.value;
          }
          if (Object.keys(defaults).length > 0) {
            try {
              await app.callServerTool({
                name: "codex_app_manage_project",
                arguments: {
                  action: "set_defaults",
                  cwd: state.selectedCwd || state.defaultCwd,
                  defaults,
                },
              });
            } catch {
              // 忽略默认值记录失败
            }
          }
        }
      } else {
        await applyLiveConfig({ configId: opt.id, value: o.value });
      }
    },
  }));
  openPopover({
    key,
    anchorEl,
    title,
    items,
    currentValue: activeVal,
    preferUp: true,
  });
}

function getSlashCommands() {
  const dynamic = state.session?.availableCommands;
  if (Array.isArray(dynamic) && dynamic.length > 0) {
    return dynamic.map((c) => ({
      name: c.name,
      description: c.description || "",
      inputHint: c.input?.hint || c.inputHint || "",
    }));
  }
  return FALLBACK_SLASH_COMMANDS;
}

function getFilteredSlashCommands(queryText = "") {
  const q = queryText.replace(/^\//, "").trim().toLowerCase();
  return getSlashCommands().filter(
    (c) => !q || c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q),
  );
}

function openSlashPopover(anchorEl, filterQuery = "") {
  const list = getFilteredSlashCommands(filterQuery);
  if (list.length === 0) {
    closePopover();
    return;
  }
  if (state.slashHighlightIdx >= list.length) state.slashHighlightIdx = 0;

  const items = list.map((c) => ({
    value: `/${c.name}`,
    label: `/${c.name}${c.inputHint ? ` <${c.inputHint}>` : ""}`,
    sub: c.description,
    onSelect: () => {
      el.promptInput.value = `/${c.name} `;
      autoResizePrompt();
      saveCurrentPromptDraft();
      el.promptInput.focus();
    },
  }));

  openPopover({
    key: "slash-picker",
    anchorEl,
    title: "Codex 斜杠命令",
    items,
    preferUp: true,
    highlightIdx: state.slashHighlightIdx,
  });
}

function openThreadContextMenu(sessionId, anchorEl) {
  const targetSession = state.sessions.find((s) => s.sessionId === sessionId);
  const isOtherAccount = Boolean(targetSession?.isOtherAccount);
  state.menuSessionId = sessionId;
  renderSidebar();
  let confirmDelete = false;
  const items = [
    {
      label: state.canMessageHost ? "交给 Antigravity 接力" : "复制接力上下文",
      onSelect: () => triggerAntigravityHandover(sessionId, { copyOnly: !state.canMessageHost }),
    },
    {
      label: "重命名",
      onSelect: () => {
        state.editingSessionId = sessionId;
        renderSidebar();
      },
    },
  ];
  if (!isOtherAccount) {
    items.push({
      label: "分叉分支",
      onSelect: () => performFork(sessionId),
    });
  }
  const isArchived = (state.projectPrefs.archivedSessions || []).includes(sessionId);
  items.push({
    label: isArchived ? "取消归档" : "归档会话",
    onSelect: () => performToggleArchive(sessionId, !isArchived),
  });
  items.push({ separator: true });
  items.push({
    label: "彻底删除",
    danger: true,
    onSelect: async (btn) => {
      if (!confirmDelete) {
        confirmDelete = true;
        const lbl = btn.querySelector(".popover-item-label");
        if (lbl) lbl.textContent = "再次点击确认删除";
        return true;
      }
      await performDelete(sessionId);
      return false;
    },
  });
  openPopover({
    key: `thread:${sessionId}`,
    anchorEl,
    preferUp: false,
    items,
  });
}

async function commitInlineRename(sessionId, rawTitle) {
  if (state.editingSessionId !== sessionId) return;
  const s = state.sessions.find((x) => x.sessionId === sessionId);
  const nextTitle = String(rawTitle || "").trim();
  state.editingSessionId = null;
  if (!nextTitle || nextTitle === s?.title) {
    renderSidebar();
    return;
  }
  try {
    await app.callServerTool({
      name: "codex_rename_session",
      arguments: { sessionId, title: nextTitle },
    });
    showToast("已重命名");
    await fetchSnapshot(state.activeSessionId);
  } catch (err) {
    showToast(err?.message || "重命名失败");
    renderSidebar();
  }
}

async function performFork(sessionId) {
  try {
    const res = await app.callServerTool({
      name: "codex_fork_session",
      arguments: { sessionId },
    });
    state.draftingNew = false;
    if (res?.structuredContent?.session?.sessionId) {
      state.activeSessionId = res.structuredContent.session.sessionId;
    }
    showToast("已创建分支会话");
    await fetchSnapshot(state.activeSessionId);
  } catch (err) {
    showToast(err?.message || "分叉失败");
  }
}

async function performDelete(sessionId) {
  try {
    await app.callServerTool({
      name: "codex_app_delete_session",
      arguments: { sessionId },
    });
    if (state.activeSessionId === sessionId) {
      state.activeSessionId = null;
      state.session = null;
      state.lastRenderedSignature = "";
    }
    setConfigOpen(false);
    showToast("已彻底删除");
    await fetchSnapshot(state.activeSessionId);
  } catch (err) {
    showToast(err?.message || "删除失败");
  }
}

async function applyLiveConfig(params) {
  if (!state.activeSessionId) return;
  try {
    await app.callServerTool({
      name: "codex_set_config",
      arguments: { sessionId: state.activeSessionId, ...params },
    });
    showToast("已更新");
    await fetchSnapshot(state.activeSessionId);
  } catch (err) {
    showToast(err?.message || "更新失败");
  }
}

// 全局点击与 Esc
document.addEventListener("click", (e) => {
  if (
    !e.target.closest("#popoverMenu") &&
    !e.target.closest("#projectPickerBtn") &&
    !e.target.closest("#emptyProjectPickerBtn") &&
    !e.target.closest("#modePickerBtn") &&
    !e.target.closest("#modelPickerBtn") &&
    !e.target.closest("#effortPickerBtn") &&
    !e.target.closest("#slashBtn") &&
    !e.target.closest("[data-thread-menu]") &&
    !e.target.closest("[data-extra-picker]")
  ) {
    closePopover();
  }
});

function closeImageLightbox() {
  el.imageLightboxModal?.classList.remove("open");
  if (el.lightboxImg) el.lightboxImg.src = "";
}

if (el.imageLightboxModal) {
  el.imageLightboxModal.onclick = (e) => {
    if (e.target === el.imageLightboxModal || e.target === el.lightboxCloseBtn) {
      closeImageLightbox();
    }
  };
}
if (el.lightboxCloseBtn) {
  el.lightboxCloseBtn.onclick = closeImageLightbox;
}

async function performToggleArchive(sessionId, archive = true) {
  if (!sessionId || !state.connected) return;
  try {
    const res = await app.callServerTool({
      name: "codex_app_manage_project",
      arguments: {
        action: archive ? "archive_session" : "unarchive_session",
        sessionId,
      },
    });
    if (res?.structuredContent?.projectPrefs) {
      state.projectPrefs = res.structuredContent.projectPrefs;
    }
    if (archive && state.activeSessionId === sessionId && !state.showArchivedSessions) {
      const archivedSet = new Set(state.projectPrefs.archivedSessions || []);
      const next = state.sessions.find((s) => !s.isOtherAccount && !archivedSet.has(s.sessionId));
      state.activeSessionId = next?.sessionId || null;
      state.draftingNew = !state.activeSessionId;
      state.session = null;
      state.lastRenderedSignature = "";
    }
    showToast(archive ? "已归档会话（可在侧栏底部「显示已归档」找回）" : "已恢复归档会话");
    renderSidebar();
    render();
  } catch (err) {
    showToast(err?.message || "归档操作失败");
  }
}

document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && !state.activeSwarmId) {
    e.preventDefault();
    toggleTimelineSearch(true);
    return;
  }
  if (e.key === "Escape") {
    closePopover();
    if (state.searchOpen) toggleTimelineSearch(false);
    if (state.changesOpen) toggleChangesDrawer(false);
    if (el.imageLightboxModal?.classList.contains("open")) {
      closeImageLightbox();
    }
    if (el.settingsModal?.classList.contains("open")) {
      closeSettingsModal();
    }
    if (el.accountsModal?.classList.contains("open") && !state.accountsBusy) {
      closeAccountsModal();
    }
    if (state.editingSessionId) {
      state.editingSessionId = null;
      renderSidebar();
    }
  }
});

el.sidebarToggleBtn.onclick = () => {
  if (window.innerWidth < 680) {
    el.shell.classList.toggle("sidebar-mobile-open");
  } else {
    el.shell.classList.toggle("sidebar-collapsed");
  }
};
el.sideBackdrop.onclick = closeMobileSidebar;

el.searchToggleBtn.onclick = () => {
  el.addProjectWrap.classList.remove("open");
  const open = el.sideSearchWrap.classList.toggle("open");
  el.searchToggleBtn.classList.toggle("active", open);
  if (open) el.sideSearchInput.focus();
};

el.sideSearchInput.oninput = () => {
  state.filterText = el.sideSearchInput.value;
  if (el.sideSearchClearBtn) {
    el.sideSearchClearBtn.style.display = state.filterText ? "inline-flex" : "none";
  }
  renderSidebar();
};
el.sideSearchInput.onkeydown = (e) => {
  if (isImeComposing(e)) return;
  if (e.key === "Escape") {
    e.preventDefault();
    el.sideSearchInput.value = "";
    state.filterText = "";
    if (el.sideSearchClearBtn) el.sideSearchClearBtn.style.display = "none";
    el.sideSearchWrap.classList.remove("open");
    el.searchToggleBtn.classList.remove("active");
    renderSidebar();
  }
};
if (el.sideSearchClearBtn) {
  el.sideSearchClearBtn.onclick = () => {
    el.sideSearchInput.value = "";
    state.filterText = "";
    el.sideSearchClearBtn.style.display = "none";
    renderSidebar();
    el.sideSearchInput.focus();
  };
}

async function submitAddProject() {
  const cwd = el.addProjectInput.value.trim();
  if (!cwd) return;
  try {
    const res = await app.callServerTool({
      name: "codex_app_manage_project",
      arguments: { action: "add", cwd },
    });
    if (res?.structuredContent?.projectPrefs) {
      state.projectPrefs = res.structuredContent.projectPrefs;
    }
    el.addProjectInput.value = "";
    el.addProjectWrap.classList.remove("open");
    selectDraftProject(cwd, true);
    showToast("已添加项目");
  } catch (err) {
    showToast(err?.message || "添加项目失败");
  }
}

el.addProjectConfirmBtn.onclick = submitAddProject;
el.addProjectInput.onkeydown = (e) => {
  if (isImeComposing(e)) return;
  if (e.key === "Enter") {
    e.preventDefault();
    submitAddProject();
  } else if (e.key === "Escape") {
    el.addProjectWrap.classList.remove("open");
  }
};

function isToolNotFoundError(err) {
  const msg = String(err?.message || err || "");
  return /unknown tool|tool .* not found|method not found|permission_denied/i.test(msg);
}

async function refreshQuota({ forceRefresh = true, silent = false } = {}) {
  if (!state.connected || state.rateLimitsLoading) return;
  state.rateLimitsLoading = true;
  renderQuotaDisplay();
  try {
    let res;
    try {
      res = await app.callServerTool({
        name: "codex_app_rate_limits",
        arguments: { forceRefresh },
      });
      state.backendNeedsReload = false;
    } catch (err) {
      if (!isToolNotFoundError(err)) throw err;
      // 兼容尚未重启重载的旧 MCP Server 进程：回退尝试 codex_app_snapshot
      res = await app.callServerTool({
        name: "codex_app_snapshot",
        arguments: {
          ...(state.activeSessionId ? { sessionId: state.activeSessionId } : {}),
          includeRemote: true,
          refreshRateLimits: true,
        },
      });
      if (res?.structuredContent?.rateLimits === undefined) {
        state.backendNeedsReload = true;
      }
    }
    if (res?.structuredContent) {
      applyServerSnapshot(res.structuredContent);
    }
    if (!silent) {
      if (state.backendNeedsReload) {
        showToast("后台服务尚未更新，请在插件管理中重载 codex-bridge");
      } else {
        showToast(state.rateLimits ? "已刷新 Codex 额度" : "暂未获取到额度信息");
      }
    }
  } catch (err) {
    if (!silent) showToast(err?.message || "刷新额度失败");
  } finally {
    state.rateLimitsLoading = false;
    renderQuotaDisplay();
  }
}

if (el.quotaSwitchAcctBtn) {
  el.quotaSwitchAcctBtn.onclick = () => openAccountsModal();
}
if (el.quotaRefreshBtn) {
  el.quotaRefreshBtn.onclick = () => refreshQuota({ forceRefresh: true, silent: false });
}
if (el.headerQuotaPill) {
  el.headerQuotaPill.onclick = () => refreshQuota({ forceRefresh: true, silent: false });
}

el.sideRefreshBtn.onclick = async () => {
  if (!state.connected) {
    showToast("正在连接服务...");
    return;
  }
  await fetchSnapshot(isSwarmBoardMode() ? null : state.activeSessionId, { includeRemote: true });
  if (isSwarmBoardMode()) {
    await fetchSwarmDetail(state.activeSwarmId);
  }
  void refreshQuota({ forceRefresh: true, silent: true });
  showToast("已同步 Codex 会话与账号模型");
};

async function performReconnect() {
  if (!state.connected || state.reconnecting) return;
  state.reconnecting = true;
  renderAccountFooter();
  const keepSessionArg =
    state.activeSessionId && (state.showOtherAccountSessions || !state.session?.isOtherAccount)
      ? { sessionId: state.activeSessionId }
      : {};
  try {
    let res;
    try {
      res = await app.callServerTool({
        name: "codex_app_reconnect",
        arguments: keepSessionArg,
      });
      state.backendNeedsReload = false;
    } catch (err) {
      if (!isToolNotFoundError(err)) throw err;
      res = await app.callServerTool({
        name: "codex_app_snapshot",
        arguments: {
          ...keepSessionArg,
          includeRemote: true,
          reconnect: true,
        },
      });
      if (res?.structuredContent?.authStatus === undefined) {
        state.backendNeedsReload = true;
      }
    }
    if (res?.structuredContent) {
      applyServerSnapshot(res.structuredContent);
    }
    if (state.backendNeedsReload) {
      showToast("请在插件管理中重载 codex-bridge 以启用重连");
    } else {
      const label = state.authStatus?.label ? `（${state.authStatus.label}）` : "";
      showToast(`已重连 Codex${label}`);
    }
  } catch (err) {
    showToast(err?.message || "重连失败");
  } finally {
    state.reconnecting = false;
    renderAccountFooter();
  }
}

el.reconnectBtn.onclick = performReconnect;

el.newThreadBtn.onclick = () => startNewDraft(state.defaultCwd, false);

el.sidebarList.onkeydown = async (e) => {
  if (isImeComposing(e)) return;
  const input = e.target.closest("[data-inline-rename]");
  if (!input) return;
  if (e.key === "Enter") {
    e.preventDefault();
    await commitInlineRename(input.getAttribute("data-inline-rename"), input.value);
  } else if (e.key === "Escape") {
    state.editingSessionId = null;
    renderSidebar();
  }
};

el.sidebarList.addEventListener("focusout", async (e) => {
  const input = e.target.closest("[data-inline-rename]");
  if (!input) return;
  await commitInlineRename(input.getAttribute("data-inline-rename"), input.value);
});

el.sidebarList.onclick = async (e) => {
  if (e.target.closest("[data-inline-rename]")) return;

  if (e.target.closest("#toggleArchivedBtn")) {
    state.showArchivedSessions = !state.showArchivedSessions;
    renderSidebar();
    return;
  }

  if (e.target.closest("#toggleOtherAccountsBtn")) {
    state.showOtherAccountSessions = !state.showOtherAccountSessions;
    if (!state.showOtherAccountSessions && state.session?.isOtherAccount) {
      const nextOwn = state.sessions.find((s) => !s.isOtherAccount);
      if (nextOwn) {
        state.draftingNew = false;
        state.activeSessionId = nextOwn.sessionId;
        state.lastRenderedSignature = "";
        renderSidebar();
        await fetchSnapshot(nextOwn.sessionId, { hydrate: true });
      } else {
        startNewDraft(state.defaultCwd, false);
      }
    } else {
      renderSidebar();
    }
    return;
  }

  if (e.target.closest("#addProjectToggleBtn")) {
    el.sideSearchWrap.classList.remove("open");
    el.searchToggleBtn.classList.remove("active");
    const open = el.addProjectWrap.classList.toggle("open");
    if (open) el.addProjectInput.focus();
    return;
  }

  const moreProjBtn = e.target.closest("[data-toggle-more-proj]");
  if (moreProjBtn) {
    const key = moreProjBtn.getAttribute("data-toggle-more-proj");
    if (key) {
      if (state.expandedProjectGroups.has(key)) state.expandedProjectGroups.delete(key);
      else state.expandedProjectGroups.add(key);
      renderSidebar();
    }
    return;
  }

  const newInProj = e.target.closest("[data-new-in-project]");
  if (newInProj) {
    e.stopPropagation();
    startNewDraft(newInProj.getAttribute("data-new-in-project"), true);
    return;
  }

  const removeProj = e.target.closest("[data-remove-project]");
  if (removeProj) {
    e.stopPropagation();
    const cwd = removeProj.getAttribute("data-remove-project");
    try {
      const res = await app.callServerTool({
        name: "codex_app_manage_project",
        arguments: { action: "remove", cwd },
      });
      if (res?.structuredContent?.projectPrefs) {
        state.projectPrefs = res.structuredContent.projectPrefs;
      }
      render();
      showToast("已从项目栏隐藏");
    } catch (err) {
      showToast(err?.message || "操作失败");
    }
    return;
  }

  const toggleProj = e.target.closest("[data-toggle-project]");
  if (toggleProj) {
    const cwd = toggleProj.getAttribute("data-toggle-project");
    try {
      const res = await app.callServerTool({
        name: "codex_app_manage_project",
        arguments: { action: "toggle_collapse", cwd },
      });
      if (res?.structuredContent?.projectPrefs) {
        state.projectPrefs = res.structuredContent.projectPrefs;
      }
      renderSidebar();
    } catch {
      // 忽略折叠失败
    }
    return;
  }

  const menuBtn = e.target.closest("[data-thread-menu]");
  if (menuBtn) {
    e.stopPropagation();
    const sid = menuBtn.getAttribute("data-thread-menu");
    openThreadContextMenu(sid, menuBtn);
    return;
  }

  const selectSwarmBtn = e.target.closest("[data-select-swarm]");
  if (selectSwarmBtn) {
    const swarmId = selectSwarmBtn.getAttribute("data-select-swarm");
    if (!swarmId) return;
    state.activeSwarmId = swarmId;
    state.swarmDrillSessionId = null;
    resetSwarmRenderSignatures();
    closeMobileSidebar();
    render();
    await fetchSwarmDetail(swarmId);
    return;
  }

  const selectBtn = e.target.closest("[data-select-session]");
  if (selectBtn) {
    const sessionId = selectBtn.getAttribute("data-select-session");
    if (!sessionId) return;
    saveCurrentPromptDraft();
    state.activeSwarmId = null;
    state.swarmDrillSessionId = null;
    state.draftingNew = false;
    state.optimisticUserText = null;
    state.pendingMentions = [];
    state.activeSessionId = sessionId;
    state.loadingSessionId = state.session?.sessionId === sessionId ? null : sessionId;
    state.runStartedAt = null;
    state.lastPermSignature = "";
    state.respondingPermissionId = null;
    state.lastRenderedSignature = "";
    closeMobileSidebar();
    renderComposerAttachments();
    renderSidebar();
    renderTimeline();
    restorePromptDraft(sessionId);
    if (state.changesOpen) void refreshWorkspaceChanges();
    try {
      await fetchSnapshot(sessionId, { hydrate: true });
    } finally {
      if (state.loadingSessionId === sessionId) {
        state.loadingSessionId = null;
        renderTimeline();
      }
    }
  }
};

el.configToggleBtn.onclick = () => setConfigOpen(!el.configDrawer.classList.contains("open"));
el.closeConfigBtn.onclick = () => setConfigOpen(false);
if (el.settingsBtn) {
  el.settingsBtn.onclick = () => openSettingsModal();
}
if (el.drawerSettingsBtn) {
  el.drawerSettingsBtn.onclick = () => {
    setConfigOpen(false);
    void openSettingsModal();
  };
}
if (el.settingsCloseBtn) el.settingsCloseBtn.onclick = closeSettingsModal;
if (el.settingsCancelBtn) el.settingsCancelBtn.onclick = closeSettingsModal;
if (el.settingsModal) {
  el.settingsModal.onclick = (e) => {
    if (e.target === el.settingsModal) closeSettingsModal();
  };
}
if (el.settingsProjectList) {
  el.settingsProjectList.onclick = async (e) => {
    const clearBtn = e.target.closest("[data-clear-proj-default]");
    if (clearBtn) {
      const cwd = clearBtn.getAttribute("data-clear-proj-default");
      try {
        const res = await app.callServerTool({
          name: "codex_app_manage_project",
          arguments: { action: "clear_defaults", cwd },
        });
        if (res?.structuredContent?.projectPrefs) {
          state.projectPrefs = res.structuredContent.projectPrefs;
        }
        applyProjectDefaults(state.selectedCwd || state.defaultCwd);
        render();
        showToast("已清除该项目独立偏好");
      } catch (err) {
        showToast(err?.message || "清除失败（若刚更新插件请先重载）");
      }
      return;
    }

    const unhideBtn = e.target.closest("[data-unhide-proj]");
    if (unhideBtn) {
      const cwd = unhideBtn.getAttribute("data-unhide-proj");
      try {
        const res = await app.callServerTool({
          name: "codex_app_manage_project",
          arguments: { action: "unhide", cwd },
        });
        if (res?.structuredContent?.projectPrefs) {
          state.projectPrefs = res.structuredContent.projectPrefs;
        }
        render();
        showToast("已恢复显示项目");
      } catch (err) {
        showToast(err?.message || "恢复失败（若刚更新插件请先重载）");
      }
    }
  };
}
if (el.settingsSaveBtn) {
  el.settingsSaveBtn.onclick = async () => {
    if (!state.connected || state.savingSettings) return;
    state.savingSettings = true;
    el.settingsSaveBtn.disabled = true;
    const payload = {
      defaultModeId: el.setDefaultMode?.value || "agent",
      defaultModelId: el.setDefaultModel?.value || "",
      defaultEffort: el.setDefaultEffort?.value || "",
      defaultFastMode: Boolean(el.setDefaultFastMode?.checked),
      autoHandoffDefault: Boolean(el.setAutoHandoffDefault?.checked),
      showQuota: el.setShowQuota ? Boolean(el.setShowQuota.checked) : true,
      permissionAutoDelegateSec:
        el.setPermAutoDelegate && !el.setPermAutoDelegate.checked
          ? 0
          : Math.max(3, Math.min(300, Math.round(Number(el.setPermAutoDelegateSec?.value || 10)))),
      codexBinaryOverride: el.setBinaryOverride?.value.trim() || "",
    };
    try {
      const res = await app.callServerTool({
        name: "codex_app_settings",
        arguments: { action: "update", settings: payload, reconnectIfNeeded: true },
      });
      if (res?.structuredContent) {
        applyServerSnapshot(res.structuredContent);
      }
      state.autoHandoff = Boolean(state.pluginSettings.autoHandoffDefault);
      applyProjectDefaults(state.selectedCwd || state.defaultCwd);
      render();
      closeSettingsModal();
      showToast(
        res?.structuredContent?.reconnected
          ? "已保存设置并重连 Codex 内核"
          : "已保存插件独立设置",
      );
    } catch (err) {
      if (isToolNotFoundError(err)) {
        state.backendNeedsReload = true;
        showToast("后台服务尚未更新，请在插件管理中重载 codex-bridge");
      } else {
        showToast(err?.message || "保存设置失败");
      }
    } finally {
      state.savingSettings = false;
      el.settingsSaveBtn.disabled = false;
    }
  };
}
if (el.setPermAutoDelegate && el.setPermAutoDelegateSec) {
  el.setPermAutoDelegate.onchange = () => {
    el.setPermAutoDelegateSec.disabled = !el.setPermAutoDelegate.checked;
  };
}
if (el.permHoldBtn) {
  el.permHoldBtn.onclick = async () => {
    const current = state.session?.pendingPermissions?.[0];
    if (!current?.permissionId) return;
    state.heldPermissionIds.add(current.permissionId);
    el.permHoldBtn.disabled = true;
    try {
      await app.callServerTool({
        name: "codex_app_hold_permission",
        arguments: { permissionId: current.permissionId },
      });
    } catch {
      // 忽略旧版服务端不支持 hold 工具
    }
    updatePermCountdownBanner();
    showToast("已暂停自动代审，请手动确认");
  };
}

if (el.accountStatusPill) {
  el.accountStatusPill.onclick = () => openAccountsModal();
}
if (el.accountsCloseBtn) el.accountsCloseBtn.onclick = closeAccountsModal;
if (el.accountsDoneBtn) el.accountsDoneBtn.onclick = closeAccountsModal;
if (el.accountsModal) {
  el.accountsModal.onclick = (e) => {
    if (e.target === el.accountsModal && !state.accountsBusy) closeAccountsModal();
  };
}
if (el.acctToggleApiKeyBtn && el.acctApiKeyForm) {
  el.acctToggleApiKeyBtn.onclick = () => {
    const open = el.acctApiKeyForm.classList.toggle("open");
    if (open) el.acctApiKeyInput?.focus();
  };
}
if (el.acctApiKeyCancelBtn && el.acctApiKeyForm) {
  el.acctApiKeyCancelBtn.onclick = () => {
    el.acctApiKeyForm.classList.remove("open");
  };
}
if (el.acctApiKeySaveBtn) {
  el.acctApiKeySaveBtn.onclick = async () => {
    const apiKey = el.acctApiKeyInput?.value.trim() || "";
    const alias = el.acctApiKeyAliasInput?.value.trim() || "";
    if (!apiKey) {
      showToast("请输入 OpenAI API Key");
      return;
    }
    state.accountsBusy = "apikey";
    state.accountsStatusMsg = "正在验证 API Key 并重连 Codex…";
    state.accountsErrorMsg = "";
    renderAccountsModal();
    try {
      const res = await app.callServerTool({
        name: "codex_app_accounts",
        arguments: { action: "add_api_key", apiKey, alias, autoSwitch: true },
      });
      if (el.acctApiKeyInput) el.acctApiKeyInput.value = "";
      if (el.acctApiKeyAliasInput) el.acctApiKeyAliasInput.value = "";
      el.acctApiKeyForm?.classList.remove("open");
      if (res?.structuredContent) {
        applyServerSnapshot(res.structuredContent);
      }
      showToast("已添加并切换到新 API Key 账号");
    } catch (err) {
      state.accountsErrorMsg = err?.message || "添加 API Key 失败";
      showToast(state.accountsErrorMsg);
    } finally {
      state.accountsBusy = false;
      state.accountsStatusMsg = "";
      renderAccountsModal();
    }
  };
}
if (el.acctApiKeyInput && el.acctApiKeySaveBtn) {
  el.acctApiKeyInput.onkeydown = (e) => {
    if (isImeComposing(e)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      el.acctApiKeySaveBtn.click();
    }
  };
}
if (el.acctApiKeyAliasInput && el.acctApiKeySaveBtn) {
  el.acctApiKeyAliasInput.onkeydown = (e) => {
    if (isImeComposing(e)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      el.acctApiKeySaveBtn.click();
    }
  };
}
if (el.acctLoginChatGptBtn) {
  el.acctLoginChatGptBtn.onclick = async () => {
    if (state.accountsBusy) return;
    state.accountsErrorMsg = "";
    state.accountsStatusMsg = "正在启动浏览器登录…";
    renderAccountsModal();
    try {
      const res = await app.callServerTool({
        name: "codex_app_accounts",
        arguments: { action: "login_chatgpt", autoSwitch: true },
      });
      if (res?.structuredContent?.accountsData) {
        state.accountsData = res.structuredContent.accountsData;
      }
      state.accountsStatusMsg = "";
      startAccountLoginPolling();
      renderAccountsModal();
    } catch (err) {
      state.accountsStatusMsg = "";
      state.accountsErrorMsg = err?.message || "启动浏览器登录失败";
      showToast(state.accountsErrorMsg);
      renderAccountsModal();
    }
  };
}
if (el.acctCancelLoginBtn) {
  el.acctCancelLoginBtn.onclick = async () => {
    stopAccountLoginPolling();
    try {
      const res = await app.callServerTool({
        name: "codex_app_accounts",
        arguments: { action: "cancel_login" },
      });
      if (res?.structuredContent?.accountsData) {
        state.accountsData = res.structuredContent.accountsData;
      }
    } catch {
      // 忽略取消失败
    } finally {
      state.accountsBusy = false;
      state.accountsStatusMsg = "";
      renderAccountsModal();
    }
  };
}
if (el.acctImportCcSwitchBtn) {
  el.acctImportCcSwitchBtn.onclick = async () => {
    if (state.accountsBusy) return;
    state.accountsBusy = "import";
    state.accountsStatusMsg = "正在从 CC Switch 同步账号…";
    state.accountsErrorMsg = "";
    renderAccountsModal();
    try {
      const res = await app.callServerTool({
        name: "codex_app_accounts",
        arguments: { action: "import_cc_switch" },
      });
      if (res?.structuredContent?.accountsData) {
        state.accountsData = res.structuredContent.accountsData;
      }
      const n = res?.structuredContent?.importedCount ?? 0;
      showToast(n > 0 ? `已从 CC Switch 同步 ${n} 个账号` : "CC Switch 中暂无需要新增的账号");
    } catch (err) {
      state.accountsErrorMsg = err?.message || "同步 CC Switch 失败";
      showToast(state.accountsErrorMsg);
    } finally {
      state.accountsBusy = false;
      state.accountsStatusMsg = "";
      renderAccountsModal();
    }
  };
}
if (el.acctRefreshAllQuotaBtn) {
  el.acctRefreshAllQuotaBtn.onclick = () => {
    if (state.accountsBusy) return;
    void refreshAccountsQuota(null, { silent: false });
  };
}
if (el.acctList) {
  el.acctList.onkeydown = (e) => {
    if (isImeComposing(e)) return;
    const input = e.target.closest("[data-acct-alias-input]");
    if (!input) return;
    if (e.key === "Enter") {
      e.preventDefault();
      el.acctList.querySelector("[data-acct-alias-save]")?.click();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      state.editingAccountId = null;
      renderAccountsModal();
    }
  };
  el.acctList.onclick = async (e) => {
    const quotaBtn = e.target.closest("[data-acct-refresh-quota]");
    if (quotaBtn && !state.accountsBusy) {
      const id = quotaBtn.getAttribute("data-acct-refresh-quota");
      if (id) void refreshAccountsQuota(id, { silent: false });
      return;
    }

    const switchBtn = e.target.closest("[data-acct-switch]");
    if (switchBtn && !state.accountsBusy) {
      const id = switchBtn.getAttribute("data-acct-switch");
      if (!id) return;
      state.accountsBusy = "switch";
      state.accountsStatusMsg = "正在切换账号并重连 Codex、刷新模型与额度…";
      state.accountsErrorMsg = "";
      renderAccountsModal();
      try {
        const res = await app.callServerTool({
          name: "codex_app_accounts",
          arguments: { action: "switch", id },
        });
        if (res?.structuredContent) {
          applyServerSnapshot(res.structuredContent);
        }
        showToast(`已切换至 ${state.authStatus?.label || "新账号"}`);
        closeAccountsModal();
      } catch (err) {
        state.accountsErrorMsg = err?.message || "切换账号失败";
        showToast(state.accountsErrorMsg);
      } finally {
        state.accountsBusy = false;
        state.accountsStatusMsg = "";
        renderAccountsModal();
      }
      return;
    }

    const renameBtn = e.target.closest("[data-acct-rename]");
    if (renameBtn && !state.accountsBusy) {
      state.editingAccountId = renameBtn.getAttribute("data-acct-rename");
      renderAccountsModal();
      const input = el.acctList.querySelector("[data-acct-alias-input]");
      if (input instanceof HTMLInputElement) {
        input.focus();
        input.select();
      }
      return;
    }

    const cancelAliasBtn = e.target.closest("[data-acct-alias-cancel]");
    if (cancelAliasBtn) {
      state.editingAccountId = null;
      renderAccountsModal();
      return;
    }

    const saveAliasBtn = e.target.closest("[data-acct-alias-save]");
    if (saveAliasBtn) {
      const id = saveAliasBtn.getAttribute("data-acct-alias-save");
      const input = el.acctList.querySelector("[data-acct-alias-input]");
      const alias = input instanceof HTMLInputElement ? input.value.trim() : "";
      state.accountsBusy = "rename";
      try {
        const res = await app.callServerTool({
          name: "codex_app_accounts",
          arguments: { action: "rename", id, alias },
        });
        if (res?.structuredContent?.accountsData) {
          state.accountsData = res.structuredContent.accountsData;
        }
        state.editingAccountId = null;
        showToast("已更新账号备注");
      } catch (err) {
        showToast(err?.message || "更新备注失败");
      } finally {
        state.accountsBusy = false;
        renderAccountsModal();
      }
      return;
    }

    const removeBtn = e.target.closest("[data-acct-remove]");
    if (removeBtn && !state.accountsBusy) {
      const id = removeBtn.getAttribute("data-acct-remove");
      if (!removeBtn.dataset.armed) {
        removeBtn.dataset.armed = "1";
        removeBtn.textContent = "确认移除";
        setTimeout(() => {
          if (removeBtn.isConnected) {
            delete removeBtn.dataset.armed;
            removeBtn.textContent = "移除";
          }
        }, 3000);
        return;
      }
      state.accountsBusy = "remove";
      try {
        const res = await app.callServerTool({
          name: "codex_app_accounts",
          arguments: { action: "remove", id },
        });
        if (res?.structuredContent?.accountsData) {
          state.accountsData = res.structuredContent.accountsData;
        }
        showToast("已从本地账号库移除");
      } catch (err) {
        showToast(err?.message || "移除失败");
      } finally {
        state.accountsBusy = false;
        renderAccountsModal();
      }
    }
  };
}

if (el.settingsResetBtn) {
  el.settingsResetBtn.onclick = async () => {
    if (!state.connected || state.savingSettings) return;
    state.savingSettings = true;
    el.settingsResetBtn.disabled = true;
    try {
      const res = await app.callServerTool({
        name: "codex_app_settings",
        arguments: { action: "reset", reconnectIfNeeded: true },
      });
      if (res?.structuredContent) {
        applyServerSnapshot(res.structuredContent);
      }
      state.autoHandoff = Boolean(state.pluginSettings.autoHandoffDefault);
      applyProjectDefaults(state.selectedCwd || state.defaultCwd);
      populateSettingsForm();
      render();
      showToast("已恢复插件默认设置");
    } catch (err) {
      if (isToolNotFoundError(err)) {
        showToast("后台服务尚未更新，请在插件管理中重载 codex-bridge");
      } else {
        showToast(err?.message || "恢复默认失败");
      }
    } finally {
      state.savingSettings = false;
      el.settingsResetBtn.disabled = false;
    }
  };
}

el.titleInput.onkeydown = (e) => {
  if (isImeComposing(e)) return;
  if (e.key === "Enter") {
    e.preventDefault();
    el.renameApplyBtn.click();
  }
};

el.renameApplyBtn.onclick = async () => {
  if (!state.activeSessionId) return;
  const title = el.titleInput.value.trim();
  if (!title) return;
  try {
    await app.callServerTool({
      name: "codex_rename_session",
      arguments: { sessionId: state.activeSessionId, title },
    });
    showToast("已重命名");
    await fetchSnapshot(state.activeSessionId);
  } catch (err) {
    showToast(err?.message || "重命名失败");
  }
};

el.forkSessionBtn.onclick = () => state.activeSessionId && performFork(state.activeSessionId);
if (el.archiveSessionBtn) {
  el.archiveSessionBtn.onclick = () => {
    if (!state.activeSessionId) return;
    const isArchived = (state.projectPrefs.archivedSessions || []).includes(state.activeSessionId);
    void performToggleArchive(state.activeSessionId, !isArchived);
  };
}

let drawerDeleteArmed = false;
el.deleteSessionBtn.onclick = async () => {
  if (!state.activeSessionId) return;
  if (!drawerDeleteArmed) {
    drawerDeleteArmed = true;
    el.deleteSessionBtn.textContent = "确认彻底删除？";
    setTimeout(() => {
      drawerDeleteArmed = false;
      el.deleteSessionBtn.textContent = "彻底删除";
    }, 3000);
    return;
  }
  drawerDeleteArmed = false;
  el.deleteSessionBtn.textContent = "彻底删除";
  await performDelete(state.activeSessionId);
};

el.extraConfigControls.onclick = (e) => {
  const btn = e.target.closest("[data-extra-picker]");
  if (!btn || !state.session) return;
  const id = btn.getAttribute("data-extra-picker");
  const opt = (state.session.configOptions || []).find((o) => o.id === id);
  openConfigOptionPopover(`extra:${id}`, btn, opt, opt?.name || id);
};

el.projectPickerBtn.onclick = (e) => {
  e.stopPropagation();
  openProjectPopover(el.projectPickerBtn, true);
};

el.modePickerBtn.onclick = (e) => {
  e.stopPropagation();
  openModePopover(el.modePickerBtn);
};

el.modelPickerBtn.onclick = (e) => {
  e.stopPropagation();
  const { modelOpt, currentModel } = getActiveConfigValues();
  openConfigOptionPopover("model-picker", el.modelPickerBtn, modelOpt, "选择模型", currentModel);
};

el.effortPickerBtn.onclick = (e) => {
  e.stopPropagation();
  const { effortOpt, currentEffort } = getActiveConfigValues();
  openConfigOptionPopover("effort-picker", el.effortPickerBtn, effortOpt, "推理强度", currentEffort);
};

el.slashBtn.onclick = (e) => {
  e.stopPropagation();
  state.slashHighlightIdx = 0;
  openSlashPopover(el.slashBtn, "");
};

el.timeline.onclick = async (e) => {
  const emptyProj = e.target.closest("#emptyProjectPickerBtn");
  if (emptyProj) {
    e.stopPropagation();
    openProjectPopover(emptyProj, false);
    return;
  }

  const openAccountsBtn = e.target.closest("[data-open-accounts]");
  if (openAccountsBtn) {
    await openAccountsModal();
    return;
  }

  const reconnectNowBtn = e.target.closest("[data-reconnect-now]");
  if (reconnectNowBtn) {
    await performReconnect();
    return;
  }

  const handoverBtn = e.target.closest("[data-handover-session]");
  if (handoverBtn) {
    const sid = handoverBtn.getAttribute("data-handover-session");
    if (sid) {
      await triggerAntigravityHandover(sid, { copyOnly: !state.canMessageHost });
    }
    return;
  }

  const imgThumb = e.target.closest(".user-img-thumb, .gen-img-thumb, .md-inline-img");
  if (imgThumb && el.imageLightboxModal && el.lightboxImg) {
    const src = imgThumb.getAttribute("src");
    if (src) {
      el.lightboxImg.src = src;
      el.imageLightboxModal.classList.add("open");
    }
    return;
  }

  const retryImgBtn = e.target.closest("[data-retry-image-key]");
  if (retryImgBtn) {
    const key = retryImgBtn.getAttribute("data-retry-image-key") || "";
    if (key) {
      state.imageDataCache.delete(key);
      void requestImagePreview({
        key,
        imageId: retryImgBtn.getAttribute("data-image-id") || "",
        path: retryImgBtn.getAttribute("data-image-path") || "",
      });
    }
    return;
  }

  const retryBtn = e.target.closest("[data-retry-last]");
  if (retryBtn && state.session) {
    const lastUser = [...(state.session.timeline || [])].reverse().find((i) => i.kind === "user");
    if (lastUser?.text || (Array.isArray(lastUser?.images) && lastUser.images.length > 0)) {
      const retryImgs = (lastUser.images || []).map((img) => {
        const m = String(img?.dataUrl || "").match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/);
        return m ? { name: img.name || "retry.png", mimeType: m[1], data: m[2], dataUrl: img.dataUrl } : null;
      }).filter(Boolean);
      await submitPrompt(lastUser.text || "", retryImgs);
    }
    return;
  }

  const extLink = e.target.closest("[data-ext-link]");
  if (extLink) {
    const url = extLink.getAttribute("data-ext-link");
    if (!url) return;
    if (state.canOpenLinks) {
      try {
        await app.openLink({ url });
        return;
      } catch {
        // 降级为复制链接
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      showToast("已复制链接");
    } catch {
      showToast(url);
    }
    return;
  }

  const openFileBtn = e.target.closest("[data-open-file]");
  if (openFileBtn) {
    const filePath = openFileBtn.getAttribute("data-open-file");
    if (!filePath) return;
    const resolvedPath = resolveSessionFilePath(filePath);
    if (state.canMessageHost) {
      try {
        const res = await app.request(
          {
            method: "com.google.antigravity/toggle-aux-pane",
            params: { tabType: "fileView", uri: toFileUri(resolvedPath) },
          },
          z.object({ isError: z.boolean().optional() }).passthrough(),
        );
        if (!res?.isError) return;
      } catch {
        // 降级为复制路径
      }
    }
    try {
      await navigator.clipboard.writeText(resolvedPath);
      showToast("已复制文件路径");
    } catch {
      showToast(resolvedPath);
    }
    return;
  }

  const sendReplyBtn = e.target.closest("[data-send-reply]");
  if (sendReplyBtn) {
    const text = copyStore.get(sendReplyBtn.getAttribute("data-send-reply")) ?? "";
    if (!text || !state.canMessageHost) return;
    try {
      await app.sendMessage({
        role: "user",
        content: [{ type: "text", text: `[Codex 输出]\n\n${text}` }],
      });
      showToast("已发送到 Antigravity");
    } catch (err) {
      showToast(err?.message || "发送失败");
    }
    return;
  }

  const copyBtn = e.target.closest("[data-copy-id]");
  if (copyBtn) {
    const raw = copyStore.get(copyBtn.getAttribute("data-copy-id")) ?? "";
    try {
      await navigator.clipboard.writeText(raw);
      if (copyBtn.classList.contains("mini-btn")) {
        copyBtn.textContent = "已复制 ✓";
        setTimeout(() => {
          copyBtn.textContent = "复制";
        }, 1200);
      }
      showToast("已复制");
    } catch {
      showToast("当前环境不支持复制");
    }
    return;
  }

  const editPromptBtn = e.target.closest("[data-edit-prompt]");
  if (editPromptBtn) {
    const raw = copyStore.get(editPromptBtn.getAttribute("data-edit-prompt")) ?? "";
    if (raw) {
      el.promptInput.value = raw;
      autoResizePrompt();
      saveCurrentPromptDraft();
      el.promptInput.focus();
      showToast("已回填到输入框，修改后可直接重发");
    }
    return;
  }

  const starter = e.target.closest("[data-starter]");
  if (starter) {
    el.promptInput.value = starter.getAttribute("data-starter") || "";
    autoResizePrompt();
    el.promptInput.focus();
  }
};

function autoResizePrompt() {
  if (!el.promptInput) return;
  el.promptInput.style.height = "auto";
  const nextH = Math.min(160, Math.max(36, el.promptInput.scrollHeight));
  el.promptInput.style.height = `${nextH}px`;
}

function renderComposerAttachments() {
  if (!el.composerAttachments) return;
  const hasItems = state.pendingImages.length > 0 || state.pendingMentions.length > 0;
  if (!hasItems) {
    el.composerAttachments.classList.remove("has-items");
    el.composerAttachments.innerHTML = "";
    return;
  }
  el.composerAttachments.classList.add("has-items");
  const mentionChips = state.pendingMentions
    .map(
      (m, idx) => `
      <span class="mention-chip" title="${escapeHtml(m.path || m.relPath || m.name)}">
        @${escapeHtml(m.name || m.relPath)}
        <button type="button" data-remove-mention="${idx}" title="移除引用">×</button>
      </span>
    `,
    )
    .join("");
  const imgChips = state.pendingImages
    .map(
      (img, idx) => `
      <div class="attach-chip" title="${escapeHtml(img.name || "图片")}">
        <img src="${escapeHtml(img.dataUrl)}" alt="${escapeHtml(img.name || "image")}" />
        <button type="button" class="attach-remove" data-remove-img="${idx}" title="移除图片">×</button>
      </div>
    `,
    )
    .join("");
  el.composerAttachments.innerHTML = mentionChips + imgChips;
}

function readImageFileAsAttachment(file) {
  return new Promise((resolve, reject) => {
    if (!file || !String(file.type || "").startsWith("image/")) {
      reject(new Error("仅支持图片文件"));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.onload = () => {
      const rawDataUrl = String(reader.result || "");
      const img = new Image();
      img.onerror = () => reject(new Error("图片解码失败"));
      img.onload = () => {
        const maxSide = 1600;
        let w = img.naturalWidth || img.width;
        let h = img.naturalHeight || img.height;
        if (w > maxSide || h > maxSide) {
          const ratio = Math.min(maxSide / w, maxSide / h);
          w = Math.max(1, Math.round(w * ratio));
          h = Math.max(1, Math.round(h * ratio));
        }
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          const m = rawDataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/);
          if (!m) return reject(new Error("图片格式不支持"));
          return resolve({ name: file.name || "image.png", mimeType: m[1], data: m[2], dataUrl: rawDataUrl });
        }
        ctx.drawImage(img, 0, 0, w, h);
        const outMime = file.type === "image/jpeg" ? "image/jpeg" : "image/png";
        const outUrl = canvas.toDataURL(outMime, 0.9);
        const m = outUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/);
        if (!m) return reject(new Error("图片编码失败"));
        resolve({
          name: file.name || `pasted.${outMime === "image/jpeg" ? "jpg" : "png"}`,
          mimeType: m[1],
          data: m[2],
          dataUrl: outUrl,
        });
      };
      img.src = rawDataUrl;
    };
    reader.readAsDataURL(file);
  });
}

async function appendImageFiles(fileList) {
  const files = Array.from(fileList || []).filter((f) => String(f.type || "").startsWith("image/"));
  if (files.length === 0) return;
  for (const f of files) {
    if (state.pendingImages.length >= 4) {
      showToast("最多支持同时附带 4 张图片");
      break;
    }
    try {
      const att = await readImageFileAsAttachment(f);
      state.pendingImages.push(att);
    } catch (err) {
      showToast(err?.message || "添加图片失败");
    }
  }
  renderComposerAttachments();
}

if (el.timelineScroll) {
  el.timelineScroll.addEventListener("scroll", updateScrollBottomBtn);
}
if (el.scrollBottomBtn) {
  el.scrollBottomBtn.onclick = () => {
    state.hasUnreadBelow = false;
    el.timelineScroll.scrollTo({ top: el.timelineScroll.scrollHeight, behavior: "smooth" });
    updateScrollBottomBtn();
  };
}
if (el.composerAttachments) {
  el.composerAttachments.onclick = (e) => {
    const rmMention = e.target.closest("[data-remove-mention]");
    if (rmMention) {
      const mIdx = Number(rmMention.getAttribute("data-remove-mention"));
      if (Number.isInteger(mIdx) && mIdx >= 0 && mIdx < state.pendingMentions.length) {
        state.pendingMentions.splice(mIdx, 1);
        renderComposerAttachments();
      }
      return;
    }
    const rm = e.target.closest("[data-remove-img]");
    if (!rm) return;
    const idx = Number(rm.getAttribute("data-remove-img"));
    if (Number.isInteger(idx) && idx >= 0 && idx < state.pendingImages.length) {
      state.pendingImages.splice(idx, 1);
      renderComposerAttachments();
    }
  };
}
if (el.imageAttachBtn && el.imageFileInput) {
  el.imageAttachBtn.onclick = () => el.imageFileInput.click();
  el.imageFileInput.onchange = async () => {
    await appendImageFiles(el.imageFileInput.files);
    el.imageFileInput.value = "";
  };
}

el.promptInput.addEventListener("paste", async (e) => {
  if (el.promptInput.disabled) return;
  const items = Array.from(e.clipboardData?.items || []);
  const imageFiles = items
    .filter((it) => it.kind === "file" && String(it.type || "").startsWith("image/"))
    .map((it) => it.getAsFile())
    .filter(Boolean);
  if (imageFiles.length > 0) {
    e.preventDefault();
    await appendImageFiles(imageFiles);
  }
});

if (el.composerBox) {
  let dragDepth = 0;
  el.composerBox.addEventListener("dragenter", (e) => {
    if (el.promptInput.disabled) return;
    if (Array.from(e.dataTransfer?.types || []).includes("Files")) {
      dragDepth += 1;
      el.composerBox.classList.add("drag-over");
    }
  });
  el.composerBox.addEventListener("dragover", (e) => {
    if (el.promptInput.disabled) return;
    if (Array.from(e.dataTransfer?.types || []).includes("Files")) {
      e.preventDefault();
      el.composerBox.classList.add("drag-over");
    }
  });
  el.composerBox.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) el.composerBox.classList.remove("drag-over");
  });
  el.composerBox.addEventListener("drop", async (e) => {
    dragDepth = 0;
    el.composerBox.classList.remove("drag-over");
    if (el.promptInput.disabled) return;
    const files = Array.from(e.dataTransfer?.files || []).filter((f) =>
      String(f.type || "").startsWith("image/"),
    );
    if (files.length > 0) {
      e.preventDefault();
      await appendImageFiles(files);
    }
  });
}

el.promptInput.oninput = () => {
  autoResizePrompt();
  saveCurrentPromptDraft();
  const val = el.promptInput.value;
  if (val.startsWith("/") && !val.includes(" ") && !val.includes("\n")) {
    state.slashHighlightIdx = 0;
    openSlashPopover(el.promptInput, val);
  } else {
    const mentionMatch = val.match(/(?:^|\s)@([^\s@]*)$/);
    if (mentionMatch) {
      scheduleMentionSearch(mentionMatch[1] || "");
    } else if (state.activePopoverKey === "slash-picker" || state.activePopoverKey === "mention-picker") {
      closePopover();
    }
  }
};

function insertSelectedMention(file) {
  if (!file) return;
  const val = el.promptInput?.value || "";
  el.promptInput.value = val.replace(/(^|\s)@([^\s@]*)$/, "$1");
  autoResizePrompt();
  saveCurrentPromptDraft();
  if (!state.pendingMentions.some((m) => m.path === file.path)) {
    state.pendingMentions.push({ name: file.name, relPath: file.relPath, path: file.path });
    renderComposerAttachments();
  }
  closePopover();
  el.promptInput?.focus();
}

function renderMentionPopover() {
  const list = state.mentionResults || [];
  if (list.length === 0) {
    closePopover();
    return;
  }
  if (state.mentionHighlightIdx >= list.length) state.mentionHighlightIdx = 0;
  openPopover({
    key: "mention-picker",
    anchorEl: el.promptInput,
    title: "引用工作区文件 (@)",
    items: list.map((f) => ({
      value: f.path,
      label: `@${f.name}`,
      sub: f.relPath,
      onSelect: () => insertSelectedMention(f),
    })),
    preferUp: true,
    highlightIdx: state.mentionHighlightIdx,
  });
}

function scheduleMentionSearch(query) {
  state.mentionQuery = query;
  if (state.mentionTimer) clearTimeout(state.mentionTimer);
  state.mentionTimer = setTimeout(async () => {
    if (!state.connected) return;
    try {
      const res = await app.callServerTool({
        name: "codex_app_list_files",
        arguments: {
          sessionId: state.activeSessionId || undefined,
          cwd: state.draftingNew ? state.selectedCwd || state.defaultCwd || undefined : undefined,
          query,
          limit: 30,
        },
      });
      if (state.mentionQuery !== query) return;
      state.mentionResults = res?.structuredContent?.files || [];
      state.mentionHighlightIdx = 0;
      renderMentionPopover();
    } catch {
      // 忽略瞬时搜索失败
    }
  }, 120);
}

function toggleTimelineSearch(open) {
  state.searchOpen = Boolean(open);
  el.timelineSearchBar?.classList.toggle("open", state.searchOpen);
  if (state.searchOpen) {
    el.timelineSearchInput?.focus();
    el.timelineSearchInput?.select();
    applyTimelineSearch();
  } else {
    state.searchQuery = "";
    if (el.timelineSearchInput) el.timelineSearchInput.value = "";
    applyTimelineSearch();
  }
}

function applyTimelineSearch(delta = 0) {
  const q = String(el.timelineSearchInput?.value || "").trim().toLowerCase();
  state.searchQuery = q;
  const nodes = Array.from(el.timeline?.querySelectorAll(".user-turn, .assistant-turn, .activity-row, .activity-group") || []);
  for (const n of nodes) n.classList.remove("search-hit", "search-hit-active");
  if (!q) {
    if (el.timelineSearchCount) el.timelineSearchCount.textContent = "";
    return;
  }
  const hits = nodes.filter((n) => String(n.textContent || "").toLowerCase().includes(q));
  for (const h of hits) h.classList.add("search-hit");
  if (hits.length === 0) {
    if (el.timelineSearchCount) el.timelineSearchCount.textContent = "0/0";
    return;
  }
  state.searchHitIdx = ((state.searchHitIdx + delta) % hits.length + hits.length) % hits.length;
  const active = hits[state.searchHitIdx];
  active.classList.add("search-hit-active");
  active.scrollIntoView({ block: "center", behavior: "smooth" });
  if (el.timelineSearchCount) el.timelineSearchCount.textContent = `${state.searchHitIdx + 1}/${hits.length}`;
}

async function refreshWorkspaceChanges(selectedFile = "") {
  if (!state.connected) return;
  try {
    const res = await app.callServerTool({
      name: "codex_app_workspace_changes",
      arguments: {
        sessionId: state.activeSessionId || undefined,
        cwd: state.draftingNew ? state.selectedCwd || state.defaultCwd || undefined : undefined,
        ...(selectedFile ? { file: selectedFile } : {}),
      },
    });
    const data = res?.structuredContent;
    if (!data) return;
    if (selectedFile) {
      if (el.changesDiffPreview) {
        el.changesDiffPreview.style.display = "block";
        const diffLines = String(data.diff || "").split(/\r?\n/).map((line) => {
          if (line.startsWith("+") && !line.startsWith("+++")) return `<span class="diff-line-add">${escapeHtml(line)}</span>`;
          if (line.startsWith("-") && !line.startsWith("---")) return `<span class="diff-line-del">${escapeHtml(line)}</span>`;
          if (line.startsWith("@@") || line.startsWith("diff ") || line.startsWith("---") || line.startsWith("+++")) {
            return `<span class="diff-line-hdr">${escapeHtml(line)}</span>`;
          }
          return `<span style="display:block;padding:0 4px;color:var(--fg-2)">${escapeHtml(line)}</span>`;
        });
        el.changesDiffPreview.innerHTML = diffLines.join("") || `<div class="hint" style="padding:8px">无差异内容</div>`;
      }
      return;
    }
    state.changesData = data;
    const files = data.files || [];
    if (el.changesCountBadge) {
      el.changesCountBadge.style.display = files.length > 0 ? "inline-flex" : "none";
      el.changesCountBadge.textContent = String(files.length);
    }
    if (el.changesDrawerTitle) {
      el.changesDrawerTitle.textContent = data.isGitRepo
        ? `工作区改动${data.branch ? ` · ${data.branch}` : ""} (${files.length})`
        : "工作区改动（非 Git 仓库）";
    }
    if (el.changesList) {
      el.changesList.innerHTML = !data.isGitRepo
        ? `<div class="hint">当前目录不是 Git 仓库。</div>`
        : files.length === 0
          ? `<div class="hint">工作区干净，暂无未提交改动。</div>`
          : files
              .map((f) => {
                const codeCls = f.status.includes("?") || f.status.includes("A") ? "add" : f.status.includes("D") ? "del" : "";
                const activeCls = state.changesSelectedFile === f.path ? "active" : "";
                return `
                  <button type="button" class="changes-row ${activeCls}" data-change-file="${escapeHtml(f.path)}">
                    <span style="display:inline-flex;align-items:center;gap:6px;min-width:0;overflow:hidden">
                      <span class="changes-code ${codeCls}">${escapeHtml(f.status)}</span>
                      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(f.path)}</span>
                    </span>
                    <span class="diff-card-stats">
                      ${f.added ? `<span class="file-stat-add">+${f.added}</span>` : ""}
                      ${f.removed ? `<span class="file-stat-del">-${f.removed}</span>` : ""}
                    </span>
                  </button>
                `;
              })
              .join("");
    }
  } catch {
    if (el.changesList) el.changesList.innerHTML = `<div class="hint">读取工作区改动失败</div>`;
  }
}

function toggleChangesDrawer(open) {
  state.changesOpen = Boolean(open);
  el.changesDrawer?.classList.toggle("open", state.changesOpen);
  el.changesToggleBtn?.classList.toggle("active", state.changesOpen);
  if (state.changesOpen) {
    setConfigOpen(false);
    void refreshWorkspaceChanges();
  } else if (el.changesDiffPreview) {
    el.changesDiffPreview.style.display = "none";
    state.changesSelectedFile = "";
  }
}

if (el.mentionBtn) {
  el.mentionBtn.onclick = () => {
    const cur = el.promptInput.value || "";
    if (!/(?:^|\s)@$/.test(cur)) {
      el.promptInput.value = cur + (cur && !/\s$/.test(cur) ? " @" : "@");
    }
    el.promptInput.focus();
    scheduleMentionSearch("");
  };
}
if (el.fastModePill) {
  el.fastModePill.onclick = async () => {
    const fastOpt = (!state.draftingNew && Array.isArray(state.session?.configOptions) ? state.session.configOptions : state.defaultConfigOptions || []).find(
      (o) => o.id === "fast-mode" || o.category === "speed",
    );
    if (!fastOpt) return;
    const isOn = fastOpt.type === "boolean" ? fastOpt.currentValue === true : fastOpt.currentValue === "on" || fastOpt.currentValue === "fast";
    const nextVal = fastOpt.type === "boolean" ? !isOn : isOn ? "off" : "on";
    if (!state.draftingNew && state.activeSessionId) {
      await applyLiveConfig({ configId: fastOpt.id, value: nextVal });
      showToast(isOn ? "已关闭 Fast mode" : "已开启 Fast mode");
    } else {
      showToast("发送首条消息创建会话后即可切换 Fast mode");
    }
  };
}
if (el.timelineSearchToggleBtn) el.timelineSearchToggleBtn.onclick = () => toggleTimelineSearch(!state.searchOpen);
if (el.timelineSearchCloseBtn) el.timelineSearchCloseBtn.onclick = () => toggleTimelineSearch(false);
if (el.timelineSearchPrevBtn) el.timelineSearchPrevBtn.onclick = () => applyTimelineSearch(-1);
if (el.timelineSearchNextBtn) el.timelineSearchNextBtn.onclick = () => applyTimelineSearch(1);
if (el.timelineSearchInput) {
  el.timelineSearchInput.oninput = () => {
    state.searchHitIdx = 0;
    applyTimelineSearch(0);
  };
  el.timelineSearchInput.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      applyTimelineSearch(e.shiftKey ? -1 : 1);
    } else if (e.key === "Escape") {
      toggleTimelineSearch(false);
    }
  };
}
if (el.changesToggleBtn) el.changesToggleBtn.onclick = () => toggleChangesDrawer(!state.changesOpen);
if (el.changesCloseBtn) el.changesCloseBtn.onclick = () => toggleChangesDrawer(false);
if (el.changesRefreshBtn) el.changesRefreshBtn.onclick = () => void refreshWorkspaceChanges();
if (el.changesCompactBtn) {
  el.changesCompactBtn.onclick = () => {
    toggleChangesDrawer(false);
    void submitPrompt("/compact");
  };
}
if (el.changesReviewBtn) {
  el.changesReviewBtn.onclick = () => {
    toggleChangesDrawer(false);
    void submitPrompt("/review");
  };
}
if (el.changesList) {
  el.changesList.onclick = (e) => {
    const row = e.target.closest("[data-change-file]");
    if (!row) return;
    const rel = row.getAttribute("data-change-file") || "";
    if (!rel) return;
    state.changesSelectedFile = rel;
    for (const btn of el.changesList.querySelectorAll(".changes-row")) {
      btn.classList.toggle("active", btn === row);
    }
    void refreshWorkspaceChanges(rel);
  };
}

async function submitPrompt(overrideText, overrideImages = null) {
  if (state.submittingPrompt) return;
  const rawInputVal = typeof overrideText === "string" ? "" : el.promptInput.value;
  const text = (typeof overrideText === "string" ? overrideText : rawInputVal).trim();
  const imgs = Array.isArray(overrideImages)
    ? [...overrideImages]
    : typeof overrideText === "string"
      ? []
      : [...state.pendingImages];
  const mentions = typeof overrideText === "string" ? [] : [...state.pendingMentions];
  if (!text && imgs.length === 0 && mentions.length === 0) return;
  if (!state.connected) {
    showToast("尚未连接到 MCP 宿主");
    return;
  }
  state.submittingPrompt = true;
  closePopover();
  if (typeof overrideText !== "string") {
    state.draftBySession.delete(getCurrentDraftKey());
    el.promptInput.value = "";
    autoResizePrompt();
  }

  const isRunning =
    !state.draftingNew &&
    (state.session?.status === "running" || state.session?.status === "waiting_permission");

  state.optimisticUserText = text || `（附带 ${imgs.length} 张图片）`;
  state.optimisticImages = imgs;
  if (!state.runStartedAt) state.runStartedAt = Date.now();
  renderTimeline();
  updateRunTimer();

  const imgPayload = imgs.map((img) => ({
    name: img.name,
    mimeType: img.mimeType,
    data: img.data,
  }));

  try {
    if (isRunning && state.activeSessionId) {
      const delivery = await app.callServerTool({
        name: "codex_app_steer",
        arguments: {
          sessionId: state.activeSessionId,
          expectedTurnId: state.session.lastTurnId || undefined,
          prompt: text,
          ...(imgPayload.length > 0 ? { images: imgPayload } : {}),
          ...(mentions.length > 0 ? { mentions } : {}),
        },
      });
      if (delivery?.isError || delivery?.structuredContent?.status === "turn_already_finished") {
        throw new Error(delivery?.isError ? "插话投递失败" : "原回合已结束，未发送插话");
      }
      showToast("已发送插话");
    } else {
      let targetId = state.draftingNew ? null : state.activeSessionId;
      if (!targetId) {
        const targetCwd = state.selectedCwd || state.defaultCwd || undefined;
        const created = await app.callServerTool({
          name: "codex_start_session",
          arguments: {
            cwd: targetCwd,
            title: (text || "图片对话").slice(0, 28),
            modeId: state.draftModeId || undefined,
            modelId: state.draftModelId || undefined,
            effort: state.draftEffort || undefined,
            createdBy: "user",
          },
        });
        targetId = created?.structuredContent?.session?.sessionId || null;
        if (targetId) {
          state.activeSessionId = targetId;
          state.draftingNew = false;
        }
      }
      const res = await app.callServerTool({
        name: "codex_send_prompt",
        arguments: {
          sessionId: targetId || undefined,
          prompt: text,
          ...(imgPayload.length > 0 ? { images: imgPayload } : {}),
          ...(mentions.length > 0 ? { mentions } : {}),
          author: "user",
          wait: false,
        },
      });
      if (res?.structuredContent?.sessionId) {
        state.activeSessionId = res.structuredContent.sessionId;
      }
    }
    if (typeof overrideText !== "string") {
      state.pendingImages = [];
      state.pendingMentions = [];
      renderComposerAttachments();
    }
    state.optimisticUserText = null;
    state.optimisticImages = [];
    await fetchSnapshot(state.activeSessionId);
  } catch (err) {
    state.optimisticUserText = null;
    state.optimisticImages = [];
    state.runStartedAt = null;
    if (typeof overrideText !== "string" && rawInputVal && !el.promptInput.value) {
      el.promptInput.value = rawInputVal;
      autoResizePrompt();
    }
    updateRunTimer();
    renderTimeline();
    showToast(err?.message || "发送失败");
  } finally {
    state.submittingPrompt = false;
  }
}

el.sendBtn.onclick = () => submitPrompt();
el.promptInput.onkeydown = (e) => {
  if (isImeComposing(e)) return;
  if (state.activePopoverKey === "mention-picker" && el.popoverMenu.classList.contains("open")) {
    const list = state.mentionResults || [];
    if (e.key === "ArrowDown" && list.length > 0) {
      e.preventDefault();
      state.mentionHighlightIdx = (state.mentionHighlightIdx + 1) % list.length;
      renderMentionPopover();
      return;
    }
    if (e.key === "ArrowUp" && list.length > 0) {
      e.preventDefault();
      state.mentionHighlightIdx = (state.mentionHighlightIdx - 1 + list.length) % list.length;
      renderMentionPopover();
      return;
    }
    if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && list.length > 0) {
      e.preventDefault();
      insertSelectedMention(list[state.mentionHighlightIdx] || list[0]);
      return;
    }
  }
  if (state.activePopoverKey === "slash-picker" && el.popoverMenu.classList.contains("open")) {
    const list = getFilteredSlashCommands(el.promptInput.value);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      state.slashHighlightIdx = (state.slashHighlightIdx + 1) % list.length;
      openSlashPopover(el.promptInput, el.promptInput.value);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      state.slashHighlightIdx = (state.slashHighlightIdx - 1 + list.length) % list.length;
      openSlashPopover(el.promptInput, el.promptInput.value);
      return;
    }
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
      e.preventDefault();
      const chosen = list[state.slashHighlightIdx] || list[0];
      if (chosen) {
        el.promptInput.value = `/${chosen.name} `;
        closePopover();
      }
      return;
    }
  }

  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    submitPrompt();
  }
};

el.stopBtn.onclick = async () => {
  if (!state.activeSessionId) return;
  try {
    await app.callServerTool({
      name: "codex_cancel",
      arguments: { sessionId: state.activeSessionId },
    });
    showToast("已停止");
    await fetchSnapshot(state.activeSessionId);
  } catch (err) {
    showToast(err?.message || "停止失败");
  }
};

/**
 * 组装结构化交接文本（包含会话标识、隔离分支、改动文件列表与最新输出），便于 Antigravity 精准接棒。
 */
function buildCompactAutoHandoffText(session) {
  if (!session) return "";
  const latest = [...(session.timeline || [])]
    .reverse()
    .find((i) => i.kind === "assistant")?.text || "";
  const shortLatest = latest.replace(/\s+/g, " ").trim().slice(0, 320);
  const files = Array.from(new Set(session.lastTurnSummary?.modifiedFiles || []));
  const images = Array.isArray(session.lastTurnSummary?.generatedImages)
    ? session.lastTurnSummary.generatedImages
    : [];
  const lines = [
    `[Codex ${session.status === "error" ? "异常通知" : "完成通知"}] 「${session.title}」(${session.sessionId})`,
  ];
  if (session.lastError) lines.push(`错误: ${String(session.lastError).slice(0, 240)}`);
  if (files.length > 0) lines.push(`改动文件: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` 等 ${files.length} 个` : ""}`);
  if (images.length > 0) lines.push(`生成图片: ${images.slice(0, 3).map((i) => i.path || i.name).join(", ")}`);
  if (shortLatest) lines.push(`摘要: ${shortLatest}${latest.length > 320 ? "…" : ""}`);
  lines.push(`如需核对完整输出与验证证据，请调用 codex_get_session({ sessionId: "${session.sessionId}" })。`);
  return lines.join("\n");
}

function buildStructuredHandoffText(session) {
  if (!session) return "";
  const latest = [...(session.timeline || [])]
    .reverse()
    .find((i) => i.kind === "assistant")?.text;

  const modifiedFiles = new Set(session.lastTurnSummary?.modifiedFiles || []);
  if (modifiedFiles.size === 0) {
    for (const item of session.timeline || []) {
      if (item.kind === "tool_call" && Array.isArray(item.content)) {
        for (const c of item.content) {
          if (c?.type === "diff" && c.path) modifiedFiles.add(c.path);
        }
      }
    }
  }

  const headerLines = [`[Codex 交接] 会话「${session.title}」(${session.sessionId})`];
  if (session.worktree?.branch) {
    headerLines.push(`隔离分支: ${session.worktree.branch} (${session.worktree.worktreePath})`);
  } else if (session.cwd) {
    headerLines.push(`工作区: ${session.cwd}`);
  }
  if (modifiedFiles.size > 0) {
    headerLines.push(`改动文件: ${Array.from(modifiedFiles).join(", ")}`);
  }

  if (latest) {
    return `${headerLines.join("\n")}\n\n最新结论：\n${latest}`;
  }
  return `${headerLines.join("\n")}\n\n请调用 codex_get_session 获取最新完整进度。`;
}

/**
 * 由 Antigravity 主导跨账号或断点接力继续未完成任务。
 */
async function triggerAntigravityHandover(sessionId, { copyOnly = false } = {}) {
  const targetId = sessionId || state.activeSessionId;
  if (!targetId || state.handoverInFlight) return;
  state.handoverInFlight = true;
  renderHandoverBanner();
  try {
    let handover = null;
    try {
      const res = await app.callServerTool({
        name: "codex_prepare_handover",
        // 手工复制保留完整历史，自动转交只使用精简内容。
        arguments: { sessionId: targetId, mode: copyOnly || !state.canMessageHost ? "full" : "compact" },
      });
      handover = res?.structuredContent?.handover || null;
    } catch {
      // 兼容旧版未重载服务端：回退使用当前会话快照拼接交接摘要
    }

    const fallbackSession =
      state.session?.sessionId === targetId
        ? state.session
        : state.sessions.find((s) => s.sessionId === targetId);
    const handoverText =
      handover?.handoverText || (fallbackSession ? buildStructuredHandoffText(fallbackSession) : "");

    if (copyOnly || !state.canMessageHost) {
      if (!handoverText) {
        showToast("未找到可交接的会话上下文");
        return;
      }
      try {
        await navigator.clipboard.writeText(handoverText);
        showToast("已复制接力上下文，可粘贴给 Antigravity 继续");
      } catch {
        showToast("复制失败，请手动查看会话内容");
      }
      return;
    }

    const title = handover?.title || fallbackSession?.title || targetId;
    const cwd = handover?.cwd || fallbackSession?.cwd || state.defaultCwd || "";
    const wt = handover?.worktree || fallbackSession?.worktree;
    const errNote = handover?.lastError || fallbackSession?.lastError || "";
    const isSameAcctQuotaHit = Boolean(
      !handover?.isOtherAccount &&
        !fallbackSession?.isOtherAccount &&
        /usage limit|quota|rate limit|insufficient_quota|upgrade to pro/i.test(errNote),
    );

    const actionInstruction = isSameAcctQuotaHit
      ? "请核对可用额度与工作区，按授权选择可用账号新建会话或直接接力，避免重复派发。"
      : "请核对工作区及最新有效目标，在当前账号下新建会话继续未完成部分，并挂起后台监听。";

    const relayMsg = [
      `[Codex ${isSameAcctQuotaHit ? "额度受限" : "跨账号"}接力请求] 请由 Antigravity 主导接力继续以下未完成任务：`,
      `- 原会话 ID：${targetId}`,
      `- 任务标题：${title}`,
      cwd ? `- 工作区：${cwd}` : null,
      wt?.branch ? `- 原隔离 Worktree：${wt.branch}（${wt.worktreePath}）` : null,
      // 旧服务端返回的完整交接包可能含账号资料，避免直接转发。
      handover?.handoverText && !("originalGoals" in handover) ? handover.handoverText
        : `请先调用 codex_prepare_handover({ sessionId: "${targetId}" }) 核对进度。`,
      ``,
      actionInstruction,
    ]
      .filter((line) => line !== null)
      .join("\n");

    try {
      await app.sendMessage({
        role: "user",
        content: [{ type: "text", text: relayMsg }],
      });
      showToast("已交给 Antigravity 主导接力继续");
    } catch (err) {
      showToast(err?.message || "发回 Antigravity 失败");
    }
  } finally {
    state.handoverInFlight = false;
    renderHandoverBanner();
  }
}

if (el.handoverRelayBtn) {
  el.handoverRelayBtn.onclick = () =>
    triggerAntigravityHandover(state.activeSessionId, { copyOnly: false });
}
if (el.handoverCopyBtn) {
  el.handoverCopyBtn.onclick = () =>
    triggerAntigravityHandover(state.activeSessionId, { copyOnly: true });
}

el.autoHandoffBtn.onclick = () => {
  state.autoHandoff = !state.autoHandoff;
  el.autoHandoffBtn.classList.toggle("auto-on", state.autoHandoff);
  showToast(state.autoHandoff ? "已开启：Codex 完成后自动回传结果" : "已关闭自动回传");
};

el.attachCtxBtn.onclick = async () => {
  if (!state.canUpdateContext || !state.session) return;
  const text = buildStructuredHandoffText(state.session);
  try {
    await app.updateModelContext({
      content: [{ type: "text", text }],
    });
    showToast("已附加结构化上下文");
  } catch (err) {
    showToast(err?.message || "附加上下文失败");
  }
};

el.syncBtn.onclick = async () => {
  if (!state.canMessageHost || !state.session) return;
  const body = buildStructuredHandoffText(state.session);
  try {
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: body }],
    });
    showToast("已交棒回 Antigravity");
  } catch (err) {
    showToast(err?.message || "交棒失败");
  }
};

// Swarm 协作看板交互事件绑定
if (el.swarmBackBtn) {
  el.swarmBackBtn.onclick = () => {
    state.swarmDrillSessionId = null;
    resetSwarmRenderSignatures();
    render();
    schedulePolling();
    if (state.activeSwarmId) {
      void fetchSwarmDetail(state.activeSwarmId, { background: true });
    }
  };
}

if (el.swarmHero) {
  el.swarmHero.onclick = async (e) => {
    const btn = e.target.closest("[data-swarm-action]");
    if (!btn) return;
    const act = btn.getAttribute("data-swarm-action");
    if (act === "refresh") {
      await fetchSwarmDetail(state.activeSwarmId);
      showToast("已刷新 Swarm 状态");
    } else if (act === "exit") {
      state.activeSwarmId = null;
      state.swarmDrillSessionId = null;
      render();
      schedulePolling();
    } else if (act === "finish") {
      await runSwarmAction("finish", {}, "已完成 Swarm 收尾汇总");
    } else if (act === "stop_swarm") {
      if (!btn.dataset.armed) {
        btn.dataset.armed = "1";
        btn.textContent = "确认停止全部";
        setTimeout(() => {
          if (btn.isConnected) {
            delete btn.dataset.armed;
            btn.textContent = "停止全部";
          }
        }, 3000);
        return;
      }
      await runSwarmAction("stop_swarm", {}, "已停止整个 Swarm");
    } else if (act === "handoff") {
      const text = buildSwarmSummaryText(state.activeSwarm);
      if (!text) return;
      if (state.canMessageHost) {
        try {
          await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
          showToast("已将 Swarm 汇总回传给 Antigravity");
        } catch (err) {
          showToast(err?.message || "回传失败");
        }
      } else {
        try {
          await navigator.clipboard.writeText(text);
          showToast("已复制 Swarm 汇总");
        } catch {
          showToast("复制失败，请手动选中复制");
        }
      }
    }
  };
}

if (el.swarmPermStrip) {
  el.swarmPermStrip.onclick = async (e) => {
    const btn = e.target.closest("[data-swarm-perm-id]");
    if (!btn) return;
    const permissionId = btn.getAttribute("data-swarm-perm-id");
    const optionId = btn.getAttribute("data-swarm-perm-opt");
    if (!permissionId || !optionId) return;
    const item = btn.closest(".swarm-perm-item");
    if (item) {
      for (const b of item.querySelectorAll("button")) b.disabled = true;
    }
    try {
      const res = await app.callServerTool({
        name: "codex_app_permission",
        arguments: { action: "respond", permissionId, optionId },
      });
      if (res?.isError) throw new Error(res.content?.[0]?.text || "审批失败");
      showToast(res?.structuredContent?.outcome === "already_resolved" ? "该审批已结束" : "已提交审批");
      await fetchSwarmDetail(state.activeSwarmId);
    } catch (err) {
      showToast(err?.message || "审批失败");
      if (item) {
        for (const b of item.querySelectorAll("button")) b.disabled = false;
      }
    }
  };
}

if (el.swarmWorkersCol) {
  el.swarmWorkersCol.onclick = async (e) => {
    const drillBtn = e.target.closest("[data-swarm-drill]");
    if (drillBtn) {
      const sid = drillBtn.getAttribute("data-swarm-drill");
      if (!sid) return;
      saveCurrentPromptDraft();
      state.swarmDrillSessionId = sid;
      state.draftingNew = false;
      state.activeSessionId = sid;
      state.loadingSessionId = state.session?.sessionId === sid ? null : sid;
      state.lastRenderedSignature = "";
      render();
      restorePromptDraft(sid);
      try {
        await fetchSnapshot(sid, { hydrate: true });
      } finally {
        if (state.loadingSessionId === sid) {
          state.loadingSessionId = null;
          renderTimeline();
        }
      }
      return;
    }

    const retryBtn = e.target.closest("[data-swarm-retry-worker]");
    if (retryBtn && !state.swarmBusy) {
      const workerName = retryBtn.getAttribute("data-swarm-retry-worker");
      const taskId = retryBtn.getAttribute("data-swarm-retry-task");
      if (!workerName) return;
      await runSwarmAction("retry", { workerName, taskId: taskId || undefined }, `已重新派发 @${workerName}`);
      return;
    }

    const releaseBtn = e.target.closest("[data-swarm-release-worker]");
    if (releaseBtn && !state.swarmBusy) {
      const workerName = releaseBtn.getAttribute("data-swarm-release-worker");
      if (!workerName) return;
      await runSwarmAction("release", { workerName }, `已归档并释放 @${workerName}`);
      return;
    }

    const stopBtn = e.target.closest("[data-swarm-stop-worker]");
    if (stopBtn && !state.swarmBusy) {
      const workerName = stopBtn.getAttribute("data-swarm-stop-worker");
      if (!workerName) return;
      if (!stopBtn.dataset.armed) {
        stopBtn.dataset.armed = "1";
        stopBtn.textContent = "确认停止";
        setTimeout(() => {
          if (stopBtn.isConnected) {
            delete stopBtn.dataset.armed;
            stopBtn.textContent = "停止";
          }
        }, 3000);
        return;
      }
      await runSwarmAction("stop_worker", { workerName }, `已停止 @${workerName}`);
      return;
    }

    const cleanBtn = e.target.closest("[data-swarm-cleanup-worker]");
    if (cleanBtn && !state.swarmBusy) {
      const workerName = cleanBtn.getAttribute("data-swarm-cleanup-worker");
      if (!workerName) return;
      if (!cleanBtn.dataset.armed) {
        cleanBtn.dataset.armed = "1";
        cleanBtn.textContent = "确认清理";
        setTimeout(() => {
          if (cleanBtn.isConnected) {
            delete cleanBtn.dataset.armed;
            cleanBtn.textContent = "清理分支";
          }
        }, 3000);
        return;
      }
      await runSwarmAction(
        "cleanup_worktree",
        { workerName, force: true, deleteBranch: true },
        `已清理 @${workerName} 的临时工作树`,
      );
    }
  };
}

if (el.swarmReqStrip) {
  el.swarmReqStrip.onclick = async (e) => {
    const gateBtn = e.target.closest("[data-swarm-gate-id]");
    if (gateBtn && !state.swarmBusy) {
      const gateId = gateBtn.getAttribute("data-swarm-gate-id");
      const resolution = gateBtn.getAttribute("data-swarm-gate-res");
      if (!gateId || !resolution) return;
      await runSwarmAction("resolve_gate", { gateId, resolution }, `已决议决策门为「${resolution}」`);
      return;
    }
    const gateSubmit = e.target.closest("[data-swarm-gate-submit]");
    if (gateSubmit && !state.swarmBusy) {
      const gateId = gateSubmit.getAttribute("data-swarm-gate-submit");
      const input = el.swarmReqStrip.querySelector(`[data-swarm-gate-input="${gateId}"]`);
      const resolution = input?.value?.trim() || "";
      if (!gateId || !resolution) {
        showToast("请输入决策门决议内容");
        return;
      }
      await runSwarmAction("resolve_gate", { gateId, resolution }, `已决议决策门为「${resolution}」`);
      return;
    }
    const replyBtn = e.target.closest("[data-swarm-reply-to]");
    if (replyBtn) {
      const msgId = replyBtn.getAttribute("data-swarm-reply-to");
      const worker = replyBtn.getAttribute("data-swarm-reply-worker");
      if (worker) state.swarmPostTarget = worker;
      state.swarmReplyTo = msgId || null;
      state.lastSwarmTargetSig = "";
      renderSwarmDashboard();
      el.swarmPostInput?.focus();
      return;
    }
    const nudgeBtn = e.target.closest("[data-swarm-nudge-worker]");
    if (nudgeBtn && !state.swarmBusy) {
      const worker = nudgeBtn.getAttribute("data-swarm-nudge-worker");
      if (!worker) return;
      await runSwarmAction(
        "post",
        {
          to: worker,
          body: "请补充调用 task_report 提交当前任务状态（done/blocked/failed）、交付摘要与验证证据。",
          wake: true,
        },
        `已提醒 @${worker} 汇报任务状态`,
      );
    }
  };
}

if (el.swarmTargetSelect) {
  el.swarmTargetSelect.onchange = () => {
    state.swarmPostTarget = el.swarmTargetSelect.value;
    state.swarmReplyTo = null;
    state.lastSwarmTargetSig = "";
    renderSwarmDashboard();
  };
}

async function submitSwarmPost() {
  if (!el.swarmPostInput || !state.activeSwarmId || state.swarmBusy) return;
  const body = el.swarmPostInput.value.trim();
  if (!body) return;
  const to = el.swarmTargetSelect?.value || state.swarmPostTarget || "all";
  const targetWorker = (state.activeSwarm?.workers || []).find((w) => w.name === to);
  const replyTo = state.swarmReplyTo || undefined;
  const steerArgs =
    to !== "all" && targetWorker?.activeTurnId
      ? { steer: true, expectedTurnId: targetWorker.activeTurnId }
      : { wake: to !== "all" };
  el.swarmPostInput.value = "";
  state.swarmReplyTo = null;
  state.lastSwarmTargetSig = "";
  await runSwarmAction(
    "post",
    { to, body, ...(replyTo ? { replyTo } : {}), ...steerArgs },
    `已发送给 ${to === "all" ? "全体成员" : `@${to}`}`,
  );
  el.swarmPostInput?.focus();
}

if (el.swarmPostBtn) {
  el.swarmPostBtn.onclick = () => void submitSwarmPost();
}
if (el.swarmPostInput) {
  el.swarmPostInput.onkeydown = (e) => {
    if (isImeComposing(e)) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submitSwarmPost();
    }
  };
}

render();

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applyServerSnapshot(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

// 面板重新可见或获得焦点时立即同步状态，后台隐藏时暂停轮询节省开销
function syncOnForeground() {
  if (!state.connected) return;
  if (document.hidden) {
    schedulePolling();
    return;
  }
  const now = Date.now();
  if (now - state.lastFocusSyncAt < 500) {
    schedulePolling();
    return;
  }
  state.lastFocusSyncAt = now;
  if (isSwarmBoardMode()) {
    void fetchSwarmDetail(state.activeSwarmId, { background: true });
    return;
  }
  void fetchSnapshot(state.draftingNew ? null : state.activeSessionId, {
    background: true,
  });
}

document.addEventListener("visibilitychange", syncOnForeground);
window.addEventListener("focus", syncOnForeground);

(async () => {
  try {
    await app.connect();
    state.connected = true;
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    const caps = app.getHostCapabilities();
    state.canMessageHost = Boolean(caps?.message);
    state.canUpdateContext = Boolean(caps?.updateModelContext);
    state.canOpenLinks = Boolean(caps?.openLinks);
    await fetchSnapshot(state.activeSessionId, { includeRemote: true, hydrate: true });
    if (!state.rateLimits) {
      void refreshQuota({ forceRefresh: false, silent: true });
    }
  } catch (err) {
    showToast(err?.message || "连接宿主失败");
  }
})();
