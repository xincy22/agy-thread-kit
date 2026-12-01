// src/daemon/main.ts
import fs4 from "node:fs";
import path4 from "node:path";
import { fileURLToPath } from "node:url";

// src/daemon/cdp-client.ts
function parseLoopbackTarget(target) {
  if (!target || target.type !== "page" || !target.webSocketDebuggerUrl) return null;
  const url = String(target.url ?? "").trim();
  const title = String(target.title ?? "").trim();
  if (!url) return null;
  const lowUrl = url.toLowerCase();
  if (/^launchpad$/i.test(title) || /\/launchpad(?:\.html)?(?:[?#]|$)/i.test(lowUrl)) {
    return null;
  }
  const m = /^(https?):\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/[^?#]*)?(?:[?#]|$)/i.exec(url);
  if (!m) return null;
  const pathname = (m[3] || "/").toLowerCase();
  if (/^\/(?:viewer|sandbox|stream|api|docs)(?:\/|$)/.test(pathname)) return null;
  if (/preview(?:-template)?\.html$/i.test(pathname)) return null;
  return { scheme: m[1].toLowerCase(), pathname, title };
}
function isEligibleTarget(target) {
  if (!target || target.type !== "page" || !target.webSocketDebuggerUrl) return false;
  const url = String(target.url ?? "").trim();
  const title = String(target.title ?? "").trim();
  if (!url) return false;
  const lowUrl = url.toLowerCase();
  if (lowUrl.startsWith("devtools://") || lowUrl.startsWith("data:") || lowUrl.startsWith("about:") || lowUrl.startsWith("chrome:") || lowUrl.startsWith("chrome-extension:") || lowUrl.startsWith("edge:") || lowUrl.startsWith("blob:") || lowUrl.startsWith("plugin:")) {
    return false;
  }
  if (/^launchpad$/i.test(title) || /\/launchpad(?:\.html)?(?:[?#]|$)/i.test(lowUrl)) {
    return false;
  }
  if (lowUrl.startsWith("vscode-file://") || lowUrl.startsWith("app://")) {
    if (/(?:processExplorer|issueReporter|sharedProcess|webview|sandbox)/i.test(lowUrl)) {
      return false;
    }
    return true;
  }
  if (lowUrl.startsWith("file://")) {
    if (/preview(?:-template)?\.html(?:[?#]|$)/i.test(lowUrl)) return false;
    return /workbench|antigravity/i.test(lowUrl) && !/\.md(?:[?#]|$)/i.test(lowUrl);
  }
  const loopback = parseLoopbackTarget(target);
  if (!loopback) return false;
  if (/\bantigravity\b/i.test(loopback.title)) {
    return true;
  }
  return false;
}
function isCandidateLocalhostTarget(target) {
  if (isEligibleTarget(target)) return true;
  const loopback = parseLoopbackTarget(target);
  if (!loopback) return false;
  if (/\.[a-z0-9]{1,8}$/i.test(loopback.pathname) && !/\.html?$/i.test(loopback.pathname)) {
    return false;
  }
  return true;
}
async function listPageTargets(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(2500)
    });
    if (!res.ok) return null;
    const targets = await res.json();
    if (!Array.isArray(targets)) return null;
    return targets.filter(
      (t) => Boolean(t && t.type === "page" && t.id && t.webSocketDebuggerUrl)
    );
  } catch {
    return null;
  }
}
var CdpConnection = class _CdpConnection {
  ws;
  nextId = 1;
  closed = false;
  pending = /* @__PURE__ */ new Map();
  listeners = /* @__PURE__ */ new Map();
  onClose = null;
  markClosed(reason) {
    if (this.closed) return;
    this.closed = true;
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(new Error(reason));
    }
    this.pending.clear();
    this.onClose?.(reason);
  }
  constructor(ws) {
    this.ws = ws;
    ws.addEventListener("message", (evt) => {
      let msg;
      try {
        msg = JSON.parse(String(evt.data));
      } catch {
        return;
      }
      if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const cb of set) {
            try {
              cb(msg.params ?? {});
            } catch (err) {
              console.error(
                `[thread-kit] CDP listener error (${msg.method}):`,
                err instanceof Error ? err.message : String(err)
              );
            }
          }
        }
        return;
      }
      if (typeof msg.id === "number") {
        const call = this.pending.get(msg.id);
        if (!call) return;
        this.pending.delete(msg.id);
        clearTimeout(call.timer);
        if (msg.error) {
          call.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          call.resolve(msg.result);
        }
      }
    });
    ws.addEventListener("close", () => this.markClosed("CDP socket closed"));
    ws.addEventListener("error", () => this.markClosed("CDP socket error"));
  }
  static fromWebSocket(ws) {
    return new _CdpConnection(ws);
  }
  static connect(wsUrl, timeoutMs = 4e3) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
        }
        reject(new Error("CDP WebSocket connect timeout"));
      }, timeoutMs);
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve(new _CdpConnection(ws));
        },
        { once: true }
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error("CDP WebSocket connect failed"));
        },
        { once: true }
      );
    });
  }
  isClosed() {
    return this.closed;
  }
  on(method, cb) {
    let set = this.listeners.get(method);
    if (!set) {
      set = /* @__PURE__ */ new Set();
      this.listeners.set(method, set);
    }
    set.add(cb);
    return () => set?.delete(cb);
  }
  send(method, params = {}, timeoutMs = 8e3) {
    if (this.closed) {
      return Promise.reject(new Error("CDP connection closed"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve,
        reject,
        timer
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
  async evaluate(expression, timeoutMs = 8e3) {
    const res = await this.send(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: true
      },
      timeoutMs
    );
    if (res?.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Runtime.evaluate failed";
      throw new Error(msg);
    }
    return res?.result?.value;
  }
  close() {
    this.markClosed("CDP connection closed");
    try {
      this.ws.close();
    } catch {
    }
  }
};

// src/daemon/conversation-api.ts
var ConversationServiceError = class extends Error {
  status;
  constructor(message, status) {
    super(message);
    this.name = "ConversationServiceError";
    this.status = status;
  }
};
function normalizeLsAddress(raw) {
  return (raw ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}
var ConversationServiceClient = class {
  explicitLsAddress;
  explicitCsrfToken;
  fetchImpl;
  timeoutMs;
  constructor(options = {}) {
    this.explicitLsAddress = options.lsAddress !== void 0 ? normalizeLsAddress(options.lsAddress) : void 0;
    this.explicitCsrfToken = options.csrfToken !== void 0 ? options.csrfToken.trim() : void 0;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 8e3;
  }
  resolveCredentials() {
    const lsAddress = this.explicitLsAddress !== void 0 ? this.explicitLsAddress : normalizeLsAddress(process.env.ANTIGRAVITY_LS_ADDRESS);
    const csrfToken = this.explicitCsrfToken !== void 0 ? this.explicitCsrfToken : (process.env.ANTIGRAVITY_CSRF_TOKEN ?? "").trim();
    return { lsAddress, csrfToken };
  }
  isConfigured() {
    const { lsAddress, csrfToken } = this.resolveCredentials();
    return Boolean(lsAddress && csrfToken && typeof this.fetchImpl === "function");
  }
  async call(method, body) {
    const { lsAddress, csrfToken } = this.resolveCredentials();
    if (!lsAddress || !csrfToken) {
      throw new ConversationServiceError(
        "Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN in sidecar environment"
      );
    }
    const url = `http://${lsAddress}/product.v1.ConversationService/${method}`;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    const text = await res.text();
    let parsed = {};
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
      } catch {
      }
    }
    if (!res.ok) {
      const msg = typeof parsed.message === "string" && parsed.message || text.trim() || `HTTP ${res.status}`;
      throw new ConversationServiceError(`${method} failed: ${msg}`, res.status);
    }
    return parsed;
  }
  async getConversation(conversationId) {
    const res = await this.call(
      "GetConversation",
      { conversationId }
    );
    if ("conversation" in res && res.conversation) return res.conversation;
    return res;
  }
  async listConversationsPage(params = {}) {
    const res = await this.call(
      "ListConversations",
      {
        pageSize: params.pageSize ?? 50,
        includeArchived: Boolean(params.includeArchived),
        ...params.pageToken ? { pageToken: params.pageToken } : {},
        ...params.projectId ? { projectId: params.projectId } : {},
        ...params.tags && params.tags.length > 0 ? { tags: params.tags } : {}
      }
    );
    return {
      conversations: Array.isArray(res.conversations) ? res.conversations : [],
      nextPageToken: typeof res.nextPageToken === "string" && res.nextPageToken ? res.nextPageToken : void 0
    };
  }
  async listConversations(params = {}) {
    const page = await this.listConversationsPage(params);
    return page.conversations;
  }
  async createConversation(input) {
    const res = await this.call("CreateConversation", {
      ...input.projectId ? { projectId: input.projectId } : {},
      ...input.environmentId ? { environmentId: input.environmentId } : {},
      ...input.title ? { title: input.title } : {},
      ...input.tags && input.tags.length > 0 ? { tags: input.tags } : {},
      ...input.model ? { model: input.model } : {},
      ...input.prompt && input.prompt.length > 0 ? { prompt: input.prompt } : {}
    });
    if (!res.conversation?.id) {
      throw new ConversationServiceError("CreateConversation returned an empty conversation id");
    }
    return res.conversation;
  }
  async updateConversation(conversationId, annotations) {
    const res = await this.call(
      "UpdateConversation",
      { conversationId, annotations }
    );
    if ("conversation" in res && res.conversation) return res.conversation;
    return res;
  }
  async deleteConversation(conversationId) {
    await this.call("DeleteConversation", { conversationId });
  }
};

// src/daemon/fork-service.ts
import fs from "node:fs";
import path from "node:path";

// src/core/transcript.ts
var FORK_CONTEXT_MARKER = "This conversation was forked from ";
var FORK_CONTEXT_END_MARKER = "<!-- thread-kit:fork-end -->";
var DEFAULT_MAX_HYDRATION_BYTES = 44e3;
var HOST_TRUNCATION_TAIL_RE = /<truncated \d+ bytes>(?:\s*(?:\r?\n)+\s*NOTE: The output was truncated[^\r\n]*)?\s*$/i;
function isHostTruncatedContent(content, truncatedFields) {
  if (Array.isArray(truncatedFields) && truncatedFields.includes("content")) {
    return true;
  }
  const trimmed = content.trim().replace(/\s*<\/SYSTEM_MESSAGE>\s*$/i, "").trimEnd();
  return HOST_TRUNCATION_TAIL_RE.test(trimmed);
}
var utf8Encoder = typeof TextEncoder === "undefined" ? void 0 : new TextEncoder();
var SECTION_SEPARATOR = "\n\n---\n\n";
var TEXT_TRUNCATION_NOTE = "\n... [truncated]";
var MIDDLE_OMISSION_NOTE = "\n\n_[Middle content abbreviated to fit fork context budget]_\n\n";
function codePointByteLength(codePoint) {
  if (codePoint <= 127) return 1;
  if (codePoint <= 2047) return 2;
  return codePoint <= 65535 ? 3 : 4;
}
function utf8ByteLength(text) {
  if (utf8Encoder) return utf8Encoder.encode(text).length;
  let bytes = 0;
  for (const character of text) bytes += codePointByteLength(character.codePointAt(0));
  return bytes;
}
function truncateUtf8Bytes(text, maxBytes, suffix = "") {
  const limit = Math.max(0, Math.floor(maxBytes) || 0);
  if (utf8ByteLength(text) <= limit) return text;
  const suffixBytes = utf8ByteLength(suffix);
  const ending = suffixBytes <= limit ? suffix : "";
  const prefixBudget = limit - (ending ? suffixBytes : 0);
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    bytes += codePointByteLength(character.codePointAt(0));
    if (bytes > prefixBudget) break;
    end += character.length;
  }
  return text.slice(0, end) + ending;
}
function abbreviateUtf8Bytes(text, maxBytes) {
  if (utf8ByteLength(text) <= maxBytes) return text;
  const available = maxBytes - utf8ByteLength(MIDDLE_OMISSION_NOTE);
  if (available < 8) return truncateUtf8Bytes(text, maxBytes);
  const headBudget = Math.floor(available / 2);
  const tailBudget = available - headBudget;
  let start = text.length;
  let tailBytes = 0;
  while (start > 0) {
    const lastUnit = text.charCodeAt(start - 1);
    const pairStart = lastUnit >= 56320 && lastUnit <= 57343 && start >= 2 ? text.codePointAt(start - 2) : 0;
    const isPair = pairStart > 65535;
    tailBytes += codePointByteLength(isPair ? pairStart : lastUnit);
    if (tailBytes > tailBudget) break;
    start -= isPair ? 2 : 1;
  }
  return truncateUtf8Bytes(text, headBudget) + MIDDLE_OMISSION_NOTE + text.slice(start);
}
function cleanUserContent(raw) {
  if (!raw) return "";
  let text = raw;
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*)\s*<\/USER_REQUEST>/i.exec(text);
  if (reqMatch) {
    text = reqMatch[1];
  }
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "").replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "").replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "");
  return text.trim();
}
function normalizeMatchKey(raw) {
  if (!raw || typeof raw !== "string") return "";
  const unwrappedLinks = raw.replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, "$1");
  return unwrappedLinks.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
}
function extractHeadTailKey(raw, sliceLen = 72) {
  if (!raw || typeof raw !== "string") {
    return { fullKey: "", head: "", tail: "" };
  }
  const windowLen = Math.max(512, sliceLen * 8);
  if (raw.length > windowLen * 2 + 64) {
    const head = normalizeMatchKey(raw.slice(0, windowLen)).slice(0, sliceLen);
    const tail = normalizeMatchKey(raw.slice(-windowLen)).slice(-sliceLen);
    return { fullKey: `${head}${tail}`, head, tail };
  }
  const fullKey = normalizeMatchKey(raw);
  return {
    fullKey,
    head: fullKey.slice(0, sliceLen),
    tail: fullKey.length > sliceLen ? fullKey.slice(-sliceLen) : fullKey
  };
}
function extractInheritedForkContext(jsonlText) {
  if (!jsonlText || typeof jsonlText !== "string") return void 0;
  let legacyMatch;
  for (const rawLine of jsonlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    const stepType = step?.type;
    const content = typeof step?.content === "string" ? step.content.trim() : "";
    if (!content) continue;
    if (stepType === "SYSTEM_MESSAGE" && content.includes(FORK_CONTEXT_MARKER) && !isHostTruncatedContent(content, step?.truncated_fields)) {
      const innerMatch = /<SYSTEM_MESSAGE>\s*([\s\S]*)\s*<\/SYSTEM_MESSAGE>/i.exec(content);
      let clean = (innerMatch ? innerMatch[1] : content).trim();
      clean = clean.replace(/^The following system message was injected by a [A-Za-z0-9_-]+ hook:\s*/i, "").trim();
      const markerIdx = clean.indexOf(FORK_CONTEXT_MARKER);
      if (markerIdx >= 0) {
        const extracted = clean.slice(markerIdx).trim();
        if (extracted.endsWith(FORK_CONTEXT_END_MARKER)) {
          return stripForkContextEndMarker(extracted);
        }
        if (legacyMatch === void 0) {
          legacyMatch = stripForkContextEndMarker(extracted);
        }
      }
    }
  }
  return legacyMatch;
}
function stripForkContextEndMarker(text) {
  const clean = text.trim();
  return clean.endsWith(FORK_CONTEXT_END_MARKER) ? clean.slice(0, -FORK_CONTEXT_END_MARKER.length).trimEnd() : clean;
}
function parseTranscriptBundle(conversationId, jsonlText) {
  if (!jsonlText || typeof jsonlText !== "string") {
    return {
      turns: [],
      meta: { conversationId, totalTurns: 0, turns: [] },
      checkpoints: []
    };
  }
  const acc = [];
  let active = null;
  let lastModel;
  const checkpoints = [];
  const modelSteps = [];
  for (const rawLine of jsonlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    const stepIndex = typeof step?.step_index === "number" ? step.step_index : -1;
    const stepType = step?.type;
    const content = typeof step?.content === "string" ? step.content : "";
    const createdAt = typeof step?.created_at === "string" ? step.created_at : void 0;
    if (stepType === "CHECKPOINT" && stepIndex >= 0) {
      const summary = content.trim();
      if (summary) checkpoints.push({ stepIndex, content: summary, ...createdAt !== void 0 ? { createdAt } : {} });
    }
    if (stepType === "USER_INPUT") {
      active = {
        turnIndex: acc.length + 1,
        userStepIndex: stepIndex >= 0 ? stepIndex : acc.length,
        assistantStepIndex: stepIndex >= 0 ? stepIndex : acc.length,
        userText: cleanUserContent(content),
        assistantParts: [],
        assistantSteps: [],
        toolNames: /* @__PURE__ */ new Set(),
        createdAt
      };
      acc.push(active);
      continue;
    }
    if (stepType === "PLANNER_RESPONSE") {
      const model = typeof step.model === "string" ? step.model.trim() : "";
      if (model) {
        lastModel = model;
        if (stepIndex >= 0) modelSteps.push({ stepIndex, model });
      }
      if (!active) continue;
      const trimmed = content.trim();
      if (model) active.model = model;
      const stepTools = [];
      if (Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          if (typeof tc?.name === "string" && tc.name.trim()) {
            const name = tc.name.trim();
            active.toolNames.add(name);
            if (!stepTools.includes(name)) stepTools.push(name);
          }
        }
      }
      if (stepIndex >= 0) {
        active.assistantStepIndex = stepIndex;
        active.assistantSteps.push({
          stepIndex,
          text: trimmed,
          ...model ? { model } : {},
          ...stepTools.length > 0 ? { toolNames: stepTools } : {}
        });
      }
      if (trimmed && active.assistantParts[active.assistantParts.length - 1] !== trimmed) {
        active.assistantParts.push(trimmed);
      }
    }
  }
  const turns = [];
  const metaTurns = [];
  for (const t of acc) {
    const assistantText = t.assistantParts.join("\n\n");
    turns.push({
      turnIndex: t.turnIndex,
      userStepIndex: t.userStepIndex,
      assistantStepIndex: t.assistantStepIndex,
      userText: t.userText,
      assistantText,
      ...t.assistantSteps.length > 0 ? { assistantSteps: t.assistantSteps } : {},
      ...t.model ? { model: t.model } : {},
      toolNames: [...t.toolNames],
      createdAt: t.createdAt
    });
    const fullHT = extractHeadTailKey(assistantText);
    const userHT = extractHeadTailKey(t.userText);
    const stepHeads = [];
    const stepTails = [];
    for (const part of t.assistantParts) {
      const ht = extractHeadTailKey(part);
      if (ht.head && !stepHeads.includes(ht.head)) stepHeads.push(ht.head);
      if (ht.tail && !stepTails.includes(ht.tail)) stepTails.push(ht.tail);
    }
    metaTurns.push({
      turnIndex: t.turnIndex,
      userStepIndex: t.userStepIndex,
      assistantStepIndex: t.assistantStepIndex,
      userKey: userHT.head,
      assistantHead: fullHT.head,
      assistantTail: fullHT.tail,
      stepHeads,
      stepTails
    });
  }
  return {
    turns,
    checkpoints,
    meta: {
      conversationId,
      totalTurns: metaTurns.length,
      turns: metaTurns
    },
    ...modelSteps.length > 0 ? { modelSteps } : {},
    ...lastModel ? { lastModel } : {}
  };
}
function resolveModelUpToStep(bundle, maxStepIndex) {
  if (maxStepIndex === void 0) return bundle.lastModel;
  let latest;
  for (const step of bundle.modelSteps ?? []) {
    if (step.stepIndex <= maxStepIndex && (!latest || step.stepIndex >= latest.stepIndex)) {
      latest = step;
    }
  }
  return latest?.model;
}
function sliceTurnsUpTo(turns, turnIndex) {
  if (turns.length === 0) return [];
  if (typeof turnIndex !== "number" || !Number.isFinite(turnIndex) || turnIndex <= 0) {
    return [...turns];
  }
  const clamped = Math.min(Math.floor(turnIndex), turns.length);
  return turns.slice(0, clamped);
}
function formatTurnBlock(turn, continued, maxBytes = Infinity) {
  const heading = `### Turn ${turn.turnIndex}${continued ? " (continued after compaction)" : ""}`;
  const userLabel = turn.userText ? "\n\n**User:**\n" : "";
  const assistantLabel = turn.assistantText ? "\n\n**Assistant:**\n" : "";
  const tools = turn.toolNames.length > 0 ? `

_Tools used: ${turn.toolNames.slice(0, 12).join(", ")}_` : "";
  const full = heading + userLabel + turn.userText + tools + assistantLabel + turn.assistantText;
  if (maxBytes === Infinity || utf8ByteLength(full) <= maxBytes) return full;
  const contentBudget = maxBytes - utf8ByteLength(heading + userLabel + assistantLabel);
  if (contentBudget <= 0) return truncateUtf8Bytes(heading, maxBytes);
  const maxAssistantShare = Math.max(contentBudget - 2400, Math.floor(contentBudget * 0.75));
  const reservedAssistant = assistantLabel ? Math.min(utf8ByteLength(turn.assistantText), maxAssistantShare) : 0;
  const userBudget = assistantLabel ? Math.max(Math.min(2400, Math.floor(contentBudget / 4)), contentBudget - reservedAssistant) : contentBudget;
  const user = truncateUtf8Bytes(turn.userText, userBudget, TEXT_TRUNCATION_NOTE);
  const assistant = abbreviateUtf8Bytes(turn.assistantText, contentBudget - utf8ByteLength(user));
  const used = utf8ByteLength(user) + utf8ByteLength(assistant);
  const fittedTools = used + utf8ByteLength(tools) <= contentBudget ? tools : "";
  return heading + userLabel + user + fittedTools + assistantLabel + assistant;
}
function turnsWithinContext(turns, cutoffStepIndex, checkpoint) {
  const result = [];
  for (const turn of turns) {
    const continued = checkpoint !== void 0 && turn.userStepIndex <= checkpoint.stepIndex;
    if (continued && turn.assistantStepIndex <= checkpoint.stepIndex) continue;
    const cutWithinTurn = cutoffStepIndex !== void 0 && turn.assistantStepIndex > cutoffStepIndex;
    if (!continued && !cutWithinTurn) {
      result.push({ turn, continued });
      continue;
    }
    const parts = [];
    const inRangeTools = /* @__PURE__ */ new Set();
    for (const step of turn.assistantSteps ?? []) {
      if (continued && step.stepIndex <= checkpoint.stepIndex) continue;
      if (cutoffStepIndex !== void 0 && step.stepIndex > cutoffStepIndex) continue;
      if (step.text && parts[parts.length - 1] !== step.text) parts.push(step.text);
      for (const name of step.toolNames ?? []) inRangeTools.add(name);
    }
    if (continued && parts.length === 0 && inRangeTools.size === 0) continue;
    result.push({
      turn: {
        ...turn,
        userText: continued ? "" : turn.userText,
        assistantText: parts.join("\n\n"),
        toolNames: [...inRangeTools]
      },
      continued
    });
  }
  return result;
}
function sectionCost(section) {
  return section ? SECTION_SEPARATOR.length + utf8ByteLength(section) : 0;
}
function formatContextSection(heading, content, maxBytes, keepTail = false) {
  const prefix = heading + "\n\n";
  const contentBudget = maxBytes - SECTION_SEPARATOR.length - utf8ByteLength(prefix);
  if (contentBudget <= 0) return "";
  const fitted = keepTail ? abbreviateUtf8Bytes(content, contentBudget) : truncateUtf8Bytes(content, contentBudget, TEXT_TRUNCATION_NOTE);
  return fitted ? prefix + fitted : "";
}
function buildHydrationBody(turns, checkpoint, inherited, budget) {
  const baselineHeading = checkpoint ? `## Compacted Prior Context (up to step ${checkpoint.stepIndex})` : "## Inherited Ancestor Context";
  const baselineContent = checkpoint ? checkpoint.content : inherited;
  const baseline = baselineContent ? baselineHeading + "\n\n" + baselineContent : "";
  const blocks = turns.map(({ turn, continued }) => formatTurnBlock(turn, continued));
  const allSections = [baseline, ...blocks].filter(Boolean);
  if (allSections.length === 0) {
    allSections.push("(No earlier transcript turns were available on disk; treat this as a clean branch.)");
  }
  if (allSections.reduce((used, section) => used + sectionCost(section), 0) <= budget) return allSections;
  const last = turns.at(-1);
  if (!last) {
    return [formatContextSection(baselineHeading, baselineContent, budget, !checkpoint)].filter(Boolean);
  }
  const earlierBlocks = blocks.slice(0, -1);
  const hasEarlierContext = Boolean(baseline || earlierBlocks.length);
  const historyReserve = hasEarlierContext ? Math.min(4e3, Math.floor(budget / 4)) : 0;
  const anchorBudget = budget - historyReserve;
  const anchor = formatTurnBlock(last.turn, last.continued, anchorBudget - SECTION_SEPARATOR.length);
  let remaining = budget - sectionCost(anchor);
  const omission = "_[Earlier turns abbreviated to fit fork context budget]_";
  const omissionReserve = earlierBlocks.length && sectionCost(omission) <= remaining ? sectionCost(omission) : 0;
  remaining -= omissionReserve;
  let ancestorSection = "";
  if (!checkpoint && baseline) {
    const share = earlierBlocks.length ? Math.floor(remaining / 2) : remaining;
    ancestorSection = formatContextSection(baselineHeading, inherited, share, true);
    remaining -= sectionCost(ancestorSection);
  }
  let firstBlock = "";
  if (!checkpoint && earlierBlocks.length && remaining >= 128) {
    const allEarlierFit = earlierBlocks.reduce((used, block) => used + sectionCost(block), 0) <= remaining;
    const firstBudget = allEarlierFit ? remaining : Math.min(2400, Math.floor(remaining / 2));
    firstBlock = formatTurnBlock(turns[0].turn, false, firstBudget - SECTION_SEPARATOR.length);
    remaining -= sectionCost(firstBlock);
  }
  const checkpointReserve = checkpoint ? Math.min(sectionCost(baseline), Math.ceil(remaining / 2)) : 0;
  const recentBlocks = [];
  const firstRecentIndex = firstBlock ? 1 : 0;
  for (let index = earlierBlocks.length - 1; index >= firstRecentIndex; index--) {
    const avail = remaining - checkpointReserve;
    if (avail < 128) break;
    const block = earlierBlocks[index];
    const cost = sectionCost(block);
    if (cost <= avail) {
      recentBlocks.push(block);
      remaining -= cost;
      continue;
    }
    if (avail < 2400) break;
    const slot = index > firstRecentIndex ? Math.min(avail, Math.max(2400, Math.floor(avail * 0.7))) : avail;
    const fitted = formatTurnBlock(turns[index].turn, turns[index].continued, slot - SECTION_SEPARATOR.length);
    const fittedCost = sectionCost(fitted);
    if (fitted && fittedCost <= avail) {
      recentBlocks.push(fitted);
      remaining -= fittedCost;
    } else {
      break;
    }
  }
  const omitted = earlierBlocks.length - firstRecentIndex - recentBlocks.length;
  const omissionSection = omitted > 0 && omissionReserve ? omission : "";
  if (checkpoint) {
    if (!omissionSection) remaining += omissionReserve;
    ancestorSection = formatContextSection(baselineHeading, checkpoint.content, remaining);
  }
  return [ancestorSection, firstBlock, omissionSection, ...recentBlocks.reverse(), anchor].filter(Boolean);
}
function buildForkHydrationPayload(targetConversationId, opts) {
  const requestedBytes = opts.maxBytes ?? opts.maxChars ?? DEFAULT_MAX_HYDRATION_BYTES;
  const maxBytes = Math.max(0, Math.floor(requestedBytes) || 0);
  const sliced = sliceTurnsUpTo(opts.turns, opts.forkTurnIndex);
  const cutoffStepIndex = opts.forkStepIndex ?? sliced.at(-1)?.assistantStepIndex;
  const selected = cutoffStepIndex === void 0 ? sliced : sliced.filter((turn) => turn.userStepIndex <= cutoffStepIndex);
  const effectiveTurn = selected.at(-1)?.turnIndex ?? Math.max(1, opts.forkTurnIndex ?? 1);
  const safeTitle = (opts.sourceTitle || "Untitled").replace(/[\[\]\r\n]/g, " ").trim() || "Untitled";
  const header = [
    `${FORK_CONTEXT_MARKER}conversation ${opts.sourceConversationId} right after Turn #${effectiveTurn} (title: "${safeTitle}").`,
    "Treat the inherited turns below as established prior conversation context, and continue seamlessly from the user\u2019s next message without re-running completed earlier steps unless asked."
  ].join(" ");
  const boundaryNote = cutoffStepIndex === void 0 ? "Only read raw historical tool records if you can verify they precede the fork boundary." : `If you need raw historical tool outputs, only read records with step_index <= ${cutoffStepIndex}. Never read later turns.`;
  const provenance = opts.sourceTranscriptPath ? `

Parent transcript: ${opts.sourceTranscriptPath}. ${boundaryNote}` : "";
  let checkpoint;
  for (const candidate of opts.checkpoints ?? []) {
    if (cutoffStepIndex !== void 0 && candidate.stepIndex <= cutoffStepIndex && (!checkpoint || candidate.stepIndex >= checkpoint.stepIndex)) {
      checkpoint = candidate;
    }
  }
  const markerBytes = utf8ByteLength(FORK_CONTEXT_END_MARKER);
  const footer = "\n\n" + FORK_CONTEXT_END_MARKER;
  const sectionBudget = Math.max(0, maxBytes - utf8ByteLength(footer));
  const headerBudget = Math.min(sectionBudget, Math.max(1024, Math.floor(sectionBudget / 4)));
  const fittedHeader = truncateUtf8Bytes(header + provenance, headerBudget);
  const body = fittedHeader ? buildHydrationBody(
    turnsWithinContext(selected, cutoffStepIndex, checkpoint),
    checkpoint,
    stripForkContextEndMarker(opts.inheritedContext ?? ""),
    sectionBudget - utf8ByteLength(fittedHeader)
  ) : [];
  const systemMessage = fittedHeader ? [fittedHeader, ...body].join(SECTION_SEPARATOR) + footer : maxBytes >= markerBytes ? FORK_CONTEXT_END_MARKER : "";
  return {
    conversationId: targetConversationId,
    sourceConversationId: opts.sourceConversationId,
    sourceTitle: safeTitle,
    forkTurnIndex: effectiveTurn,
    systemMessage,
    createdAt: opts.now ?? Date.now()
  };
}
function keyOverlapScore(probeKey, refKey, weight, minPartial = 10) {
  if (!probeKey || !refKey) return 0;
  if (probeKey === refKey) return weight;
  const shorter = probeKey.length <= refKey.length ? probeKey : refKey;
  const longer = probeKey.length <= refKey.length ? refKey : probeKey;
  if (shorter.length >= minPartial && longer.includes(shorter)) {
    return Math.round(weight * 0.92);
  }
  if (probeKey.length >= 20 && refKey.length >= 20) {
    const pTail = probeKey.slice(-20);
    const pHead = probeKey.slice(0, 20);
    if (refKey.includes(pTail) || refKey.includes(pHead)) {
      return Math.round(weight * 0.84);
    }
  }
  return 0;
}
function scoreProbeAgainstTurn(probe, turn) {
  let tailBest = keyOverlapScore(probe.tailKey, turn.assistantTail, 100);
  for (const st of turn.stepTails) {
    const s = keyOverlapScore(probe.tailKey, st, 98);
    if (s > tailBest) tailBest = s;
  }
  let headBest = keyOverlapScore(probe.headKey, turn.assistantHead, 80);
  for (const sh of turn.stepHeads) {
    const s = keyOverlapScore(probe.headKey, sh, 78);
    if (s > headBest) headBest = s;
  }
  const userScore = probe.userKey && turn.userKey ? keyOverlapScore(probe.userKey, turn.userKey, 65, 4) : 0;
  return tailBest + headBest + userScore;
}
function resolveTurnIndexFromHints(meta, turnIndexHint, responseHeadHint, responseTailHint, userHint) {
  if (meta.turns.length === 0) return turnIndexHint;
  const probe = {
    headKey: normalizeMatchKey(responseHeadHint || "").slice(0, 72),
    tailKey: normalizeMatchKey(responseTailHint || "").slice(-72),
    userKey: normalizeMatchKey(userHint || "").slice(0, 72)
  };
  if (!probe.headKey && !probe.tailKey && !probe.userKey) {
    return turnIndexHint;
  }
  let bestTurn;
  let bestScore = 0;
  let hintScore = 0;
  const validHint = typeof turnIndexHint === "number" && Number.isFinite(turnIndexHint) && turnIndexHint >= 1 && turnIndexHint <= meta.turns.length ? Math.floor(turnIndexHint) : void 0;
  for (const turn of meta.turns) {
    const score = scoreProbeAgainstTurn(probe, turn);
    if (validHint !== void 0 && turn.turnIndex === validHint) {
      hintScore = score;
    }
    if (score > bestScore) {
      bestScore = score;
      bestTurn = turn.turnIndex;
    } else if (score === bestScore && score >= 80 && bestTurn !== void 0) {
      if (validHint !== void 0) {
        const curDist = Math.abs(turn.turnIndex - validHint);
        const bestDist = Math.abs(bestTurn - validHint);
        if (curDist < bestDist) bestTurn = turn.turnIndex;
      } else if (turn.turnIndex > bestTurn) {
        bestTurn = turn.turnIndex;
      }
    }
  }
  if (validHint !== void 0 && hintScore >= 80 && hintScore >= bestScore - 5) {
    return validHint;
  }
  return bestScore >= 80 && bestTurn !== void 0 ? bestTurn : turnIndexHint;
}

