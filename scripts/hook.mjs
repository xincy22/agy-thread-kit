// src/hook/main.ts
import fs2 from "node:fs";
import path2 from "node:path";

// src/daemon/platform.ts
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
var PLUGIN_DIR_NAME = "thread-kit";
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
function canonicalPluginDataDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".gemini", "config", "plugin-data", PLUGIN_DIR_NAME);
}
function resolveCandidateDataDirs(env = process.env, homeDir = os.homedir()) {
  const appDirs = resolveCandidateAppDataDirs(env, homeDir);
  return dedupePaths([
    env.THREAD_KIT_DATA_DIR,
    env.PLUGIN_DATA,
    canonicalPluginDataDir(homeDir),
    ...appDirs.map((base) => path.join(base, "plugin_data", PLUGIN_DIR_NAME)),
    ...appDirs.map((base) => path.join(base, "sidecar_data", PLUGIN_DIR_NAME, "daemon", "data"))
  ]);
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
      try {
        fs.rmSync(resolved, { force: true });
      } catch {
      }
      fs.renameSync(tmpPath, resolved);
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
    }
  }
}

// src/hook/main.ts
var STALE_MARKER_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1e3;
function resolveHookEvent(cliArg, payloadEvent) {
  const raw = (payloadEvent ?? cliArg ?? "").trim().toLowerCase();
  if (raw === "sessionstart" || raw === "session-start") return "SessionStart";
  if (raw === "preinvocation" || raw === "pre-invocation") return "PreInvocation";
  return void 0;
}
function isSafeConversationId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]{4,128}$/.test(id.trim());
}
function pruneStaleMarkers(dataDir, now) {
  for (const sub of ["pending-hydration", "hydrated"]) {
    const dir = path2.join(dataDir, sub);
    try {
      if (!fs2.existsSync(dir)) continue;
      for (const entry of fs2.readdirSync(dir)) {
        const full = path2.join(dir, entry);
        try {
          const stat = fs2.statSync(full);
          if (stat.isFile() && now - stat.mtimeMs > STALE_MARKER_MAX_AGE_MS) {
            fs2.rmSync(full, { force: true });
          }
        } catch {
        }
      }
    } catch {
    }
  }
}
function tryConsumePendingHydration(conversationId, candidateDirs, now) {
  for (const dir of candidateDirs) {
    const donePath = path2.join(dir, "hydrated", `${conversationId}.done`);
    if (fs2.existsSync(donePath)) {
      for (const d of candidateDirs) {
        try {
          fs2.rmSync(path2.join(d, "pending-hydration", `${conversationId}.json`), { force: true });
        } catch {
        }
      }
      return null;
    }
  }
  for (const dir of candidateDirs) {
    const pendingPath = path2.join(dir, "pending-hydration", `${conversationId}.json`);
    if (!fs2.existsSync(pendingPath)) continue;
    try {
      const raw = JSON.parse(fs2.readFileSync(pendingPath, "utf8"));
      if (typeof raw?.systemMessage !== "string" || !raw.systemMessage.trim()) {
        fs2.rmSync(pendingPath, { force: true });
        return null;
      }
      const donePath = path2.join(dir, "hydrated", `${conversationId}.done`);
      writeFileAtomicSync(donePath, `${new Date(now).toISOString()}
`);
      for (const d of candidateDirs) {
        try {
          fs2.rmSync(path2.join(d, "pending-hydration", `${conversationId}.json`), { force: true });
        } catch {
        }
      }
      return {
        conversationId,
        sourceConversationId: String(raw.sourceConversationId || ""),
        sourceTitle: String(raw.sourceTitle || "Untitled"),
        forkTurnIndex: typeof raw.forkTurnIndex === "number" ? raw.forkTurnIndex : 1,
        systemMessage: raw.systemMessage,
        userMarkdown: typeof raw.userMarkdown === "string" ? raw.userMarkdown : "",
        createdAt: typeof raw.createdAt === "number" ? raw.createdAt : now
      };
    } catch {
      return null;
    }
  }
  return null;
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
  const pending = tryConsumePendingHydration(conversationId, candidateDirs, now);
  if (!pending) return {};
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: pending.systemMessage,
          ...pending.userMarkdown ? { metadata: { user_markdown: pending.userMarkdown } } : {}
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
