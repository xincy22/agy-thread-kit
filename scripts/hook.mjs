// src/hook/main.ts
import fs2 from "node:fs";
import path2 from "node:path";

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

// src/core/types.ts
var FORBIDDEN_ID_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
function isSafeConversationId(id) {
  if (typeof id !== "string") return false;
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (FORBIDDEN_ID_KEYS.has(trimmed) || trimmed.includes("..")) return false;
  return /^[A-Za-z0-9._-]+$/.test(trimmed);
}

// src/daemon/platform.ts
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
var PLUGIN_DIR_NAME = "thread-kit";
function resolvePluginDirName(env = process.env) {
  const root = env.PLUGIN_ROOT?.trim();
  if (root) {
    const base = path.basename(path.resolve(root));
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
    const resolved = path.resolve(trimmed);
    const key = isWin ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}
function canonicalPluginDataDir(homeDir = os.homedir(), pluginDirName = PLUGIN_DIR_NAME) {
  return path.join(homeDir, ".gemini", "config", "plugin-data", pluginDirName);
}
function resolveCandidateDataDirs(env = process.env, homeDir = os.homedir()) {
  const dirName = resolvePluginDirName(env);
  const dirNames = dirName === PLUGIN_DIR_NAME ? [dirName] : [dirName, PLUGIN_DIR_NAME];
  const appDirs = resolveCandidateAppDataDirs(env, homeDir);
  const out = [env.THREAD_KIT_DATA_DIR, env.PLUGIN_DATA];
  for (const name of dirNames) {
    out.push(canonicalPluginDataDir(homeDir, name));
    for (const base of appDirs) {
      out.push(path.join(base, "plugin_data", name));
      out.push(path.join(base, "sidecar_data", name, "daemon", "data"));
    }
  }
  return dedupePaths(out);
}
function resolveCandidateAppDataDirs(env = process.env, homeDir = os.homedir()) {
  return dedupePaths([
    env.ANTIGRAVITY_APP_DATA_DIR,
    path.join(homeDir, ".gemini", "antigravity"),
    path.join(homeDir, ".gemini", "antigravity-ide"),
    path.join(homeDir, ".gemini", "antigravity-cli")
  ]);
}
function writeFileAtomicSync(filePath, content) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 384 });
    try {
      fs.renameSync(tmpPath, resolved);
    } catch {
      fs.copyFileSync(tmpPath, resolved);
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
    }
  }
}