// src/core/types.ts
var FORBIDDEN_ID_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
function isSafeConversationId(id) {
  if (typeof id !== "string") return false;
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (FORBIDDEN_ID_KEYS.has(trimmed) || trimmed.includes("..")) return false;
  return /^[A-Za-z0-9._-]+$/.test(trimmed);
}

// src/daemon/fork-service.ts
var TRANSCRIPT_CACHE_MAX = 16;
var TITLE_CACHE_MAX = 200;
var CONFIRMED_DELETED_MAX = 500;
var PRUNE_CONCURRENCY = 4;
function resolveTranscriptFile(appDataDirs, conversationId) {
  if (!isSafeConversationId(conversationId)) return null;
  const safeId = conversationId.trim();
  const fileNames = ["transcript_full.jsonl", "transcript.jsonl"];
  for (const baseDir of appDataDirs) {
    const brainRoot = path.resolve(baseDir, "brain");
    const logsDir = path.resolve(brainRoot, safeId, ".system_generated", "logs");
    const relLogs = path.relative(brainRoot, logsDir);
    if (!relLogs || relLogs.startsWith("..") || path.isAbsolute(relLogs)) {
      continue;
    }
    for (const fileName of fileNames) {
      const candidate = path.join(logsDir, fileName);
      try {
        if (!fs.existsSync(candidate)) continue;
        const stat = fs.statSync(candidate);
        if (!stat.isFile() || stat.size <= 0) continue;
        return {
          filePath: candidate,
          sig: `${candidate}:${stat.size}:${Math.floor(stat.mtimeMs)}`
        };
      } catch {
      }
    }
  }
  return null;
}
function buildDefaultBranchTitle(baseTitle, siblingOrdinal, language) {
  const cleanBase = baseTitle.replace(/\s+/g, " ").trim() || "Untitled";
  const stripped = cleanBase.replace(/\s*(?:·\s*分支\s*\d+|\(\d+\))$/u, "").trim() || cleanBase;
  const isZh = language === "zh-CN" || language === "auto" && /[\u4e00-\u9fff]/.test(stripped);
  return isZh ? `${stripped} \xB7 \u5206\u652F ${siblingOrdinal}` : `${stripped} (${siblingOrdinal})`;
}
function parseForkTagsFromRecord(record) {
  if (!isSafeConversationId(record.id)) return null;
  const allTags = [
    ...record.metadata?.tags ?? [],
    ...record.annotations?.tags ?? []
  ];
  if (!allTags.includes("thread-kit:fork")) return null;
  let parentId = "";
  let forkTurnIndex = 1;
  for (const tag of allTags) {
    if (tag.startsWith("fork-parent:")) {
      const candidate = tag.slice("fork-parent:".length).trim();
      if (isSafeConversationId(candidate)) parentId = candidate;
    } else if (tag.startsWith("fork-turn:")) {
      const num = Number(tag.slice("fork-turn:".length).trim());
      if (Number.isFinite(num) && num >= 1) forkTurnIndex = Math.floor(num);
    }
  }
  if (!parentId || parentId === record.id) return null;
  const createdMs = record.metadata?.createTime ? Date.parse(record.metadata.createTime) : NaN;
  return {
    childId: record.id.trim(),
    parentId,
    forkTurnIndex,
    createdAt: Number.isFinite(createdMs) && createdMs > 0 ? createdMs : Date.now()
  };
}
var ForkService = class {
  store;
  api;
  appDataDirs;
  titleCache = /* @__PURE__ */ new Map();
  transcriptCache = /* @__PURE__ */ new Map();
  confirmedDeletedIds = /* @__PURE__ */ new Set();
  constructor(options) {
    this.store = options.store;
    this.api = options.api;
    const rawDirs = options.appDataDirs && options.appDataDirs.length > 0 ? options.appDataDirs : [options.appDataDir];
    this.appDataDirs = [...new Set(rawDirs.filter(Boolean).map((d) => path.resolve(d)))];
  }
  markConfirmedDeleted(conversationId) {
    if (!isSafeConversationId(conversationId)) return;
    const clean = conversationId.trim();
    if (this.confirmedDeletedIds.has(clean)) {
      this.confirmedDeletedIds.delete(clean);
    } else if (this.confirmedDeletedIds.size >= CONFIRMED_DELETED_MAX) {
      const oldest = this.confirmedDeletedIds.values().next().value;
      if (oldest) this.confirmedDeletedIds.delete(oldest);
    }
    this.confirmedDeletedIds.add(clean);
  }
  setCachedTitle(conversationId, title) {
    const clean = title.trim();
    if (!clean || clean === "Untitled") return;
    if (this.titleCache.has(conversationId)) {
      this.titleCache.delete(conversationId);
    } else if (this.titleCache.size >= TITLE_CACHE_MAX) {
      const oldest = this.titleCache.keys().next().value;
      if (oldest) this.titleCache.delete(oldest);
    }
    this.titleCache.set(conversationId, clean);
  }
  loadTranscriptBundle(conversationId) {
    if (!isSafeConversationId(conversationId)) {
      return {
        sig: "",
        raw: "",
        turns: [],
        checkpoints: [],
        meta: { conversationId: "", totalTurns: 0, turns: [] }
      };
    }
    const found = resolveTranscriptFile(this.appDataDirs, conversationId);
    if (!found) {
      this.transcriptCache.delete(conversationId);
      return {
        sig: "",
        raw: "",
        turns: [],
        checkpoints: [],
        meta: { conversationId, totalTurns: 0, turns: [] }
      };
    }
    const cached = this.transcriptCache.get(conversationId);
    if (cached && cached.sig === found.sig) {
      this.transcriptCache.delete(conversationId);
      this.transcriptCache.set(conversationId, cached);
      return cached;
    }
    let raw = "";
    try {
      raw = fs.readFileSync(found.filePath, "utf8");
    } catch {
      raw = "";
    }
    const parsed = parseTranscriptBundle(conversationId, raw);
    const bundle = {
      sig: found.sig,
      raw,
      filePath: found.filePath,
      ...parsed
    };
    if (this.transcriptCache.size >= TRANSCRIPT_CACHE_MAX) {
      const oldest = this.transcriptCache.keys().next().value;
      if (oldest) this.transcriptCache.delete(oldest);
    }
    this.transcriptCache.set(conversationId, bundle);
    return bundle;
  }
  async resolveConversationTitle(conversationId, hint) {
    const cleanHint = hint?.trim();
    if (cleanHint && cleanHint !== "Untitled") {
      this.setCachedTitle(conversationId, cleanHint);
      return cleanHint;
    }
    const cached = this.titleCache.get(conversationId);
    if (cached) return cached;
    if (this.api.isConfigured() && isSafeConversationId(conversationId)) {
      try {
        const record = await this.api.getConversation(conversationId);
        const resolved = record?.annotations?.title?.trim() || record?.state?.summary?.trim();
        if (resolved) {
          this.setCachedTitle(conversationId, resolved);
          return resolved;
        }
      } catch {
      }
    }
    return cleanHint || "Untitled";
  }
  async resolveInheritedContext(sourceId, sourceBundle, cutoffStepIndex, depth = 0, visited = /* @__PURE__ */ new Set()) {
    if (depth > 3 || visited.has(sourceId)) return void 0;
    visited.add(sourceId);
    if (cutoffStepIndex !== void 0 && sourceBundle.checkpoints.some((checkpoint) => checkpoint.stepIndex <= cutoffStepIndex)) {
      return void 0;
    }
    const fromTranscript = extractInheritedForkContext(sourceBundle.raw);
    if (fromTranscript) return fromTranscript;
    const pending = this.store.readPendingHydration(sourceId);
    if (pending?.systemMessage?.trim()) return pending.systemMessage.trim();
    const edge = this.store.getState().lineage[sourceId];
    if (!edge?.parentId || visited.has(edge.parentId)) return void 0;
    const parentBundle = this.loadTranscriptBundle(edge.parentId);
    const parentCutoff = edge.forkStepIndex ?? sliceTurnsUpTo(parentBundle.turns, edge.forkTurnIndex).at(-1)?.assistantStepIndex;
    const grandparentCtx = await this.resolveInheritedContext(
      edge.parentId,
      parentBundle,
      parentCutoff,
      depth + 1,
      visited
    );
    if (parentBundle.turns.length === 0 && !grandparentCtx && (parentCutoff === void 0 || !parentBundle.checkpoints.some((checkpoint) => checkpoint.stepIndex <= parentCutoff))) {
      return void 0;
    }
    const parentTitle = await this.resolveConversationTitle(edge.parentId);
    const reconstructed = buildForkHydrationPayload(sourceId, {
      sourceConversationId: edge.parentId,
      sourceTitle: parentTitle,
      turns: parentBundle.turns,
      forkTurnIndex: edge.forkTurnIndex,
      forkStepIndex: edge.forkStepIndex,
      checkpoints: parentBundle.checkpoints,
      sourceTranscriptPath: parentBundle.filePath,
      inheritedContext: grandparentCtx,
      maxBytes: 22e3
    });
    return reconstructed.systemMessage;
  }
  async forkAtTurn(params) {
    const sourceId = params.sourceConversationId?.trim();
    if (!isSafeConversationId(sourceId)) {
      throw new Error("Valid sourceConversationId is required");
    }
    let sourceRecord = null;
    try {
      sourceRecord = await this.api.getConversation(sourceId);
    } catch {
    }
    const sourceTitle = sourceRecord?.annotations?.title?.trim() || sourceRecord?.state?.summary?.trim() || params.sourceTitleHint?.trim() || "Untitled";
    const projectId = sourceRecord?.metadata?.projectId?.trim() || params.projectIdHint?.trim() || void 0;
    const environmentId = projectId && sourceRecord?.metadata?.environmentId?.trim() ? sourceRecord.metadata.environmentId.trim() : void 0;
    const sourceBundle = this.loadTranscriptBundle(sourceId);
    const turns = sourceBundle.turns;
    const resolvedTurnHint = resolveTurnIndexFromHints(
      sourceBundle.meta,
      params.turnIndex,
      params.responseHeadHint,
      params.responseTailHint,
      params.userHint
    );
    const sliced = sliceTurnsUpTo(turns, resolvedTurnHint);
    const effectiveTurn = sliced.length > 0 ? sliced[sliced.length - 1].turnIndex : Math.max(1, Math.floor(resolvedTurnHint ?? 1));
    const forkStepIndex = sliced.length > 0 ? sliced[sliced.length - 1].assistantStepIndex : void 0;
    const forkModel = resolveModelUpToStep(sourceBundle, forkStepIndex);
    const inheritedContext = await this.resolveInheritedContext(sourceId, sourceBundle, forkStepIndex);
    const ordinal = this.store.getNextBranchOrdinal(sourceId);
    const title = params.customTitle?.trim() ? params.customTitle.trim().slice(0, 120) : buildDefaultBranchTitle(sourceTitle, ordinal, this.store.getSettings().language);
    const baseCreateInput = {
      projectId,
      environmentId,
      title,
      tags: ["thread-kit:fork", `fork-parent:${sourceId}`, `fork-turn:${effectiveTurn}`]
    };
    let created;
    if (forkModel) {
      try {
        created = await this.api.createConversation({
          ...baseCreateInput,
          model: forkModel
        });
      } catch (err) {
        if (err instanceof ConversationServiceError && (err.status === 400 || err.status === 404 || err.status === 422 || /model/i.test(err.message))) {
          console.warn(
            `[thread-kit] CreateConversation rejected model "${forkModel}" (${err.message}); retrying with default model`
          );
          created = await this.api.createConversation(baseCreateInput);
        } else {
          throw err;
        }
      }
    } else {
      created = await this.api.createConversation(baseCreateInput);
    }
    const hydration = buildForkHydrationPayload(created.id, {
      sourceConversationId: sourceId,
      sourceTitle,
      turns,
      forkTurnIndex: effectiveTurn,
      forkStepIndex,
      checkpoints: sourceBundle.checkpoints,
      sourceTranscriptPath: sourceBundle.filePath,
      inheritedContext
    });
    this.store.writePendingHydration(hydration);
    this.store.recordLineage({
      childId: created.id,
      parentId: sourceId,
      forkTurnIndex: effectiveTurn,
      ...typeof forkStepIndex === "number" ? { forkStepIndex } : {},
      ordinal,
      createdAt: Date.now()
    });
    this.setCachedTitle(sourceId, sourceTitle);
    this.setCachedTitle(created.id, title);
    return {
      conversationId: created.id,
      title,
      parentId: sourceId,
      forkTurnIndex: effectiveTurn,
      state: this.store.getClientState()
    };
  }
  /**
   * 读取某条对话完整 `transcript_full.jsonl`（或回退 `transcript.jsonl`）的全量轮次指纹，
   * 用于把懒加载/虚拟化视口里的 DOM 回复精确对齐到真实轮次。
   */
  getConversationTurnsMeta(conversationId) {
    const cid = conversationId?.trim();
    if (!isSafeConversationId(cid)) {
      return { conversationId: "", totalTurns: 0, turns: [] };
    }
    return this.loadTranscriptBundle(cid).meta;
  }
  async renameConversation(conversationId, title) {
    const cleanId = conversationId?.trim();
    const cleanTitle = title?.trim();
    if (!isSafeConversationId(cleanId) || !cleanTitle) {
      throw new Error("Valid conversationId and non-empty title are required");
    }
    const finalTitle = cleanTitle.slice(0, 120);
    await this.api.updateConversation(cleanId, { title: finalTitle });
    this.setCachedTitle(cleanId, finalTitle);
    return this.store.getClientState();
  }
  detachBranch(conversationId) {
    if (!isSafeConversationId(conversationId)) {
      throw new Error("Valid conversationId is required");
    }
    this.store.detachConversation(conversationId.trim());
    return this.store.getClientState();
  }
  async archiveBranches(conversationIds, mode = "archive") {
    const processedIds = [];
    const failedIds = [];
    const seen = /* @__PURE__ */ new Set();
    for (const rawId of conversationIds) {
      const id = rawId?.trim();
      if (!isSafeConversationId(id) || seen.has(id)) continue;
      seen.add(id);
      try {
        if (mode === "delete") {
          await this.api.deleteConversation(id);
        } else {
          await this.api.updateConversation(id, { archived: true });
        }
        processedIds.push(id);
      } catch (err) {
        if (mode === "delete" && err instanceof ConversationServiceError && err.status === 404) {
          processedIds.push(id);
        } else {
          failedIds.push(id);
        }
      }
    }
    if (mode === "delete" && processedIds.length > 0) {
      this.store.removeConversations(processedIds);
      for (const id of processedIds) {
        this.markConfirmedDeleted(id);
        this.titleCache.delete(id);
        this.transcriptCache.delete(id);
      }
    }
    return {
      processedIds,
      failedIds,
      state: this.store.getClientState()
    };
  }
  /**
   * 复用官方 `ConversationService.ListConversations(tags: ['thread-kit:fork'])` 自动回读并补全缺失的父子血缘边，
   * 跳过已知 404 父节点，同时返回本轮确认存活的会话 ID 集合供 `pruneDeletedConversations` 免重复探测。
   */
  async syncLineageWithLiveIds() {
    const liveIds = /* @__PURE__ */ new Set();
    if (!this.api.isConfigured()) return { added: 0, liveIds };
    const discovered = [];
    let pageToken;
    for (let page = 0; page < 5; page++) {
      const res = await this.api.listConversationsPage({
        tags: ["thread-kit:fork"],
        pageSize: 100,
        includeArchived: false,
        pageToken
      });
      for (const rec of res.conversations) {
        if (isSafeConversationId(rec.id)) {
          liveIds.add(rec.id.trim());
          this.confirmedDeletedIds.delete(rec.id.trim());
        }
        const edge = parseForkTagsFromRecord(rec);
        if (edge && !this.confirmedDeletedIds.has(edge.parentId)) {
          discovered.push(edge);
        }
        const title = rec.annotations?.title?.trim() || rec.state?.summary?.trim();
        if (title) this.setCachedTitle(rec.id, title);
      }
      if (!res.nextPageToken) break;
      pageToken = res.nextPageToken;
    }
    const added = this.store.reconcileHostLineage(discovered);
    return { added, liveIds };
  }
  async syncLineageFromHost() {
    const { added } = await this.syncLineageWithLiveIds();
    return added;
  }
  /**
   * 通过官方 GetConversation 核验本地跟踪的会话 ID（跳过本轮已知存活 ID，受控并发，不阻塞主循环），
   * 仅对明确返回 HTTP 404 的已删会话清理幽灵状态并记录 `confirmedDeletedIds` 防止孤儿分支震荡复活。
   */
  async pruneDeletedConversations(knownLiveIds) {
    if (!this.api.isConfigured()) return [];
    const tracked = this.store.getTrackedConversationIds().filter((id) => isSafeConversationId(id) && !knownLiveIds?.has(id));
    if (tracked.length === 0) return [];
    const missingIds = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < tracked.length) {
        const id = tracked[cursor++];
        try {
          await this.api.getConversation(id);
          this.confirmedDeletedIds.delete(id);
        } catch (err) {
          if (err instanceof ConversationServiceError && err.status === 404) {
            missingIds.push(id);
            this.markConfirmedDeleted(id);
          }
        }
      }
    };
    const workers = Array.from(
      { length: Math.min(PRUNE_CONCURRENCY, tracked.length) },
      () => worker()
    );
    await Promise.all(workers);
    if (missingIds.length > 0) {
      this.store.removeConversations(missingIds);
      for (const id of missingIds) {
        this.titleCache.delete(id);
        this.transcriptCache.delete(id);
      }
    }
    return missingIds;
  }
};

