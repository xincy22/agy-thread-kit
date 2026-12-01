// src/daemon/main.ts
import fs4 from "node:fs";
import path4 from "node:path";
import { fileURLToPath } from "node:url";

// src/daemon/cdp-client.ts
function isEligibleTarget(target) {
  if (!target || target.type !== "page" || !target.webSocketDebuggerUrl) return false;
  const url = String(target.url ?? "").trim();
  const title = String(target.title ?? "").trim();
  if (!url) return false;
  const lowUrl = url.toLowerCase();
  if (lowUrl.startsWith("devtools://") || lowUrl.startsWith("data:") || lowUrl.startsWith("about:") || lowUrl.startsWith("chrome:") || lowUrl.startsWith("chrome-extension:") || lowUrl.startsWith("edge:") || lowUrl.startsWith("blob:") || lowUrl.startsWith("plugin:")) {
    return false;
  }
  if (/^(?:untitled|launchpad)$/i.test(title) || /\/launchpad(?:\.html)?(?:[?#]|$)/i.test(lowUrl)) {
    return false;
  }
  if (lowUrl.startsWith("vscode-file://") || lowUrl.startsWith("app://")) {
    return true;
  }
  if (lowUrl.startsWith("file://")) {
    return /workbench|antigravity/i.test(lowUrl) || /\bantigravity\b/i.test(title);
  }
  const m = /^(https?):\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/[^?#]*)?(?:[?#]|$)/i.exec(url);
  if (!m) return false;
  const pathname = (m[3] || "/").toLowerCase();
  if (/^\/(?:viewer|sandbox|stream|api)(?:\/|$)/.test(pathname)) return false;
  if (/\bantigravity\b/i.test(title)) return true;
  if (m[1].toLowerCase() === "https" && (!title || /^127\.0\.0\.1(?::\d+)?/.test(title))) return true;
  return false;
}
async function listEligiblePages(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(2e3)
  });
  if (!res.ok) return [];
  const targets = await res.json();
  return Array.isArray(targets) ? targets.filter(isEligibleTarget) : [];
}
var CdpConnection = class _CdpConnection {
  ws;
  nextId = 1;
  closed = false;
  pending = /* @__PURE__ */ new Map();
  listeners = /* @__PURE__ */ new Map();
  onClose = null;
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
          for (const cb of set) cb(msg.params ?? {});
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
    const markClosed = (reason) => {
      if (this.closed) return;
      this.closed = true;
      for (const call of this.pending.values()) {
        clearTimeout(call.timer);
        call.reject(new Error(reason));
      }
      this.pending.clear();
      this.onClose?.(reason);
    };
    ws.addEventListener("close", () => markClosed("CDP socket closed"));
    ws.addEventListener("error", () => markClosed("CDP socket error"));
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
    if (this.closed) return;
    this.closed = true;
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
  async listConversations(params = {}) {
    const res = await this.call("ListConversations", {
      pageSize: params.pageSize ?? 50,
      includeArchived: Boolean(params.includeArchived),
      ...params.projectId ? { projectId: params.projectId } : {}
    });
    return Array.isArray(res.conversations) ? res.conversations : [];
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
var DEFAULT_MAX_HYDRATION_CHARS = 32e3;
var MAX_SINGLE_TEXT_CHARS = 4e3;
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
function truncateText(text, limit) {
  const clean = text.trim();
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, Math.max(0, limit - 16))}
... [truncated]`;
}
function extractInheritedForkContext(jsonlText) {
  if (!jsonlText || typeof jsonlText !== "string") return void 0;
  for (const rawLine of jsonlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    const stepType = typeof step.type === "string" ? step.type : "";
    const content = typeof step.content === "string" ? step.content.trim() : "";
    if (!content) continue;
    if ((stepType === "SYSTEM_MESSAGE" || stepType === "GENERIC" || stepType === "") && content.includes('This conversation was forked from "')) {
      const innerMatch = /<SYSTEM_MESSAGE>\s*([\s\S]*)\s*<\/SYSTEM_MESSAGE>/i.exec(content);
      const clean = (innerMatch ? innerMatch[1] : content).trim();
      if (clean.startsWith('This conversation was forked from "')) {
        return clean;
      }
    }
  }
  return void 0;
}
function parseTranscriptTurns(jsonlText) {
  if (!jsonlText || typeof jsonlText !== "string") return [];
  const lines = jsonlText.split(/\r?\n/);
  const turns = [];
  let active = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    const stepIndex = typeof step.step_index === "number" ? step.step_index : -1;
    const stepType = typeof step.type === "string" ? step.type : "";
    const content = typeof step.content === "string" ? step.content : "";
    if (stepType === "USER_INPUT") {
      active = {
        turnIndex: turns.length + 1,
        userStepIndex: stepIndex >= 0 ? stepIndex : turns.length,
        assistantStepIndex: stepIndex >= 0 ? stepIndex : turns.length,
        userText: cleanUserContent(content),
        assistantParts: [],
        toolNames: /* @__PURE__ */ new Set(),
        createdAt: typeof step.created_at === "string" ? step.created_at : void 0
      };
      turns.push(active);
      continue;
    }
    if (!active) continue;
    if (stepType === "PLANNER_RESPONSE") {
      if (stepIndex >= 0) {
        active.assistantStepIndex = stepIndex;
      }
      if (Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          if (typeof tc?.name === "string" && tc.name.trim()) {
            active.toolNames.add(tc.name.trim());
          }
        }
      }
      const trimmed = content.trim();
      if (trimmed && active.assistantParts[active.assistantParts.length - 1] !== trimmed) {
        active.assistantParts.push(trimmed);
      }
    }
  }
  return turns.map((t) => ({
    turnIndex: t.turnIndex,
    userStepIndex: t.userStepIndex,
    assistantStepIndex: t.assistantStepIndex,
    userText: t.userText,
    assistantText: t.assistantParts.join("\n\n"),
    toolNames: [...t.toolNames],
    createdAt: t.createdAt
  }));
}
function sliceTurnsUpTo(turns, turnIndex) {
  if (turns.length === 0) return [];
  if (typeof turnIndex !== "number" || !Number.isFinite(turnIndex) || turnIndex <= 0) {
    return [...turns];
  }
  const clamped = Math.min(Math.floor(turnIndex), turns.length);
  return turns.slice(0, clamped);
}
function formatSingleTurnBlock(turn, perMsgLimit) {
  const parts = [`### Turn ${turn.turnIndex}`];
  if (turn.userText) {
    parts.push(`**User:**
${truncateText(turn.userText, perMsgLimit)}`);
  }
  if (turn.toolNames.length > 0) {
    parts.push(`_Tools used: ${turn.toolNames.slice(0, 12).join(", ")}_`);
  }
  if (turn.assistantText) {
    parts.push(`**Assistant:**
${truncateText(turn.assistantText, perMsgLimit)}`);
  }
  return parts.join("\n\n");
}
function buildForkHydrationPayload(targetConversationId, opts) {
  const maxChars = Math.max(2e3, opts.maxChars ?? DEFAULT_MAX_HYDRATION_CHARS);
  const sliced = sliceTurnsUpTo(opts.turns, opts.forkTurnIndex);
  const effectiveTurn = sliced.length > 0 ? sliced[sliced.length - 1].turnIndex : Math.max(1, opts.forkTurnIndex ?? 1);
  const safeTitle = (opts.sourceTitle || "Untitled").replace(/[\[\]\r\n]/g, " ").trim() || "Untitled";
  const header = [
    `This conversation was forked from "${safeTitle}" (conversationId: ${opts.sourceConversationId}) right after Turn #${effectiveTurn}.`,
    "Treat the inherited turns below as established prior conversation context, and continue seamlessly from the user\u2019s next message without re-running completed earlier steps unless asked."
  ].join(" ");
  const rawInherited = (opts.inheritedContext || "").trim();
  let ancestorSection = "";
  if (rawInherited) {
    const ancestorBudget = sliced.length === 0 ? Math.max(600, maxChars - header.length - 96) : Math.max(400, Math.floor((maxChars - header.length - 160) * 0.42));
    ancestorSection = `## Inherited Ancestor Context

${truncateText(rawInherited, ancestorBudget)}`;
  }
  const remainingMaxChars = Math.max(
    1e3,
    maxChars - (ancestorSection ? ancestorSection.length + 12 : 0)
  );
  let body = "";
  if (sliced.length === 0) {
    body = ancestorSection ? "" : "(No earlier transcript turns were available on disk; treat this as a clean branch.)";
  } else {
    const blocks = sliced.map((t) => formatSingleTurnBlock(t, MAX_SINGLE_TEXT_CHARS));
    const joined = blocks.join("\n\n---\n\n");
    if (joined.length + header.length + 128 <= remainingMaxChars) {
      body = joined;
    } else if (sliced.length > 2) {
      const bodyBudget = Math.max(600, remainingMaxChars - header.length - 120);
      const headBudget = Math.min(2400, Math.max(260, Math.floor(bodyBudget * 0.2)));
      const headPerMsg = Math.max(120, Math.floor((headBudget - 80) / 2));
      const headBlock = formatSingleTurnBlock(sliced[0], headPerMsg);
      const tailTurns = [];
      const tailBlocks = [];
      const sepLen = "\n\n---\n\n".length;
      const middleReserve = 120;
      let used = headBlock.length + middleReserve;
      for (let idx = sliced.length - 1; idx >= 1; idx--) {
        const candidate = formatSingleTurnBlock(sliced[idx], MAX_SINGLE_TEXT_CHARS);
        const addLen = candidate.length + (tailBlocks.length > 0 ? sepLen : 0);
        if (tailBlocks.length === 0) {
          if (used + addLen <= bodyBudget) {
            tailBlocks.unshift(candidate);
            tailTurns.unshift(sliced[idx]);
            used += addLen;
          } else {
            const avail = Math.max(240, bodyBudget - used);
            const tailPerMsg = Math.max(120, Math.floor((avail - 80) / 2));
            const trimmedTail = formatSingleTurnBlock(sliced[idx], tailPerMsg);
            tailBlocks.unshift(trimmedTail);
            tailTurns.unshift(sliced[idx]);
            used += trimmedTail.length;
            break;
          }
        } else if (used + addLen <= bodyBudget) {
          tailBlocks.unshift(candidate);
          tailTurns.unshift(sliced[idx]);
          used += addLen;
        } else {
          break;
        }
      }
      const omitted = sliced.length - 1 - tailTurns.length;
      if (omitted > 0) {
        const middleSummary = `

---

_[${omitted} earlier middle turn(s) abbreviated to fit fork context budget]_

---

`;
        body = `${headBlock}${middleSummary}${tailBlocks.join("\n\n---\n\n")}`;
        if (body.length > bodyBudget) {
          const tightLimit = Math.max(120, Math.floor((bodyBudget - middleSummary.length - 160) / 4));
          body = `${formatSingleTurnBlock(sliced[0], tightLimit)}${middleSummary}${formatSingleTurnBlock(sliced[sliced.length - 1], tightLimit)}`;
        }
      } else {
        body = [headBlock, ...tailBlocks].join("\n\n---\n\n");
      }
    } else {
      const bodyBudget = Math.max(600, remainingMaxChars - header.length - 64);
      const perMsg = Math.max(140, Math.floor((bodyBudget - 120) / Math.max(1, sliced.length * 2)));
      body = sliced.map((t) => formatSingleTurnBlock(t, perMsg)).join("\n\n---\n\n");
    }
  }
  const sections = [header, ancestorSection, body].filter(Boolean);
  const systemMessage = sections.join("\n\n---\n\n");
  const userMarkdown = `> **\u2442 Forked from** [${safeTitle}](conversation://${opts.sourceConversationId}) \xB7 Turn #${effectiveTurn}`;
  return {
    conversationId: targetConversationId,
    sourceConversationId: opts.sourceConversationId,
    sourceTitle: safeTitle,
    forkTurnIndex: effectiveTurn,
    systemMessage,
    userMarkdown,
    createdAt: opts.now ?? Date.now()
  };
}
function parseHydrationSystemMessageTurns(systemMessage, sourceConversationId, sourceTitle) {
  if (!systemMessage || typeof systemMessage !== "string") return [];
  const turns = [];
  const turnHeaderRe = /^### Turn (\d+)\s*$/gm;
  const matches = [];
  let m;
  while ((m = turnHeaderRe.exec(systemMessage)) !== null) {
    matches.push({
      turnIndex: Math.max(1, Number(m[1]) || 1),
      headerStart: m.index,
      bodyStart: m.index + m[0].length
    });
  }
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].bodyStart;
    const end = i + 1 < matches.length ? matches[i + 1].headerStart : systemMessage.length;
    let block = systemMessage.slice(start, end).trim();
    block = block.replace(/(?:\r?\n)+---(?:\r?\n[\s\S]*)?$/, "").trim();
    if (!block) continue;
    let userText = "";
    let assistantText = "";
    let toolNames = [];
    const assistantMarker = "\n**Assistant:**\n";
    const assistantStart = block.startsWith("**Assistant:**\n") ? 0 : block.indexOf(assistantMarker);
    let beforeAssistant = block;
    if (assistantStart >= 0) {
      beforeAssistant = block.slice(0, assistantStart).trim();
      assistantText = block.slice(assistantStart + (assistantStart === 0 ? "**Assistant:**\n".length : assistantMarker.length)).trim();
    }
    const toolsRe = /(?:^|\n)_Tools used:\s*([^\n]+)_/;
    const toolsMatch = toolsRe.exec(beforeAssistant);
    if (toolsMatch) {
      toolNames = toolsMatch[1].split(",").map((s) => s.trim()).filter(Boolean);
      beforeAssistant = beforeAssistant.replace(toolsRe, "").trim();
    }
    if (beforeAssistant.startsWith("**User:**\n")) {
      userText = beforeAssistant.slice("**User:**\n".length).trim();
    } else if (beforeAssistant.startsWith("**User:**")) {
      userText = beforeAssistant.slice("**User:**".length).trim();
    }
    if (userText || assistantText || toolNames.length > 0) {
      turns.push({
        sourceConversationId,
        sourceTitle,
        turnIndex: matches[i].turnIndex,
        userText,
        assistantText,
        toolNames
      });
    }
  }
  return turns;
}
function normalizeMatchKey(raw) {
  if (!raw || typeof raw !== "string") return "";
  const unwrappedLinks = raw.replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, "$1");
  return unwrappedLinks.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
}
function extractHeadTailKey(raw, sliceLen = 72) {
  const fullKey = normalizeMatchKey(raw);
  return {
    fullKey,
    head: fullKey.slice(0, sliceLen),
    tail: fullKey.length > sliceLen ? fullKey.slice(-sliceLen) : fullKey
  };
}
function parseTranscriptTurnsMeta(conversationId, jsonlText) {
  if (!jsonlText || typeof jsonlText !== "string") {
    return { conversationId, totalTurns: 0, turns: [] };
  }
  const acc = [];
  let active = null;
  for (const rawLine of jsonlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    const stepIndex = typeof step.step_index === "number" ? step.step_index : -1;
    const stepType = typeof step.type === "string" ? step.type : "";
    const content = typeof step.content === "string" ? step.content : "";
    if (stepType === "USER_INPUT") {
      active = {
        turnIndex: acc.length + 1,
        userStepIndex: stepIndex >= 0 ? stepIndex : acc.length,
        assistantStepIndex: stepIndex >= 0 ? stepIndex : acc.length,
        userText: cleanUserContent(content),
        assistantParts: []
      };
      acc.push(active);
      continue;
    }
    if (!active) continue;
    if (stepType === "PLANNER_RESPONSE") {
      if (stepIndex >= 0) active.assistantStepIndex = stepIndex;
      const trimmed = content.trim();
      if (trimmed && active.assistantParts[active.assistantParts.length - 1] !== trimmed) {
        active.assistantParts.push(trimmed);
      }
    }
  }
  const turns = acc.map((t) => {
    const joined = t.assistantParts.join("\n\n");
    const fullHT = extractHeadTailKey(joined);
    const userHT = extractHeadTailKey(t.userText);
    const stepHeads = [];
    const stepTails = [];
    for (const part of t.assistantParts) {
      const ht = extractHeadTailKey(part);
      if (ht.head && !stepHeads.includes(ht.head)) stepHeads.push(ht.head);
      if (ht.tail && !stepTails.includes(ht.tail)) stepTails.push(ht.tail);
    }
    return {
      turnIndex: t.turnIndex,
      userStepIndex: t.userStepIndex,
      assistantStepIndex: t.assistantStepIndex,
      userKey: userHT.head,
      assistantHead: fullHT.head,
      assistantTail: fullHT.tail,
      stepHeads,
      stepTails
    };
  });
  return {
    conversationId,
    totalTurns: turns.length,
    turns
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
  for (const turn of meta.turns) {
    const score = scoreProbeAgainstTurn(probe, turn);
    if (score > bestScore || score === bestScore && score >= 80 && bestTurn !== void 0 && turn.turnIndex > bestTurn) {
      bestScore = score;
      bestTurn = turn.turnIndex;
    }
  }
  return bestScore >= 80 && bestTurn !== void 0 ? bestTurn : turnIndexHint;
}

// src/daemon/fork-service.ts
var TRANSCRIPT_CACHE_MAX = 16;
function resolveTranscriptFile(appDataDirs, conversationId) {
  const fileNames = ["transcript_full.jsonl", "transcript.jsonl"];
  for (const baseDir of appDataDirs) {
    const logsDir = path.join(baseDir, "brain", conversationId, ".system_generated", "logs");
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
var ForkService = class {
  store;
  api;
  appDataDirs;
  titleCache = /* @__PURE__ */ new Map();
  transcriptCache = /* @__PURE__ */ new Map();
  constructor(options) {
    this.store = options.store;
    this.api = options.api;
    const rawDirs = options.appDataDirs && options.appDataDirs.length > 0 ? options.appDataDirs : [options.appDataDir];
    this.appDataDirs = [...new Set(rawDirs.filter(Boolean).map((d) => path.resolve(d)))];
  }
  loadTranscriptBundle(conversationId) {
    const found = resolveTranscriptFile(this.appDataDirs, conversationId);
    if (!found) {
      this.transcriptCache.delete(conversationId);
      return {
        sig: "",
        raw: "",
        turns: [],
        meta: { conversationId, totalTurns: 0, turns: [] }
      };
    }
    const cached = this.transcriptCache.get(conversationId);
    if (cached && cached.sig === found.sig) {
      return cached;
    }
    let raw = "";
    try {
      raw = fs.readFileSync(found.filePath, "utf8");
    } catch {
      raw = "";
    }
    const bundle = {
      sig: found.sig,
      raw,
      turns: parseTranscriptTurns(raw),
      meta: parseTranscriptTurnsMeta(conversationId, raw)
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
      this.titleCache.set(conversationId, cleanHint);
      return cleanHint;
    }
    const cached = this.titleCache.get(conversationId);
    if (cached) return cached;
    if (this.api.isConfigured()) {
      try {
        const record = await this.api.getConversation(conversationId);
        const resolved = record?.annotations?.title?.trim() || record?.state?.summary?.trim();
        if (resolved) {
          this.titleCache.set(conversationId, resolved);
          return resolved;
        }
      } catch {
      }
    }
    return cleanHint || "Untitled";
  }
  resolveInheritedContext(sourceId, rawTranscript, depth = 0, visited = /* @__PURE__ */ new Set()) {
    if (depth > 3 || visited.has(sourceId)) return void 0;
    visited.add(sourceId);
    const pending = this.store.readPendingHydration(sourceId);
    if (pending?.systemMessage?.trim()) {
      return pending.systemMessage.trim();
    }
    const fromTranscript = extractInheritedForkContext(rawTranscript);
    if (fromTranscript) return fromTranscript;
    const edge = this.store.getState().lineage[sourceId];
    if (!edge?.parentId || visited.has(edge.parentId)) return void 0;
    const parentBundle = this.loadTranscriptBundle(edge.parentId);
    const grandparentCtx = this.resolveInheritedContext(edge.parentId, parentBundle.raw, depth + 1, visited);
    if (parentBundle.turns.length === 0 && !grandparentCtx) return void 0;
    const reconstructed = buildForkHydrationPayload(sourceId, {
      sourceConversationId: edge.parentId,
      sourceTitle: edge.parentId,
      turns: parentBundle.turns,
      forkTurnIndex: edge.forkTurnIndex,
      inheritedContext: grandparentCtx,
      maxChars: 12e3
    });
    return reconstructed.systemMessage;
  }
  async forkAtTurn(params) {
    const sourceId = params.sourceConversationId?.trim();
    if (!sourceId) {
      throw new Error("sourceConversationId is required");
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
    const inheritedContext = this.resolveInheritedContext(sourceId, sourceBundle.raw);
    const sliced = sliceTurnsUpTo(turns, resolvedTurnHint);
    const effectiveTurn = sliced.length > 0 ? sliced[sliced.length - 1].turnIndex : Math.max(1, Math.floor(resolvedTurnHint ?? 1));
    const forkStepIndex = sliced.length > 0 ? sliced[sliced.length - 1].assistantStepIndex : void 0;
    const ordinal = this.store.getNextBranchOrdinal(sourceId);
    const title = params.customTitle?.trim() ? params.customTitle.trim().slice(0, 120) : buildDefaultBranchTitle(sourceTitle, ordinal, this.store.getSettings().language);
    const created = await this.api.createConversation({
      projectId,
      environmentId,
      title,
      tags: ["thread-kit:fork", `fork-parent:${sourceId}`, `fork-turn:${effectiveTurn}`]
    });
    const hydration = buildForkHydrationPayload(created.id, {
      sourceConversationId: sourceId,
      sourceTitle,
      turns,
      forkTurnIndex: effectiveTurn,
      inheritedContext
    });
    this.titleCache.set(sourceId, sourceTitle);
    this.titleCache.set(created.id, title);
    const ancestorHistory = await this.getInheritedHistory(sourceId).catch(() => null);
    const snapshotTurns = [
      ...ancestorHistory?.turns ?? [],
      ...sliced.map((t) => ({
        sourceConversationId: sourceId,
        sourceTitle,
        turnIndex: t.turnIndex,
        userText: t.userText,
        assistantText: t.assistantText,
        toolNames: [...t.toolNames],
        ...t.createdAt ? { createdAt: t.createdAt } : {}
      }))
    ];
    this.store.writePendingHydration(hydration);
    try {
      this.store.writeHistorySnapshot({
        conversationId: created.id,
        parentId: sourceId,
        parentTitle: sourceTitle,
        forkTurnIndex: effectiveTurn,
        hydrated: false,
        turns: snapshotTurns
      });
    } catch {
    }
    this.store.recordLineage({
      childId: created.id,
      parentId: sourceId,
      forkTurnIndex: effectiveTurn,
      ...typeof forkStepIndex === "number" ? { forkStepIndex } : {},
      ordinal,
      createdAt: Date.now()
    });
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
    if (!cid) return { conversationId: "", totalTurns: 0, turns: [] };
    return this.loadTranscriptBundle(cid).meta;
  }
  /**
   * 按祖先链从根到父的时间顺序收集某条分支继承的历史对话轮次，供对话区可视化回放。
   */
  async getInheritedHistory(conversationId) {
    const cid = conversationId?.trim();
    if (!cid) return null;
    const state = this.store.getState();
    if (state.detachedIds.includes(cid)) return null;
    const directEdge = state.lineage[cid];
    if (!directEdge) return null;
    const chain = [];
    const visited = /* @__PURE__ */ new Set([cid]);
    let cursor = directEdge;
    while (cursor && chain.length < 8) {
      chain.push(cursor);
      if (visited.has(cursor.parentId)) break;
      visited.add(cursor.parentId);
      if (state.detachedIds.includes(cursor.parentId)) break;
      cursor = state.lineage[cursor.parentId];
    }
    chain.reverse();
    const pendingDirect = this.store.readPendingHydration(cid);
    const directSnapshot = this.store.readHistorySnapshot(cid);
    const hydrated = this.store.isHydrated(cid) || !pendingDirect;
    const collected = [];
    let directParentTitle = "Untitled";
    for (const edge of chain) {
      const edgePending = edge.childId === cid ? pendingDirect : this.store.readPendingHydration(edge.childId);
      const edgeSnapshot = edge.childId === cid ? directSnapshot : this.store.readHistorySnapshot(edge.childId);
      const titleHint = edgePending?.sourceTitle || (edgeSnapshot?.parentId === edge.parentId ? edgeSnapshot.parentTitle : void 0);
      const segTitle = await this.resolveConversationTitle(edge.parentId, titleHint);
      if (edge.childId === cid) {
        directParentTitle = segTitle;
      }
      const segBundle = this.loadTranscriptBundle(edge.parentId);
      const sliced = sliceTurnsUpTo(segBundle.turns, edge.forkTurnIndex);
      if (sliced.length > 0) {
        for (const t of sliced) {
          collected.push({
            sourceConversationId: edge.parentId,
            sourceTitle: segTitle,
            turnIndex: t.turnIndex,
            userText: t.userText,
            assistantText: t.assistantText,
            toolNames: [...t.toolNames],
            ...t.createdAt ? { createdAt: t.createdAt } : {}
          });
        }
        continue;
      }
      const snapMatched = (edgeSnapshot?.turns ?? []).filter(
        (t) => t.sourceConversationId === edge.parentId
      );
      if (snapMatched.length > 0) {
        collected.push(...snapMatched);
      } else if (collected.length === 0 && edgePending?.systemMessage) {
        collected.push(
          ...parseHydrationSystemMessageTurns(edgePending.systemMessage, edge.parentId, segTitle)
        );
      }
    }
    const finalTurns = collected.length > 0 ? collected : [...directSnapshot?.turns ?? []];
    return {
      conversationId: cid,
      parentId: directEdge.parentId,
      parentTitle: directParentTitle,
      forkTurnIndex: directEdge.forkTurnIndex,
      hydrated,
      turns: finalTurns
    };
  }
  async renameConversation(conversationId, title) {
    const cleanId = conversationId?.trim();
    const cleanTitle = title?.trim();
    if (!cleanId || !cleanTitle) {
      throw new Error("conversationId and non-empty title are required");
    }
    await this.api.updateConversation(cleanId, { title: cleanTitle.slice(0, 120) });
    return this.store.getClientState();
  }
  detachBranch(conversationId) {
    this.store.detachConversation(conversationId);
    return this.store.getClientState();
  }
  async archiveBranches(conversationIds, mode = "archive") {
    const processedIds = [];
    const failedIds = [];
    const seen = /* @__PURE__ */ new Set();
    for (const rawId of conversationIds) {
      const id = rawId?.trim();
      if (!id || seen.has(id)) continue;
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
    if (processedIds.length > 0) {
      this.store.removeConversations(processedIds);
    }
    return {
      processedIds,
      failedIds,
      state: this.store.getClientState()
    };
  }
  /**
   * 通过官方 GetConversation 核验本地跟踪的会话 ID，仅对明确返回 HTTP 404 的已删会话清理幽灵状态。
   */
  async pruneDeletedConversations() {
    if (!this.api.isConfigured()) return [];
    const tracked = this.store.getTrackedConversationIds();
    if (tracked.length === 0) return [];
    const missingIds = [];
    for (const id of tracked) {
      try {
        await this.api.getConversation(id);
      } catch (err) {
        if (err instanceof ConversationServiceError && err.status === 404) {
          missingIds.push(id);
        }
      }
    }
    if (missingIds.length > 0) {
      this.store.removeConversations(missingIds);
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
function canonicalPluginDataDir(homeDir = os.homedir()) {
  return path2.join(homeDir, ".gemini", "config", "plugin-data", PLUGIN_DIR_NAME);
}
function resolveDaemonDataDir(env = process.env, homeDir = os.homedir()) {
  const explicit = env.THREAD_KIT_DATA_DIR?.trim() || env.PLUGIN_DATA?.trim();
  return explicit ? path2.resolve(explicit) : canonicalPluginDataDir(homeDir);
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
function isPluginEnabledInConfig(configPath, pluginDirName = PLUGIN_DIR_NAME) {
  try {
    if (!fs2.existsSync(configPath)) return true;
    const parsed = JSON.parse(fs2.readFileSync(configPath, "utf8"));
    const entry = parsed?.plugins?.[pluginDirName];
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
      try {
        fs2.rmSync(resolved, { force: true });
      } catch {
      }
      fs2.renameSync(tmpPath, resolved);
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
function asNumber(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : void 0;
}
function asBoolean(v) {
  return typeof v === "boolean" ? v : void 0;
}
function asStringArray(v) {
  return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim() !== "") : [];
}
function createRpcRouter(deps) {
  const { store, forkService, onStateChanged } = deps;
  async function dispatch(action, params = {}) {
    try {
      let mutatesState = false;
      let data;
      switch (action) {
        case "getState": {
          data = store.getClientState();
          break;
        }
        case "getInheritedHistory": {
          data = await forkService.getInheritedHistory(asString(params.conversationId));
          break;
        }
        case "getConversationTurnsMeta": {
          data = forkService.getConversationTurnsMeta(asString(params.conversationId));
          break;
        }
        case "forkAtTurn": {
          const result = await forkService.forkAtTurn({
            sourceConversationId: asString(params.sourceConversationId),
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
          const cid = asString(params.conversationId);
          const collapsed = store.toggleCollapsed(cid, asBoolean(params.collapsed));
          data = { conversationId: cid, collapsed };
          mutatesState = true;
          break;
        }
        case "setCollapseAll": {
          const parentIds = asStringArray(params.parentIds);
          const collapsed = Boolean(params.collapsed);
          store.setCollapseAll(parentIds, collapsed);
          data = { parentIds, collapsed };
          mutatesState = true;
          break;
        }
        case "renameConversation": {
          await forkService.renameConversation(asString(params.conversationId), asString(params.title));
          data = { conversationId: asString(params.conversationId), title: asString(params.title) };
          mutatesState = true;
          break;
        }
        case "detachBranch": {
          forkService.detachBranch(asString(params.conversationId));
          data = { conversationId: asString(params.conversationId) };
          mutatesState = true;
          break;
        }
        case "archiveBranches": {
          const mode = params.mode === "delete" ? "delete" : "archive";
          data = await forkService.archiveBranches(asStringArray(params.conversationIds), mode);
          mutatesState = true;
          break;
        }
        case "toggleBookmark": {
          data = store.toggleBookmark({
            conversationId: asString(params.conversationId),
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
        onStateChanged?.(nextState);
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
  async function handleRawPayload(rawPayload) {
    let req;
    try {
      req = JSON.parse(rawPayload);
    } catch {
      return { id: "", response: { ok: false, error: "Invalid JSON RPC payload" } };
    }
    const id = typeof req.id === "string" ? req.id : "";
    const action = req.action;
    const params = req.params && typeof req.params === "object" ? req.params : {};
    const response = await dispatch(action, params);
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
  "breadcrumbBar",
  "turnBookmarks",
  "treeBulkActions",
  "branchHistory"
]);
var DEFAULT_FEATURE_FLAGS = Object.freeze({
  turnFork: true,
  sidebarTree: true,
  breadcrumbBar: true,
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
var FORBIDDEN_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
function isSafeId(id) {
  return typeof id === "string" && id.trim().length > 0 && id.length <= 160 && !FORBIDDEN_KEYS.has(id);
}
function isSafeFileId(id) {
  return typeof id === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(id.trim()) && !id.includes("..");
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
  constructor(dataDir) {
    this.dataDir = path3.resolve(dataDir);
    this.stateFile = path3.join(this.dataDir, "state.json");
    this.state = this.loadFromDisk();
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
    writeJsonAtomicSync(this.stateFile, this.state);
  }
  getState() {
    return this.state;
  }
  getClientState() {
    return {
      lineage: this.state.lineage,
      detachedIds: this.state.detachedIds,
      collapsedIds: this.state.collapsedIds,
      bookmarks: this.state.bookmarks,
      settings: this.state.settings
    };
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
    for (const [cid, edge] of Object.entries(this.state.lineage)) {
      if (removed.has(cid)) continue;
      if (removed.has(edge.parentId)) {
        const survivingParent = resolveSurvivingParent(edge.parentId);
        if (survivingParent && survivingParent !== cid) {
          nextLineage[cid] = {
            ...edge,
            parentId: survivingParent
          };
        }
        continue;
      }
      nextLineage[cid] = edge;
    }
    const nextBookmarks = {};
    for (const [cid, list] of Object.entries(this.state.bookmarks)) {
      if (!removed.has(cid)) nextBookmarks[cid] = list;
    }
    this.state = {
      ...this.state,
      lineage: nextLineage,
      detachedIds: this.state.detachedIds.filter((id) => !removed.has(id)),
      collapsedIds: this.state.collapsedIds.filter((id) => !removed.has(id)),
      bookmarks: nextBookmarks
    };
    this.saveToDisk();
    for (const id of removed) {
      if (!isSafeFileId(id)) continue;
      for (const rel of [
        path3.join("pending-hydration", `${id}.json`),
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
        userMarkdown: typeof parsed.userMarkdown === "string" ? parsed.userMarkdown : "",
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
    return filePath;
  }
  readHistorySnapshot(conversationId) {
    if (!isSafeFileId(conversationId)) return null;
    const filePath = path3.join(this.dataDir, "history-snapshots", `${conversationId.trim()}.json`);
    try {
      if (!fs3.existsSync(filePath)) return null;
      const raw = JSON.parse(fs3.readFileSync(filePath, "utf8"));
      if (!raw || typeof raw !== "object" || !Array.isArray(raw.turns)) return null;
      const turns = [];
      for (const item of raw.turns) {
        if (!item || typeof item !== "object") continue;
        const t = item;
        turns.push({
          sourceConversationId: typeof t.sourceConversationId === "string" ? t.sourceConversationId : "",
          sourceTitle: typeof t.sourceTitle === "string" ? t.sourceTitle : "Untitled",
          turnIndex: typeof t.turnIndex === "number" && t.turnIndex > 0 ? Math.floor(t.turnIndex) : turns.length + 1,
          userText: typeof t.userText === "string" ? t.userText : "",
          assistantText: typeof t.assistantText === "string" ? t.assistantText : "",
          toolNames: Array.isArray(t.toolNames) ? t.toolNames.filter((x) => typeof x === "string" && x.trim() !== "") : [],
          ...typeof t.createdAt === "string" ? { createdAt: t.createdAt } : {}
        });
      }
      return {
        conversationId: conversationId.trim(),
        parentId: typeof raw.parentId === "string" ? raw.parentId : "",
        parentTitle: typeof raw.parentTitle === "string" ? raw.parentTitle : "Untitled",
        forkTurnIndex: typeof raw.forkTurnIndex === "number" && raw.forkTurnIndex > 0 ? Math.floor(raw.forkTurnIndex) : 1,
        hydrated: Boolean(raw.hydrated),
        turns
      };
    } catch {
      return null;
    }
  }
  writeHistorySnapshot(payload) {
    if (!isSafeFileId(payload.conversationId)) {
      throw new Error(`Invalid conversationId for history snapshot: ${payload.conversationId}`);
    }
    const filePath = path3.join(this.dataDir, "history-snapshots", `${payload.conversationId}.json`);
    writeJsonAtomicSync(filePath, payload);
    return filePath;
  }
};

// src/daemon/main.ts
var BINDING_NAME = "__agyThreadKitCall";
var POLL_INTERVAL_MS = 2500;
var PRUNE_INTERVAL_MS = 3e4;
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
function getUiBundleSigSafe() {
  try {
    const bundlePath = resolveUiBundlePath();
    const stat = fs4.statSync(bundlePath);
    return `${bundlePath}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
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
var ThreadKitDaemon = class {
  store;
  forkService;
  router;
  configPath;
  attached = /* @__PURE__ */ new Map();
  api;
  uiBundleCode = "";
  uiBundleSig = "";
  pollTimer = null;
  ticking = false;
  stopped = false;
  lastLogStatus = "";
  lastPruneAt = 0;
  constructor() {
    const dataDir = resolveDaemonDataDir();
    const appDataDir = resolveAppDataDir();
    const appDataDirs = resolveCandidateAppDataDirs();
    this.configPath = resolveGlobalConfigPath();
    this.store = new ThreadKitStore(dataDir);
    this.api = new ConversationServiceClient();
    this.forkService = new ForkService({ store: this.store, api: this.api, appDataDir, appDataDirs });
    this.router = createRpcRouter({
      store: this.store,
      forkService: this.forkService,
      onStateChanged: (nextState) => {
        void this.broadcastState(nextState);
      }
    });
  }
  logOnce(key, message) {
    if (this.lastLogStatus === key) return;
    this.lastLogStatus = key;
    console.log(`[thread-kit] ${message}`);
  }
  async refreshNewDocumentScript(entry, state) {
    if (!this.uiBundleCode || entry.conn.isClosed()) return;
    const prevId = entry.newDocScriptId;
    const scriptSource = buildInjectPayload(this.uiBundleCode, state);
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
  }
  async broadcastState(state) {
    const expr = `window.__agyThreadKit?.applyState?.(${serializeForEval(state)});`;
    for (const entry of this.attached.values()) {
      await entry.conn.evaluate(expr).catch(() => {
      });
      await this.refreshNewDocumentScript(entry, state);
    }
  }
  async attachPage(targetId, wsUrl) {
    if (this.attached.has(targetId) || this.stopped) return;
    const conn = await CdpConnection.connect(wsUrl);
    const entry = {
      targetId,
      conn,
      mainFrameId: null,
      mainContextIds: /* @__PURE__ */ new Set(),
      newDocScriptId: null
    };
    this.attached.set(targetId, entry);
    conn.onClose = () => {
      this.attached.delete(targetId);
    };
    conn.on("Runtime.executionContextCreated", (params) => {
      const ctx = params.context;
      if (typeof ctx?.id === "number" && ctx.auxData?.isDefault && (!entry.mainFrameId || ctx.auxData.frameId === entry.mainFrameId)) {
        entry.mainContextIds.add(ctx.id);
      }
    });
    conn.on("Runtime.executionContextDestroyed", (params) => {
      if (typeof params.executionContextId === "number") {
        entry.mainContextIds.delete(params.executionContextId);
      }
    });
    conn.on("Runtime.executionContextsCleared", () => {
      entry.mainContextIds.clear();
    });
    conn.on("Runtime.bindingCalled", (params) => {
      if (params.name !== BINDING_NAME) return;
      const ctxId = typeof params.executionContextId === "number" ? params.executionContextId : -1;
      if (entry.mainContextIds.size > 0 && !entry.mainContextIds.has(ctxId)) {
        return;
      }
      const payload = typeof params.payload === "string" ? params.payload : "";
      void this.router.handleRawPayload(payload).then(({ id, response }) => {
        const expr = `window.__agyThreadKitResolveRpc?.(${serializeForEval(id)}, ${serializeForEval(response)});`;
        return conn.evaluate(expr).catch(() => {
        });
      });
    });
    try {
      await conn.send("Page.enable");
      try {
        const tree = await conn.send("Page.getFrameTree");
        if (tree?.frameTree?.frame?.id) {
          entry.mainFrameId = tree.frameTree.frame.id;
        }
      } catch {
      }
      await conn.send("Runtime.enable");
      await conn.send("Runtime.addBinding", { name: BINDING_NAME });
      const scriptSource = buildInjectPayload(this.uiBundleCode, this.store.getClientState());
      const added = await conn.send("Page.addScriptToEvaluateOnNewDocument", {
        source: scriptSource
      }).catch(() => null);
      entry.newDocScriptId = added?.identifier ?? null;
      await conn.evaluate(scriptSource).catch(() => {
      });
    } catch (err) {
      this.attached.delete(targetId);
      conn.close();
      throw err;
    }
  }
  async teardownPage(entry) {
    try {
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
  async tick() {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      if (!isPluginEnabledInConfig(this.configPath, PLUGIN_DIR_NAME)) {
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
            await this.refreshNewDocumentScript(entry, state);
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
      const pages = await listEligiblePages(found.port).catch(() => []);
      const liveIds = new Set(pages.map((p) => p.id));
      for (const [id, entry] of this.attached.entries()) {
        if (!liveIds.has(id) || entry.conn.isClosed()) {
          this.attached.delete(id);
          entry.conn.close();
        }
      }
      for (const page of pages) {
        if (!this.attached.has(page.id) && page.webSocketDebuggerUrl) {
          await this.attachPage(page.id, page.webSocketDebuggerUrl).catch((err) => {
            console.error(
              `[thread-kit] attachPage(${page.id}) failed:`,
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
      }
      const now = Date.now();
      if (this.api.isConfigured() && now - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
        this.lastPruneAt = now;
        const pruned = await this.forkService.pruneDeletedConversations().catch(() => []);
        if (pruned.length > 0) {
          await this.broadcastState(this.store.getClientState());
        }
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
  isDaemonMainEntry
};