// src/hook/main.ts
var STALE_DONE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1e3;
var STALE_LOCK_MAX_AGE_MS = 15 * 1e3;
var STALE_CLAIM_MAX_AGE_MS = 24 * 60 * 60 * 1e3;
function resolveHookEvent(cliArg, payloadEvent) {
  const raw = (payloadEvent ?? cliArg ?? "").trim().toLowerCase();
  if (raw === "sessionstart" || raw === "session-start") return "SessionStart";
  if (raw === "preinvocation" || raw === "pre-invocation") return "PreInvocation";
  return void 0;
}
function pruneStaleMarkers(dataDir, now) {
  const hydratedDir = path2.join(dataDir, "hydrated");
  try {
    if (fs2.existsSync(hydratedDir)) {
      for (const entry of fs2.readdirSync(hydratedDir)) {
        const full = path2.join(hydratedDir, entry);
        try {
          const stat = fs2.statSync(full);
          if (stat.isFile() && now - stat.mtimeMs > STALE_DONE_MAX_AGE_MS) {
            fs2.rmSync(full, { force: true });
          }
        } catch {
        }
      }
    }
  } catch {
  }
  const pendingDir = path2.join(dataDir, "pending-hydration");
  try {
    if (fs2.existsSync(pendingDir)) {
      for (const entry of fs2.readdirSync(pendingDir)) {
        if (!entry.endsWith(".lock") && !entry.endsWith(".claim.json")) continue;
        const full = path2.join(pendingDir, entry);
        try {
          const stat = fs2.statSync(full);
          const limit = entry.endsWith(".lock") ? STALE_LOCK_MAX_AGE_MS : STALE_CLAIM_MAX_AGE_MS;
          if (stat.isFile() && now - stat.mtimeMs > limit) {
            fs2.rmSync(full, { force: true });
          }
        } catch {
        }
      }
    }
  } catch {
  }
}
function sleepSyncMs(ms) {
  try {
    const arr = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(arr, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
    }
  }
}
function acquireFileLock(lockPath, now) {
  fs2.mkdirSync(path2.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = fs2.openSync(lockPath, "wx", 384);
      try {
        fs2.writeSync(fd, `${process.pid}:${now}
`);
      } finally {
        fs2.closeSync(fd);
      }
      return true;
    } catch (err) {
      const code = err?.code;
      if (code !== "EEXIST") return false;
      try {
        const stat = fs2.statSync(lockPath);
        if (now - stat.mtimeMs > STALE_LOCK_MAX_AGE_MS) {
          fs2.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (attempt < 4) {
        sleepSyncMs(15 * (attempt + 1));
        continue;
      }
      return false;
    }
  }
  return false;
}
function releaseFileLock(lockPath) {
  try {
    fs2.rmSync(lockPath, { force: true });
  } catch {
  }
}
function readClaim(claimPath) {
  try {
    if (!fs2.existsSync(claimPath)) return null;
    const parsed = JSON.parse(fs2.readFileSync(claimPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}
function cleanupPendingAcrossDirs(conversationId, candidateDirs) {
  for (const d of candidateDirs) {
    for (const rel of [
      path2.join("pending-hydration", `${conversationId}.json`),
      path2.join("pending-hydration", `${conversationId}.claim.json`)
    ]) {
      try {
        fs2.rmSync(path2.join(d, rel), { force: true });
      } catch {
      }
    }
  }
}
function transcriptAlreadyContainsForkContext(conversationId, expectedSourceId, explicitTranscriptPath, allowDefaultAppScan = true, expectedEndMarker) {
  const candidates = [];
  if (explicitTranscriptPath && explicitTranscriptPath.trim()) {
    const resolved = path2.resolve(explicitTranscriptPath.trim());
    if (path2.basename(resolved) === "transcript.jsonl") {
      candidates.push(path2.join(path2.dirname(resolved), "transcript_full.jsonl"));
    }
    candidates.push(resolved);
  }
  if (allowDefaultAppScan) {
    for (const base of resolveCandidateAppDataDirs()) {
      const logsDir = path2.join(base, "brain", conversationId, ".system_generated", "logs");
      candidates.push(path2.join(logsDir, "transcript_full.jsonl"));
      candidates.push(path2.join(logsDir, "transcript.jsonl"));
    }
  }
  const cleanSourceId = expectedSourceId.trim();
  let incomplete = false;
  for (const filePath of candidates) {
    try {
      if (!fs2.existsSync(filePath)) continue;
      const text = fs2.readFileSync(filePath, "utf8");
      if (!text.includes(FORK_CONTEXT_MARKER)) continue;
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        let step;
        try {
          step = JSON.parse(line);
        } catch {
          continue;
        }
        if (step?.type !== "SYSTEM_MESSAGE") continue;
        const content = typeof step.content === "string" ? step.content : "";
        if (!content.includes(FORK_CONTEXT_MARKER)) continue;
        if (cleanSourceId && !content.includes(cleanSourceId)) continue;
        if (isHostTruncatedContent(content, step.truncated_fields) || expectedEndMarker && !content.includes(expectedEndMarker)) {
          incomplete = true;
          continue;
        }
        return { confirmed: true, incomplete: false };
      }
    } catch {
    }
  }
  return { confirmed: false, incomplete };
}
function findPendingFile(conversationId, candidateDirs) {
  for (const dir of candidateDirs) {
    const pendingPath = path2.join(dir, "pending-hydration", `${conversationId}.json`);
    if (fs2.existsSync(pendingPath)) {
      return { dir, pendingPath };
    }
  }
  return null;
}
function tryConsumePendingHydration(event, conversationId, candidateDirs, now, explicitTranscriptPath, allowDefaultAppScan = true) {
  const found = findPendingFile(conversationId, candidateDirs);
  if (!found) return null;
  const { dir, pendingPath } = found;
  const lockPath = path2.join(dir, "pending-hydration", `${conversationId}.lock`);
  const claimPath = path2.join(dir, "pending-hydration", `${conversationId}.claim.json`);
  const donePath = path2.join(dir, "hydrated", `${conversationId}.done`);
  if (!acquireFileLock(lockPath, now)) {
    return null;
  }
  try {
    for (const d of candidateDirs) {
      if (fs2.existsSync(path2.join(d, "hydrated", `${conversationId}.done`))) {
        cleanupPendingAcrossDirs(conversationId, candidateDirs);
        return null;
      }
    }
    if (!fs2.existsSync(pendingPath)) return null;
    const raw = JSON.parse(fs2.readFileSync(pendingPath, "utf8"));
    if (typeof raw?.systemMessage !== "string" || !raw.systemMessage.trim()) {
      cleanupPendingAcrossDirs(conversationId, candidateDirs);
      return null;
    }
    const sourceConversationId = String(raw.sourceConversationId || "");
    const expectedEndMarker = raw.systemMessage.includes(FORK_CONTEXT_END_MARKER) ? FORK_CONTEXT_END_MARKER : void 0;
    const delivery = transcriptAlreadyContainsForkContext(
      conversationId,
      sourceConversationId,
      explicitTranscriptPath,
      allowDefaultAppScan,
      expectedEndMarker
    );
    if (delivery.confirmed) {
      writeFileAtomicSync(donePath, `${new Date(now).toISOString()}
`);
      cleanupPendingAcrossDirs(conversationId, candidateDirs);
      return null;
    }
    const claim = readClaim(claimPath);
    if (event === "SessionStart") {
      if (claim?.triedSessionStart || claim?.triedPreInvocation) return null;
      writeFileAtomicSync(
        claimPath,
        `${JSON.stringify({ triedSessionStart: true, triedPreInvocation: false, at: now })}
`
      );
    } else {
      if (claim?.triedPreInvocation) return null;
      if (expectedEndMarker || delivery.incomplete) {
        writeFileAtomicSync(
          claimPath,
          `${JSON.stringify({ triedSessionStart: claim?.triedSessionStart, triedPreInvocation: true, at: now })}
`
        );
      } else {
        writeFileAtomicSync(donePath, `${new Date(now).toISOString()}
`);
        cleanupPendingAcrossDirs(conversationId, candidateDirs);
      }
    }
    return {
      conversationId,
      sourceConversationId,
      sourceTitle: String(raw.sourceTitle || "Untitled"),
      forkTurnIndex: typeof raw.forkTurnIndex === "number" ? raw.forkTurnIndex : 1,
      systemMessage: raw.systemMessage,
      createdAt: typeof raw.createdAt === "number" ? raw.createdAt : now
    };
  } catch {
    return null;
  } finally {
    releaseFileLock(lockPath);
  }
}
function handleHookEvent(event, payload, options = {}) {
  if (!event) return {};
  const rawConvId = payload.conversationId ?? payload.conversation_id;
  if (!isSafeConversationId(rawConvId)) return {};
  const conversationId = rawConvId.trim();
  const now = options.now ?? Date.now();
  const candidateDirs = options.dataDir ? [path2.resolve(options.dataDir)] : resolveCandidateDataDirs();
  if (event === "SessionStart") {
    for (const dir of candidateDirs) {
      pruneStaleMarkers(dir, now);
    }
  }
  const transcriptPath = payload.transcriptPath ?? payload.transcript_path;
  const pending = tryConsumePendingHydration(
    event,
    conversationId,
    candidateDirs,
    now,
    transcriptPath,
    !options.dataDir
  );
  if (!pending) return {};
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: abbreviateUtf8Bytes(pending.systemMessage, DEFAULT_MAX_HYDRATION_BYTES)
        }
      }
    ]
  };
}
function runCli() {
  try {
    const stdinText = fs2.readFileSync(0, "utf8").trim();
    const payload = stdinText ? JSON.parse(stdinText) : {};
    const event = resolveHookEvent(process.argv[2], payload.hookEventName);
    const output = handleHookEvent(event, payload);
    process.stdout.write(`${JSON.stringify(output)}
`);
  } catch {
    process.stdout.write("{}\n");
  }
}
if (typeof process !== "undefined" && process.argv[1] && /[\\/]hook\.m?js$/i.test(process.argv[1])) {
  runCli();
}
export {
  handleHookEvent,
  resolveHookEvent
};