// src/daemon/platform.ts
import crypto from "node:crypto";
import fs2 from "node:fs";
import os from "node:os";
import path2 from "node:path";
var PLUGIN_DIR_NAME = "thread-kit";
function resolvePluginDirName(env = process.env) {
  const root = env.PLUGIN_ROOT?.trim();
  if (root) {
    const base = path2.basename(path2.resolve(root));
    if (base && base !== "." && base !== "..") {
      return base;
    }
  }
  return PLUGIN_DIR_NAME;
}
function dedupePaths(items) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const isWin = process.platform === "win32";
  for (const item of items) {
    const trimmed = typeof item === "string" ? item.trim() : "";
    if (!trimmed) continue;
    const resolved = path2.resolve(trimmed);
    const key = isWin ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}
function canonicalPluginDataDir(homeDir = os.homedir(), pluginDirName = PLUGIN_DIR_NAME) {
  return path2.join(homeDir, ".gemini", "config", "plugin-data", pluginDirName);
}
function resolveDaemonDataDir(env = process.env, homeDir = os.homedir()) {
  const explicit = env.THREAD_KIT_DATA_DIR?.trim() || env.PLUGIN_DATA?.trim();
  return explicit ? path2.resolve(explicit) : canonicalPluginDataDir(homeDir, resolvePluginDirName(env));
}
function resolveAppDataDir(env = process.env, homeDir = os.homedir()) {
  const explicit = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  return explicit ? path2.resolve(explicit) : path2.join(homeDir, ".gemini", "antigravity");
}
function resolveCandidateAppDataDirs(env = process.env, homeDir = os.homedir()) {
  return dedupePaths([
    env.ANTIGRAVITY_APP_DATA_DIR,
    path2.join(homeDir, ".gemini", "antigravity"),
    path2.join(homeDir, ".gemini", "antigravity-ide"),
    path2.join(homeDir, ".gemini", "antigravity-cli")
  ]);
}
function resolveGlobalConfigPath(env = process.env, homeDir = os.homedir()) {
  const explicit = env.ANTIGRAVITY_CONFIG_PATH?.trim();
  return explicit ? path2.resolve(explicit) : path2.join(homeDir, ".gemini", "config", "config.json");
}
function resolveDevToolsPortCandidates(env = process.env, platform = process.platform, homeDir = os.homedir()) {
  const candidates = [env.AGY_BROWSER_ACTIVE_PORT_FILE];
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || path2.join(homeDir, "AppData", "Roaming");
    candidates.push(
      path2.join(appData, "Antigravity", "DevToolsActivePort"),
      path2.join(homeDir, "AppData", "Roaming", "Antigravity", "DevToolsActivePort")
    );
  } else if (platform === "darwin") {
    candidates.push(
      path2.join(homeDir, "Library", "Application Support", "Antigravity", "DevToolsActivePort")
    );
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path2.join(homeDir, ".config");
    candidates.push(
      path2.join(xdgConfig, "Antigravity", "DevToolsActivePort"),
      path2.join(homeDir, ".config", "Antigravity", "DevToolsActivePort")
    );
  }
  return dedupePaths(candidates);
}
function readDevToolsPort(portFilePath) {
  try {
    const raw = fs2.readFileSync(portFilePath, "utf8");
    const firstLine = raw.split(/\r?\n/)[0]?.trim() ?? "";
    if (!/^\d{1,5}$/.test(firstLine)) return null;
    const port = Number(firstLine);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}
function discoverDevToolsPort(env = process.env, platform = process.platform, homeDir = os.homedir()) {
  for (const portFile of resolveDevToolsPortCandidates(env, platform, homeDir)) {
    const port = readDevToolsPort(portFile);
    if (port !== null) return { port, portFile };
  }
  return null;
}
function isPluginEnabledInConfig(configPath, pluginDirName = resolvePluginDirName()) {
  try {
    if (!fs2.existsSync(configPath)) return true;
    const parsed = JSON.parse(fs2.readFileSync(configPath, "utf8"));
    const entry = parsed?.plugins?.[pluginDirName] ?? parsed?.plugins?.[PLUGIN_DIR_NAME];
    if (entry && entry.enabled === false) return false;
    return true;
  } catch {
    return true;
  }
}
function writeFileAtomicSync(filePath, content) {
  const resolved = path2.resolve(filePath);
  const dir = path2.dirname(resolved);
  fs2.mkdirSync(dir, { recursive: true });
  const tmpPath = path2.join(
    dir,
    `.${path2.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  try {
    fs2.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 384 });
    try {
      fs2.renameSync(tmpPath, resolved);
    } catch {
      fs2.copyFileSync(tmpPath, resolved);
    }
  } finally {
    try {
      if (fs2.existsSync(tmpPath)) fs2.rmSync(tmpPath, { force: true });
    } catch {
    }
  }
}
function writeJsonAtomicSync(filePath, data) {
  writeFileAtomicSync(filePath, `${JSON.stringify(data, null, 2)}
`);
}

// src/daemon/rpc-router.ts
function asString(v) {
  return typeof v === "string" ? v.trim() : "";
}
function requireSafeId(v, fieldName) {
  const raw = asString(v);
  if (!isSafeConversationId(raw)) {
    throw new Error(`Invalid ${fieldName}`);
  }
  return raw;
}
function asNumber(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : void 0;
}
function asBoolean(v) {
  return typeof v === "boolean" ? v : void 0;
}
function requireSafeIdArray(v, fieldName, options = {}) {
  if (!Array.isArray(v)) {
    throw new Error(`Invalid ${fieldName}`);
  }
  const out = [];
  for (const item of v) {
    const raw = asString(item);
    if (!isSafeConversationId(raw)) {
      throw new Error(`Invalid ${fieldName}`);
    }
    out.push(raw);
  }
  if (!options.allowEmpty && out.length === 0) {
    throw new Error(`Invalid ${fieldName}`);
  }
  return out;
}
function createRpcRouter(deps) {
  const { store, forkService, onStateChanged } = deps;
  async function dispatch(action, params = {}, originId) {
    try {
      let mutatesState = false;
      let data;
      switch (action) {
        case "getState": {
          data = store.getClientState();
          break;
        }
        case "getConversationTurnsMeta": {
          data = forkService.getConversationTurnsMeta(requireSafeId(params.conversationId, "conversationId"));
          break;
        }
        case "forkAtTurn": {
          const result = await forkService.forkAtTurn({
            sourceConversationId: requireSafeId(params.sourceConversationId, "sourceConversationId"),
            turnIndex: asNumber(params.turnIndex),
            responseHeadHint: asString(params.responseHeadHint) || void 0,
            responseTailHint: asString(params.responseTailHint) || void 0,
            userHint: asString(params.userHint) || void 0,
            customTitle: asString(params.customTitle) || void 0,
            sourceTitleHint: asString(params.sourceTitleHint) || void 0,
            projectIdHint: asString(params.projectIdHint) || void 0
          });
          data = result;
          mutatesState = true;
          break;
        }
        case "toggleCollapse": {
          const cid = requireSafeId(params.conversationId, "conversationId");
          const collapsed = store.toggleCollapsed(cid, asBoolean(params.collapsed));
          data = { conversationId: cid, collapsed };
          mutatesState = true;
          break;
        }
        case "setCollapseAll": {
          const parentIds = requireSafeIdArray(params.parentIds, "parentIds", { allowEmpty: true });
          const collapsed = Boolean(params.collapsed);
          store.setCollapseAll(parentIds, collapsed);
          data = { parentIds, collapsed };
          mutatesState = true;
          break;
        }
        case "renameConversation": {
          const cid = requireSafeId(params.conversationId, "conversationId");
          const rawTitle = asString(params.title);
          const finalTitle = rawTitle.slice(0, 120);
          await forkService.renameConversation(cid, finalTitle);
          data = { conversationId: cid, title: finalTitle };
          mutatesState = true;
          break;
        }
        case "detachBranch": {
          const cid = requireSafeId(params.conversationId, "conversationId");
          forkService.detachBranch(cid);
          data = { conversationId: cid };
          mutatesState = true;
          break;
        }
        case "archiveBranches": {
          const mode = params.mode === "delete" ? "delete" : "archive";
          const ids = requireSafeIdArray(params.conversationIds, "conversationIds");
          data = await forkService.archiveBranches(ids, mode);
          mutatesState = true;
          break;
        }
        case "toggleBookmark": {
          data = store.toggleBookmark({
            conversationId: requireSafeId(params.conversationId, "conversationId"),
            turnIndex: asNumber(params.turnIndex) ?? 0,
            label: asString(params.label) || void 0,
            excerpt: asString(params.excerpt) || void 0
          });
          mutatesState = true;
          break;
        }
        case "updateSettings": {
          data = store.updateSettings(params.patch);
          mutatesState = true;
          break;
        }
        default: {
          return { ok: false, error: `Unknown RPC action: ${String(action)}` };
        }
      }
      const nextState = store.getClientState();
      if (mutatesState) {
        onStateChanged?.(nextState, originId);
      }
      return { ok: true, data, state: nextState };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        state: store.getClientState()
      };
    }
  }
  async function handleRawPayload(rawPayload, originId) {
    let req;
    try {
      req = JSON.parse(rawPayload);
    } catch {
      return { id: "", response: { ok: false, error: "Invalid JSON RPC payload" } };
    }
    const id = typeof req.id === "string" ? req.id : "";
    const action = req.action;
    const params = req.params && typeof req.params === "object" ? req.params : {};
    const response = await dispatch(action, params, originId);
    return { id, response };
  }
  return {
    dispatch,
    handleRawPayload
  };
}

// src/daemon/store.ts
import crypto2 from "node:crypto";
import fs3 from "node:fs";
import path3 from "node:path";

// src/core/settings.ts
var FEATURE_IDS = Object.freeze([
  "turnFork",
  "sidebarTree",
  "turnBookmarks",
  "treeBulkActions",
  "branchHistory"
]);
var DEFAULT_FEATURE_FLAGS = Object.freeze({
  turnFork: true,
  sidebarTree: true,
  turnBookmarks: true,
  treeBulkActions: true,
  branchHistory: true
});
var DEFAULT_SETTINGS = Object.freeze({
  features: DEFAULT_FEATURE_FLAGS,
  navigateAfterFork: true,
  showHoverCutLine: true,
  language: "auto"
});
function isPlainRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
function normalizeLanguage(raw) {
  if (raw === "zh-CN" || raw === "en" || raw === "auto") return raw;
  if (typeof raw === "string" && raw.trim().toLowerCase().startsWith("zh")) return "zh-CN";
  if (typeof raw === "string" && raw.trim().toLowerCase().startsWith("en")) return "en";
  return DEFAULT_SETTINGS.language;
}
function normalizeSettings(input) {
  if (!isPlainRecord(input)) {
    return {
      ...DEFAULT_SETTINGS,
      features: { ...DEFAULT_FEATURE_FLAGS }
    };
  }
  const rawFeatures = isPlainRecord(input.features) ? input.features : {};
  const features = { ...DEFAULT_FEATURE_FLAGS };
  for (const id of FEATURE_IDS) {
    if (typeof rawFeatures[id] === "boolean") {
      features[id] = rawFeatures[id];
    }
  }
  return {
    features,
    navigateAfterFork: typeof input.navigateAfterFork === "boolean" ? input.navigateAfterFork : DEFAULT_SETTINGS.navigateAfterFork,
    showHoverCutLine: typeof input.showHoverCutLine === "boolean" ? input.showHoverCutLine : DEFAULT_SETTINGS.showHoverCutLine,
    language: normalizeLanguage(input.language)
  };
}
function mergeSettings(current, patch) {
  if (!isPlainRecord(patch)) return normalizeSettings(current);
  const nextFeatures = isPlainRecord(patch.features) ? { ...current.features, ...patch.features } : { ...current.features };
  return normalizeSettings({
    ...current,
    ...patch,
    features: nextFeatures
  });
}

// src/daemon/store.ts
function isSafeId(id) {
  return isSafeConversationId(id);
}
function isSafeFileId(id) {
  return isSafeConversationId(id);
}
function normalizeStringArray(raw, maxItems = 2e3) {
  if (!Array.isArray(raw)) return [];
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const item of raw) {
    if (!isSafeId(item)) continue;
    const clean = item.trim();
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}
function normalizeLineage(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, val] of Object.entries(raw)) {
    if (!isSafeId(key) || !val || typeof val !== "object") continue;
    const edge = val;
    if (!isSafeId(edge.parentId)) continue;
    const childId = key.trim();
    const parentId = edge.parentId.trim();
    if (childId === parentId) continue;
    out[childId] = {
      childId,
      parentId,
      forkTurnIndex: typeof edge.forkTurnIndex === "number" && edge.forkTurnIndex > 0 ? Math.floor(edge.forkTurnIndex) : 1,
      ...typeof edge.forkStepIndex === "number" && edge.forkStepIndex >= 0 ? { forkStepIndex: Math.floor(edge.forkStepIndex) } : {},
      ...typeof edge.ordinal === "number" && edge.ordinal > 0 ? { ordinal: Math.floor(edge.ordinal) } : {},
      createdAt: typeof edge.createdAt === "number" && Number.isFinite(edge.createdAt) ? edge.createdAt : 0
    };
  }
  return out;
}
function normalizeBookmarks(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [cid, list] of Object.entries(raw)) {
    if (!isSafeId(cid) || !Array.isArray(list)) continue;
    const cleanList = [];
    const seenTurns = /* @__PURE__ */ new Set();
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const b = item;
      const turnIndex = typeof b.turnIndex === "number" ? Math.floor(b.turnIndex) : 0;
      if (turnIndex < 1 || seenTurns.has(turnIndex)) continue;
      seenTurns.add(turnIndex);
      cleanList.push({
        id: isSafeId(b.id) ? b.id.trim() : `${cid}:${turnIndex}`,
        conversationId: cid.trim(),
        turnIndex,
        label: typeof b.label === "string" ? b.label.trim().slice(0, 80) : `Turn #${turnIndex}`,
        excerpt: typeof b.excerpt === "string" ? b.excerpt.trim().slice(0, 140) : "",
        createdAt: typeof b.createdAt === "number" && Number.isFinite(b.createdAt) ? b.createdAt : 0
      });
    }
    if (cleanList.length > 0) {
      cleanList.sort((a, b) => a.turnIndex - b.turnIndex);
      out[cid.trim()] = cleanList;
    }
  }
  return out;
}
function createEmptyState() {
  return {
    version: 1,
    lineage: {},
    detachedIds: [],
    collapsedIds: [],
    bookmarks: {},
    settings: normalizeSettings(DEFAULT_SETTINGS)
  };
}
function normalizePersistedState(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptyState();
  }
  const obj = raw;
  return {
    version: 1,
    lineage: normalizeLineage(obj.lineage),
    detachedIds: normalizeStringArray(obj.detachedIds),
    collapsedIds: normalizeStringArray(obj.collapsedIds),
    bookmarks: normalizeBookmarks(obj.bookmarks),
    settings: normalizeSettings(obj.settings)
  };
}
var ThreadKitStore = class {
  dataDir;
  stateFile;
  state;
  hydrationCache = null;
  constructor(dataDir) {
    this.dataDir = path3.resolve(dataDir);
    this.stateFile = path3.join(this.dataDir, "state.json");
    this.state = this.loadFromDisk();
  }
  invalidateHydrationCache() {
    this.hydrationCache = null;
  }
  loadFromDisk() {
    try {
      if (!fs3.existsSync(this.stateFile)) return createEmptyState();
      const parsed = JSON.parse(fs3.readFileSync(this.stateFile, "utf8"));
      return normalizePersistedState(parsed);
    } catch {
      return createEmptyState();
    }
  }
  saveToDisk() {
    this.invalidateHydrationCache();
    writeJsonAtomicSync(this.stateFile, this.state);
  }
  getState() {
    return this.state;
  }
  getClientState() {
    const childIds = Object.keys(this.state.lineage);
    const now = Date.now();
    let hydratedIds;
    let pendingHydrationIds;
    if (this.hydrationCache && this.hydrationCache.lineageCount === childIds.length && now - this.hydrationCache.at < 2e3) {
      hydratedIds = this.hydrationCache.hydratedIds;
      pendingHydrationIds = this.hydrationCache.pendingHydrationIds;
    } else {
      hydratedIds = [];
      pendingHydrationIds = [];
      for (const childId of childIds) {
        if (!isSafeFileId(childId)) continue;
        if (this.isHydrated(childId)) {
          hydratedIds.push(childId);
        } else if (fs3.existsSync(path3.join(this.dataDir, "pending-hydration", `${childId}.json`))) {
          pendingHydrationIds.push(childId);
        }
      }
      this.hydrationCache = {
        at: now,
        lineageCount: childIds.length,
        hydratedIds,
        pendingHydrationIds
      };
    }
    return {
      lineage: this.state.lineage,
      detachedIds: this.state.detachedIds,
      collapsedIds: this.state.collapsedIds,
      bookmarks: this.state.bookmarks,
      hydratedIds,
      pendingHydrationIds,
      settings: this.state.settings
    };
  }
  /** 启动时清理旧版废弃的 `history-snapshots/` 残留目录，释放磁盘空间。 */
  cleanupLegacySnapshots() {
    const legacyDir = path3.join(this.dataDir, "history-snapshots");
    try {
      if (fs3.existsSync(legacyDir)) {
        fs3.rmSync(legacyDir, { recursive: true, force: true });
      }
    } catch {
    }
  }
  getSettings() {
    return this.state.settings;
  }
  updateSettings(patch) {
    const nextSettings = mergeSettings(this.state.settings, patch);
    this.state = {
      ...this.state,
      settings: nextSettings
    };
    this.saveToDisk();
    return nextSettings;
  }
  countDirectChildren(parentId) {
    let count = 0;
    for (const edge of Object.values(this.state.lineage)) {
      if (edge.parentId === parentId) count += 1;
    }
    return count;
  }
  getNextBranchOrdinal(parentId) {
    let count = 0;
    let maxOrdinal = 0;
    for (const edge of Object.values(this.state.lineage)) {
      if (edge.parentId !== parentId) continue;
      count += 1;
      if (typeof edge.ordinal === "number" && edge.ordinal > maxOrdinal) {
        maxOrdinal = edge.ordinal;
      }
    }
    return Math.max(count, maxOrdinal) + 1;
  }
  recordLineage(edge) {
    if (!isSafeId(edge.childId) || !isSafeId(edge.parentId) || edge.childId === edge.parentId) return;
    const nextLineage = { ...this.state.lineage, [edge.childId]: edge };
    const nextDetached = this.state.detachedIds.filter((id) => id !== edge.childId);
    const nextCollapsed = this.state.collapsedIds.filter((id) => id !== edge.parentId);
    this.state = {
      ...this.state,
      lineage: nextLineage,
      detachedIds: nextDetached,
      collapsedIds: nextCollapsed
    };
    this.saveToDisk();
  }
  detachConversation(conversationId) {
    if (!isSafeId(conversationId)) return;
    const nextLineage = { ...this.state.lineage };
    delete nextLineage[conversationId];
    const detachedSet = new Set(this.state.detachedIds);
    detachedSet.add(conversationId);
    this.state = {
      ...this.state,
      lineage: nextLineage,
      detachedIds: [...detachedSet]
    };
    this.saveToDisk();
  }
  getTrackedConversationIds() {
    const ids = /* @__PURE__ */ new Set();
    for (const [cid, edge] of Object.entries(this.state.lineage)) {
      ids.add(cid);
      ids.add(edge.parentId);
    }
    for (const id of this.state.detachedIds) ids.add(id);
    for (const id of this.state.collapsedIds) ids.add(id);
    for (const cid of Object.keys(this.state.bookmarks)) ids.add(cid);
    return [...ids];
  }
  removeConversations(conversationIds) {
    const removed = new Set(conversationIds.filter((id) => isSafeId(id)));
    if (removed.size === 0) return;
    const resolveSurvivingParent = (startParentId) => {
      let cursor = startParentId;
      const visited = /* @__PURE__ */ new Set();
      while (cursor && !visited.has(cursor)) {
        visited.add(cursor);
        if (!removed.has(cursor)) return cursor;
        cursor = this.state.lineage[cursor]?.parentId;
      }
      return null;
    };
    const nextLineage = {};
    const orphanedChildIds = [];
    for (const [cid, edge] of Object.entries(this.state.lineage)) {
      if (removed.has(cid)) continue;
      if (removed.has(edge.parentId)) {
        const survivingParent = resolveSurvivingParent(edge.parentId);
        if (survivingParent && survivingParent !== cid) {
          nextLineage[cid] = {
            ...edge,
            parentId: survivingParent
          };
        } else {
          orphanedChildIds.push(cid);
        }
        continue;
      }
      nextLineage[cid] = edge;
    }
    const nextBookmarks = {};
    for (const [cid, list] of Object.entries(this.state.bookmarks)) {
      if (!removed.has(cid)) nextBookmarks[cid] = list;
    }
    const nextDetachedSet = new Set(this.state.detachedIds.filter((id) => !removed.has(id)));
    for (const oid of orphanedChildIds) {
      nextDetachedSet.add(oid);
    }
    this.state = {
      ...this.state,
      lineage: nextLineage,
      detachedIds: [...nextDetachedSet],
      collapsedIds: this.state.collapsedIds.filter((id) => !removed.has(id)),
      bookmarks: nextBookmarks
    };
    this.saveToDisk();
    for (const id of removed) {
      if (!isSafeFileId(id)) continue;
      for (const rel of [
        path3.join("pending-hydration", `${id}.json`),
        path3.join("pending-hydration", `${id}.claim.json`),
        path3.join("pending-hydration", `${id}.lock`),
        path3.join("hydrated", `${id}.done`),
        path3.join("history-snapshots", `${id}.json`)
      ]) {
        try {
          fs3.rmSync(path3.join(this.dataDir, rel), { force: true });
        } catch {
        }
      }
    }
  }
  /**
   * 合并来自官方 `ConversationService` `tags` 的分支血缘边（仅补全缺失边，尊重用户已脱离的 `detachedIds`）。
   */
  reconcileHostLineage(edges) {
    if (edges.length === 0) return 0;
    const detached = new Set(this.state.detachedIds);
    let added = 0;
    const nextLineage = { ...this.state.lineage };
    for (const edge of edges) {
      if (!isSafeId(edge.childId) || !isSafeId(edge.parentId)) continue;
      const cid = edge.childId.trim();
      const pid = edge.parentId.trim();
      if (cid === pid || detached.has(cid) || nextLineage[cid]) continue;
      nextLineage[cid] = {
        childId: cid,
        parentId: pid,
        forkTurnIndex: Math.max(1, Math.floor(edge.forkTurnIndex || 1)),
        ...typeof edge.ordinal === "number" && edge.ordinal > 0 ? { ordinal: Math.floor(edge.ordinal) } : {},
        createdAt: Number.isFinite(edge.createdAt) && edge.createdAt > 0 ? edge.createdAt : Date.now()
      };
      added += 1;
    }
    if (added > 0) {
      this.state = {
        ...this.state,
        lineage: nextLineage
      };
      this.saveToDisk();
    }
    return added;
  }
  toggleCollapsed(conversationId, explicitCollapsed) {
    if (!isSafeId(conversationId)) return false;
    const set = new Set(this.state.collapsedIds);
    const nextCollapsed = typeof explicitCollapsed === "boolean" ? explicitCollapsed : !set.has(conversationId);
    if (nextCollapsed) set.add(conversationId);
    else set.delete(conversationId);
    this.state = {
      ...this.state,
      collapsedIds: [...set]
    };
    this.saveToDisk();
    return nextCollapsed;
  }
  setCollapseAll(parentIds, collapsed) {
    const set = new Set(this.state.collapsedIds);
    for (const id of parentIds) {
      if (!isSafeId(id)) continue;
      if (collapsed) set.add(id);
      else set.delete(id);
    }
    this.state = {
      ...this.state,
      collapsedIds: [...set]
    };
    this.saveToDisk();
  }
  toggleBookmark(input) {
    if (!isSafeId(input.conversationId) || input.turnIndex < 1) {
      return { added: false };
    }
    const cid = input.conversationId.trim();
    const turnIndex = Math.floor(input.turnIndex);
    const current = [...this.state.bookmarks[cid] ?? []];
    const existingIdx = current.findIndex((b) => b.turnIndex === turnIndex);
    if (existingIdx >= 0 && (!input.label || !input.label.trim())) {
      current.splice(existingIdx, 1);
      const nextBookmarks = { ...this.state.bookmarks };
      if (current.length > 0) nextBookmarks[cid] = current;
      else delete nextBookmarks[cid];
      this.state = { ...this.state, bookmarks: nextBookmarks };
      this.saveToDisk();
      return { added: false };
    }
    const cleanLabel = typeof input.label === "string" && input.label.trim() ? input.label.trim().slice(0, 80) : `Turn #${turnIndex}`;
    const cleanExcerpt = typeof input.excerpt === "string" ? input.excerpt.replace(/\s+/g, " ").trim().slice(0, 140) : "";
    const bookmark = {
      id: existingIdx >= 0 ? current[existingIdx].id : crypto2.randomUUID(),
      conversationId: cid,
      turnIndex,
      label: cleanLabel,
      excerpt: cleanExcerpt,
      createdAt: input.now ?? Date.now()
    };
    if (existingIdx >= 0) current[existingIdx] = bookmark;
    else current.push(bookmark);
    current.sort((a, b) => a.turnIndex - b.turnIndex);
    this.state = {
      ...this.state,
      bookmarks: {
        ...this.state.bookmarks,
        [cid]: current
      }
    };
    this.saveToDisk();
    return { added: true, bookmark };
  }
  isHydrated(conversationId) {
    if (!isSafeFileId(conversationId)) return false;
    const donePath = path3.join(this.dataDir, "hydrated", `${conversationId.trim()}.done`);
    return fs3.existsSync(donePath);
  }
  readPendingHydration(conversationId) {
    if (!isSafeFileId(conversationId)) return null;
    const filePath = path3.join(this.dataDir, "pending-hydration", `${conversationId.trim()}.json`);
    try {
      if (!fs3.existsSync(filePath)) return null;
      const parsed = JSON.parse(fs3.readFileSync(filePath, "utf8"));
      if (typeof parsed?.systemMessage !== "string" || !parsed.systemMessage.trim()) return null;
      return {
        conversationId: conversationId.trim(),
        sourceConversationId: String(parsed.sourceConversationId || ""),
        sourceTitle: String(parsed.sourceTitle || "Untitled"),
        forkTurnIndex: typeof parsed.forkTurnIndex === "number" ? parsed.forkTurnIndex : 1,
        systemMessage: parsed.systemMessage,
        createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0
      };
    } catch {
      return null;
    }
  }
  writePendingHydration(payload) {
    if (!isSafeFileId(payload.conversationId)) {
      throw new Error(`Invalid conversationId for pending hydration: ${payload.conversationId}`);
    }
    const filePath = path3.join(this.dataDir, "pending-hydration", `${payload.conversationId}.json`);
    writeJsonAtomicSync(filePath, payload);
    this.invalidateHydrationCache();
    return filePath;
  }
};

// src/daemon/main.ts
var BINDING_NAME = "__agyThreadKitCall";
var POLL_INTERVAL_MS = 2500;
var PRUNE_INTERVAL_MS = 12e4;
var SELF_UPGRADE_GRACE_MS = 1e4;
var REJECTED_TARGET_COOLDOWN_MS = 15e3;
function isMainContextAllowed(entry, executionContextId) {
  if (typeof executionContextId !== "number") return false;
  if (entry.verifiedMainContextIds.has(executionContextId)) return true;
  if (!entry.mainFrameId) return false;
  return entry.defaultContextFrameById.get(executionContextId) === entry.mainFrameId;
}
async function verifyMainContext(entry, executionContextId, reqId) {
  if (isMainContextAllowed(entry, executionContextId)) return true;
  if (typeof executionContextId !== "number" || entry.conn.isClosed()) return false;
  const tree = await entry.conn.send("Page.getFrameTree", {}, 3e3).catch(() => null);
  if (tree?.frameTree?.frame?.id) {
    entry.mainFrameId = tree.frameTree.frame.id;
    if (isMainContextAllowed(entry, executionContextId)) {
      return true;
    }
  }
  const knownFrameId = entry.allContextFrameById.get(executionContextId);
  if (knownFrameId && entry.mainFrameId && knownFrameId !== entry.mainFrameId) {
    return false;
  }
  if (!reqId) return false;
  const confirmed = await entry.conn.evaluate(
    `Boolean(window.__agyThreadKitHasPendingRpc?.(${serializeForEval(reqId)}))`,
    3e3
  ).catch(() => false);
  if (confirmed === true) {
    entry.verifiedMainContextIds.add(executionContextId);
    return true;
  }
  return false;
}
function resolveUiBundlePath() {
  const pluginRoot = process.env.PLUGIN_ROOT?.trim();
  const selfDir = path4.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    pluginRoot ? path4.join(pluginRoot, "scripts", "ui-bundle.js") : "",
    path4.join(selfDir, "ui-bundle.js"),
    path4.resolve(selfDir, "..", "scripts", "ui-bundle.js"),
    path4.resolve(selfDir, "..", "..", "scripts", "ui-bundle.js")
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs4.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}
function readUiBundleWithSig() {
  const bundlePath = resolveUiBundlePath();
  const stat = fs4.statSync(bundlePath);
  const sig = `${bundlePath}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
  return { code: fs4.readFileSync(bundlePath, "utf8"), sig };
}
function getFileSigSafe(filePath) {
  try {
    if (!filePath) return "";
    const stat = fs4.statSync(filePath);
    return `${filePath}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
  } catch {
    return "";
  }
}
function getUiBundleSigSafe() {
  try {
    return getFileSigSafe(resolveUiBundlePath());
  } catch {
    return "";
  }
}
function serializeForEval(value) {
  return JSON.stringify(value).replace(/[<>/\u2028\u2029]/g, (c) => {
    return `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}
function buildInjectPayload(uiBundleCode, initialState) {
  return `${uiBundleCode}
;window.__agyThreadKit?.setInitialState?.(${serializeForEval(initialState)});window.__agyThreadKit?.sync?.();`;
}
function enqueueNewDocumentScriptRefresh(entry, scriptSource) {
  const next = entry.refreshChain.catch(() => {
  }).then(async () => {
    if (!scriptSource || entry.conn.isClosed()) return;
    const prevId = entry.newDocScriptId;
    const added = await entry.conn.send("Page.addScriptToEvaluateOnNewDocument", {
      source: scriptSource
    }).catch(() => null);
    if (added?.identifier) {
      entry.newDocScriptId = added.identifier;
      if (prevId && prevId !== added.identifier) {
        await entry.conn.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: prevId }).catch(() => {
        });
      }
    }
  });
  entry.refreshChain = next;
  return next;
}
function pruneAttachedEntries(attached, allLivePageIds) {
  const removed = [];
  for (const [id, entry] of attached.entries()) {
    const closed = entry.conn.isClosed();
    const gone = allLivePageIds !== null && !allLivePageIds.has(id);
    if (closed || gone) {
      attached.delete(id);
      if (!closed) {
        entry.conn.close();
      }
      removed.push(id);
    }
  }
  return removed;
}
var ThreadKitDaemon = class {
  store;
  forkService;
  router;
  configPath;
  pluginDirName;
  attached = /* @__PURE__ */ new Map();
  rejectedTargetCooldown = /* @__PURE__ */ new Map();
  api;
  selfScriptPath;
  selfScriptSig;
  startedAt = Date.now();
  uiBundleCode = "";
  uiBundleSig = "";
  pollTimer = null;
  ticking = false;
  syncingHost = false;
  stopped = false;
  lastLogStatus = "";
  lastPruneAt = 0;
  constructor() {
    const dataDir = resolveDaemonDataDir();
    const appDataDir = resolveAppDataDir();
    const appDataDirs = resolveCandidateAppDataDirs();
    this.configPath = resolveGlobalConfigPath();
    this.pluginDirName = resolvePluginDirName();
    this.selfScriptPath = fileURLToPath(import.meta.url);
    this.selfScriptSig = getFileSigSafe(this.selfScriptPath);
    this.store = new ThreadKitStore(dataDir);
    this.store.cleanupLegacySnapshots();
    this.api = new ConversationServiceClient();
    this.forkService = new ForkService({ store: this.store, api: this.api, appDataDir, appDataDirs });
    this.router = createRpcRouter({
      store: this.store,
      forkService: this.forkService,
      onStateChanged: (nextState, originId) => {
        void this.broadcastState(nextState, originId ?? null);
      }
    });
  }
  logOnce(key, message) {
    if (this.lastLogStatus === key) return;
    this.lastLogStatus = key;
    console.log(`[thread-kit] ${message}`);
  }
  async broadcastState(state, excludeTargetId = null) {
    const expr = `window.__agyThreadKit?.applyState?.(${serializeForEval(state)});`;
    for (const [tid, entry] of this.attached.entries()) {
      if (excludeTargetId && tid === excludeTargetId) continue;
      await entry.conn.evaluate(expr).catch(() => {
      });
    }
  }
  async attachPage(targetId, wsUrl, options = {}) {
    if (this.attached.has(targetId) || this.stopped) return false;
    const conn = await CdpConnection.connect(wsUrl);
    const entry = {
      targetId,
      conn,
      mainFrameId: null,
      defaultContextFrameById: /* @__PURE__ */ new Map(),
      allContextFrameById: /* @__PURE__ */ new Map(),
      verifiedMainContextIds: /* @__PURE__ */ new Set(),
      newDocScriptId: null,
      refreshChain: Promise.resolve()
    };
    if (options.requireDomVerify) {
      const isHostDom = await conn.evaluate(
        `Boolean(document.querySelector('[data-testid="conversation-list-sidebar"], [data-testid="conversation-view"], [data-testid="agent-input-box"]') || /\\bantigravity\\b/i.test(document.title || ""))`,
        2500
      ).catch(() => false);
      if (!isHostDom) {
        conn.close();
        this.rejectedTargetCooldown.set(targetId, {
          url: options.targetUrl || "",
          until: Date.now() + REJECTED_TARGET_COOLDOWN_MS
        });
        return false;
      }
    }
    this.rejectedTargetCooldown.delete(targetId);
    this.attached.set(targetId, entry);
    conn.onClose = (reason) => {
      if (this.attached.delete(targetId)) {
        console.log(`[thread-kit] detached page ${targetId} (${reason})`);
      }
    };
    conn.on("Page.frameNavigated", (params) => {
      const frame = params.frame;
      if (frame?.id && !frame.parentId) {
        entry.mainFrameId = frame.id;
      }
    });
    conn.on("Runtime.executionContextCreated", (params) => {
      const ctx = params.context;
      if (typeof ctx?.id === "number" && typeof ctx.auxData?.frameId === "string" && ctx.auxData.frameId) {
        entry.allContextFrameById.set(ctx.id, ctx.auxData.frameId);
        if (ctx.auxData.isDefault === true || ctx.auxData.type === "default") {
          entry.defaultContextFrameById.set(ctx.id, ctx.auxData.frameId);
        }
      }
    });
    conn.on("Runtime.executionContextDestroyed", (params) => {
      if (typeof params.executionContextId === "number") {
        entry.defaultContextFrameById.delete(params.executionContextId);
        entry.allContextFrameById.delete(params.executionContextId);
        entry.verifiedMainContextIds.delete(params.executionContextId);
      }
    });
    conn.on("Runtime.executionContextsCleared", () => {
      entry.defaultContextFrameById.clear();
      entry.allContextFrameById.clear();
      entry.verifiedMainContextIds.clear();
    });
    conn.on("Runtime.bindingCalled", (params) => {
      if (params.name !== BINDING_NAME) return;
      const payload = typeof params.payload === "string" ? params.payload : "";
      let reqId = "";
      try {
        const parsed = JSON.parse(payload);
        if (typeof parsed?.id === "string") reqId = parsed.id;
      } catch {
      }
      void (async () => {
        const allowed = await verifyMainContext(entry, params.executionContextId, reqId);
        if (!allowed) {
          console.warn(
            `[thread-kit] rejected RPC from non-main contextId=${String(params.executionContextId)} (mainFrameId=${String(entry.mainFrameId)})`
          );
          return;
        }
        const { id, response } = await this.router.handleRawPayload(payload, targetId);
        const expr = `window.__agyThreadKitResolveRpc?.(${serializeForEval(id)}, ${serializeForEval(response)});`;
        await conn.evaluate(expr).catch((err) => {
          console.error(
            "[thread-kit] failed to deliver RPC response:",
            err instanceof Error ? err.message : String(err)
          );
        });
      })().catch((err) => {
        console.error(
          "[thread-kit] unhandled RPC error:",
          err instanceof Error ? err.message : String(err)
        );
      });
    });
    try {
      await conn.send("Page.enable");
      const tree = await conn.send("Page.getFrameTree");
      if (!tree?.frameTree?.frame?.id) {
        throw new Error("Unable to resolve main frameId");
      }
      entry.mainFrameId = tree.frameTree.frame.id;
      await conn.send("Runtime.enable");
      await conn.send("Runtime.addBinding", { name: BINDING_NAME });
      const scriptSource = buildInjectPayload(this.uiBundleCode, this.store.getClientState());
      await enqueueNewDocumentScriptRefresh(entry, scriptSource);
      await conn.evaluate(scriptSource).catch((err) => {
        console.error(
          `[thread-kit] initial UI inject error (${targetId}):`,
          err instanceof Error ? err.message : String(err)
        );
      });
      return true;
    } catch (err) {
      this.attached.delete(targetId);
      conn.close();
      throw err;
    }
  }
  async teardownPage(entry) {
    try {
      await entry.refreshChain.catch(() => {
      });
      if (entry.newDocScriptId) {
        await entry.conn.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: entry.newDocScriptId }).catch(() => {
        });
      }
      await entry.conn.evaluate("window.__agyThreadKit?.destroy?.();").catch(() => {
      });
    } finally {
      entry.conn.close();
      this.attached.delete(entry.targetId);
    }
  }
  async teardownAll() {
    const entries = [...this.attached.values()];
    await Promise.all(entries.map((e) => this.teardownPage(e)));
  }
  triggerBackgroundHostSync() {
    if (this.syncingHost || this.stopped || !this.api.isConfigured()) return;
    this.syncingHost = true;
    void (async () => {
      try {
        const { added, liveIds } = await this.forkService.syncLineageWithLiveIds().catch(() => ({ added: 0, liveIds: /* @__PURE__ */ new Set() }));
        const pruned = await this.forkService.pruneDeletedConversations(liveIds).catch(() => []);
        if ((added > 0 || pruned.length > 0) && !this.stopped) {
          await this.broadcastState(this.store.getClientState());
        }
      } finally {
        this.syncingHost = false;
      }
    })();
  }
  async tick() {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      if (this.selfScriptSig && Date.now() - this.startedAt >= SELF_UPGRADE_GRACE_MS && isDaemonMainEntry(process.argv[1])) {
        const latestDaemonSig = getFileSigSafe(this.selfScriptPath);
        if (latestDaemonSig && latestDaemonSig !== this.selfScriptSig) {
          console.log(
            "[thread-kit] daemon.mjs updated on disk; detaching UI and exiting (code 1) for sidecar restart"
          );
          await this.stop();
          process.exit(1);
        }
      }
      if (!isPluginEnabledInConfig(this.configPath, this.pluginDirName)) {
        this.logOnce("disabled", "plugin disabled in config.json; detaching injected UI");
        await this.teardownAll();
        return;
      }
      const latestSig = getUiBundleSigSafe();
      const bundleChanged = Boolean(this.uiBundleCode && latestSig && latestSig !== this.uiBundleSig);
      if (!this.uiBundleCode || bundleChanged) {
        const loaded = readUiBundleWithSig();
        this.uiBundleCode = loaded.code;
        this.uiBundleSig = loaded.sig;
        if (bundleChanged && this.attached.size > 0) {
          const state = this.store.getClientState();
          const scriptSource = buildInjectPayload(this.uiBundleCode, state);
          for (const entry of this.attached.values()) {
            await enqueueNewDocumentScriptRefresh(entry, scriptSource);
            await entry.conn.evaluate(scriptSource).catch(() => {
            });
          }
          console.log("[thread-kit] hot-reloaded updated ui-bundle.js into attached page(s)");
        }
      }
      const found = discoverDevToolsPort();
      if (!found) {
        this.logOnce("no-cdp", "waiting for Antigravity DevToolsActivePort...");
        return;
      }
      const allPages = await listPageTargets(found.port);
      const allLiveIds = allPages ? new Set(allPages.map((p) => p.id)) : null;
      const detachedIds = pruneAttachedEntries(this.attached, allLiveIds);
      if (detachedIds.length > 0) {
        console.log(`[thread-kit] pruned closed page target(s): ${detachedIds.join(", ")}`);
      }
      if (allPages) {
        const now2 = Date.now();
        for (const id of [...this.rejectedTargetCooldown.keys()]) {
          if (!allLiveIds?.has(id)) this.rejectedTargetCooldown.delete(id);
        }
        for (const page of allPages) {
          const pageId = page.id;
          const pageUrl = page.url || "";
          const wsUrl = page.webSocketDebuggerUrl;
          if (this.attached.has(pageId) || !wsUrl) continue;
          const directEligible = Boolean(isEligibleTarget(page));
          const candidateEligible = !directEligible && isCandidateLocalhostTarget(page);
          if (!directEligible && !candidateEligible) continue;
          if (candidateEligible) {
            const cd = this.rejectedTargetCooldown.get(pageId);
            if (cd && cd.url === pageUrl && now2 < cd.until) {
              continue;
            }
          }
          await this.attachPage(pageId, wsUrl, {
            requireDomVerify: candidateEligible,
            targetUrl: pageUrl
          }).catch((err) => {
            console.error(
              `[thread-kit] attachPage(${pageId}) failed:`,
              err instanceof Error ? err.message : String(err)
            );
          });
        }
      }
      if (this.attached.size > 0) {
        this.logOnce(
          `attached:${found.port}:${this.attached.size}`,
          `attached ${this.attached.size} page(s) via CDP port ${found.port} (ConversationService ${this.api.isConfigured() ? "ready" : "env-missing"})`
        );
      } else if (allPages && allPages.length > 0) {
        this.logOnce(
          `no-eligible:${found.port}:${allPages.length}`,
          `CDP port ${found.port} ready (${allPages.length} page target(s)), waiting for Antigravity workbench page...`
        );
      }
      const now = Date.now();
      if (this.api.isConfigured() && now - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
        this.lastPruneAt = now;
        this.triggerBackgroundHostSync();
      }
    } finally {
      this.ticking = false;
    }
  }
  start() {
    void this.tick();
    this.pollTimer = setInterval(() => {
      void this.tick();
    }, POLL_INTERVAL_MS);
  }
  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    await this.teardownAll();
  }
};
function isDaemonMainEntry(argv1) {
  if (!argv1) return false;
  return /[\\/](?:daemon|main)\.m?js$/i.test(argv1);
}
if (typeof process !== "undefined" && isDaemonMainEntry(process.argv[1])) {
  const daemon = new ThreadKitDaemon();
  const shutdown = () => {
    void daemon.stop().finally(() => {
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  daemon.start();
}
export {
  ThreadKitDaemon,
  enqueueNewDocumentScriptRefresh,
  isDaemonMainEntry,
  isMainContextAllowed,
  pruneAttachedEntries,
  serializeForEval,
  verifyMainContext
};
