/**
 * config.mjs — Paths, environment defaults, binary/project resolution, and CLI helpers.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const requireSync = createRequire(import.meta.url);

const PIPE_PATH =
  process.platform === "win32"
    ? "\\\\.\\pipe\\antigravity-codex-acp-bridge-v1"
    : path.join(os.tmpdir(), "antigravity-codex-acp-bridge-v1.sock");

const HOME_DIR = os.homedir();
const STATE_DIR = process.env.CODEX_BRIDGE_STATE_DIR || path.join(HOME_DIR, ".gemini", "codex-bridge");
const LOGS_DIR = path.join(STATE_DIR, "logs");
const DAEMON_META_PATH = path.join(STATE_DIR, "daemon.json");
const DAEMON_STDERR_LOG = path.join(STATE_DIR, "daemon.log");
const BUTLER_CONFIG_PATH = path.join(STATE_DIR, "butler.json");
const WATCH_STATE_DIR = path.join(STATE_DIR, "watch");
const WATCH_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_WATCH_TIMEOUT_SEC = 120;
const DEFAULT_WATCH_STALL_TIMEOUT_SEC = 120;
const DEFAULT_WATCH_ERROR_STREAK = 3;
const CODEX_HOME = process.env.CODEX_HOME || path.join(HOME_DIR, ".codex");
const CODEX_GLOBAL_STATE = path.join(CODEX_HOME, ".codex-global-state.json");
const CODEX_GLOBAL_STATE_DB = path.join(CODEX_HOME, ".codex-global-state.sqlite");
const CODEX_STATE_DB = path.join(CODEX_HOME, "state_5.sqlite");
const CODEX_HISTORY_DB = path.join(CODEX_HOME, "thread_history_1.sqlite");
const CODEX_QUEUE_DB = path.join(CODEX_HOME, "queue_1.sqlite");
const CODEX_WRITER_LOCKS_DIR = path.join(CODEX_HOME, "thread-writer-locks");

const DEFAULT_MODE = process.env.CODEX_BRIDGE_DEFAULT_MODE || "agent-full-access";
const DEFAULT_APPROVAL = process.env.CODEX_BRIDGE_APPROVAL || "auto"; // auto | manual
const DEFAULT_BUTLER_MODEL = process.env.CODEX_BRIDGE_BUTLER_MODEL || null;
const DEFAULT_BUTLER_THINKING = process.env.CODEX_BRIDGE_BUTLER_THINKING || "low";
const DEFAULT_BUTLER_TIMEOUT_SEC = (() => {
  const v = Number(process.env.CODEX_BRIDGE_BUTLER_TIMEOUT_SEC);
  return Number.isFinite(v) && v >= 15 ? Math.floor(v) : 120;
})();
const DEFAULT_BUTLER_MAX_CONTEXT_TOKENS =
  process.env.CODEX_BRIDGE_BUTLER_MAX_CONTEXT_TOKENS !== undefined &&
  process.env.CODEX_BRIDGE_BUTLER_MAX_CONTEXT_TOKENS !== ""
    ? Number(process.env.CODEX_BRIDGE_BUTLER_MAX_CONTEXT_TOKENS)
    : 75000;
const DEFAULT_TASK_MODEL = process.env.CODEX_BRIDGE_DEFAULT_MODEL || null;
const DEFAULT_TASK_THINKING = process.env.CODEX_BRIDGE_DEFAULT_THINKING || null;
const DEFAULT_APP_POLL_MS = (() => {
  const v = Number(process.env.CODEX_BRIDGE_APP_POLL_MS);
  return Number.isFinite(v) && v >= 100 ? Math.floor(v) : 1500;
})();

function resolveCodexAcpEntry() {
  if (process.env.CODEX_ACP_ENTRY && fs.existsSync(process.env.CODEX_ACP_ENTRY)) {
    return process.env.CODEX_ACP_ENTRY;
  }
  const appData = process.env.APPDATA || path.join(HOME_DIR, "AppData", "Roaming");
  const candidates = [
    path.join(appData, "npm", "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js"),
    path.join(HOME_DIR, ".npm-global", "lib", "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js"),
    "/opt/homebrew/lib/node_modules/@agentclientprotocol/codex-acp/dist/index.js",
    "/usr/local/lib/node_modules/@agentclientprotocol/codex-acp/dist/index.js",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(
    `Cannot find @agentclientprotocol/codex-acp entry. Checked: ${candidates.join(", ")}. Set CODEX_ACP_ENTRY env var.`
  );
}

function resolveCodexBinary() {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    return { bin: process.env.CODEX_BIN, useShell: false };
  }
  const appData = process.env.APPDATA || path.join(HOME_DIR, "AppData", "Roaming");
  if (process.platform === "win32") {
    const exeCandidates = [
      path.join(appData, "npm", "node_modules", "@openai", "codex", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"),
      path.join(appData, "npm", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"),
      path.join(appData, "npm", "node_modules", "@openai", "codex", "vendor", "x86_64-pc-windows-msvc", "codex", "codex.exe"),
      path.join(appData, "npm", "node_modules", "@agentclientprotocol", "codex-acp", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"),
    ];
    for (const c of exeCandidates) {
      if (fs.existsSync(c)) return { bin: c, useShell: false };
    }
    const winCmd = path.join(appData, "npm", "codex.cmd");
    if (fs.existsSync(winCmd)) return { bin: winCmd, useShell: true };
  }
  return { bin: "codex", useShell: false };
}

function resolveCodexCmd() {
  return resolveCodexBinary().bin;
}

function ensureDirs() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.mkdirSync(LOGS_DIR, { recursive: true });
}

let _sqliteSyncCtor = undefined;
function getSqliteDatabaseSyncNow() {
  if (_sqliteSyncCtor !== undefined) return _sqliteSyncCtor;
  try {
    _sqliteSyncCtor = requireSync("node:sqlite").DatabaseSync || null;
  } catch {
    _sqliteSyncCtor = null;
  }
  return _sqliteSyncCtor;
}

function normalizeLocalProjectsMap(localProjects) {
  if (!localProjects || typeof localProjects !== "object") return [];
  return Object.values(localProjects)
    .filter((p) => p && typeof p === "object" && p.id)
    .map((p) => ({
      id: p.id,
      name: p.name,
      rootPaths: Array.isArray(p.rootPaths) ? p.rootPaths : [],
    }));
}

function readCodexProjectsFromSqlite() {
  if (!fs.existsSync(CODEX_GLOBAL_STATE_DB)) return [];
  const DatabaseSync = getSqliteDatabaseSyncNow();
  if (!DatabaseSync) return [];
  let db = null;
  try {
    db = new DatabaseSync(CODEX_GLOBAL_STATE_DB, { readOnly: true });
    const row = db
      .prepare("SELECT value FROM settings WHERE scope = 'global' AND key = 'local-projects' LIMIT 1")
      .get();
    if (!row || typeof row.value !== "string") return [];
    return normalizeLocalProjectsMap(JSON.parse(row.value));
  } catch {
    return [];
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
}

function readCodexProjectsFromJson() {
  try {
    if (!fs.existsSync(CODEX_GLOBAL_STATE)) return [];
    const data = JSON.parse(fs.readFileSync(CODEX_GLOBAL_STATE, "utf8"));
    return normalizeLocalProjectsMap(data["local-projects"]);
  } catch {
    return [];
  }
}

function readCodexProjects() {
  // Prefer newer .codex-global-state.sqlite, falling back to / merging legacy .codex-global-state.json
  const byId = new Map();
  for (const proj of readCodexProjectsFromSqlite()) {
    byId.set(proj.id, proj);
  }
  for (const proj of readCodexProjectsFromJson()) {
    if (!byId.has(proj.id)) {
      byId.set(proj.id, proj);
    }
  }
  return Array.from(byId.values());
}

function normalizeWinPath(p) {
  const resolved = path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSameOrSubPath(childPath, parentPath) {
  const c = normalizeWinPath(childPath);
  const p = normalizeWinPath(parentPath);
  if (c === p) return "exact";
  const sep = process.platform === "win32" ? "\\" : "/";
  if (c.startsWith(p + sep)) return "child";
  return null;
}

function resolveProjectTarget(input, callerCwd) {
  const projects = readCodexProjects();
  const raw = input && input.trim() ? input.trim() : null;

  // Case 1: Explicit non-path input (likely a Codex project name)
  if (raw && !fs.existsSync(raw)) {
    const exactName = projects.find(
      (p) => p.name && p.name.toLowerCase() === raw.toLowerCase()
    );
    if (exactName && exactName.rootPaths[0]) {
      return {
        cwd: exactName.rootPaths[0],
        matchType: "project_name_exact",
        matchedProject: { id: exactName.id, name: exactName.name, rootPath: exactName.rootPaths[0] },
      };
    }
    const partialName = projects.find(
      (p) => p.name && p.name.toLowerCase().includes(raw.toLowerCase())
    );
    if (partialName && partialName.rootPaths[0]) {
      return {
        cwd: partialName.rootPaths[0],
        matchType: "project_name_partial",
        matchedProject: { id: partialName.id, name: partialName.name, rootPath: partialName.rootPaths[0] },
      };
    }
    return {
      cwd: path.resolve(callerCwd || process.cwd(), raw),
      matchType: "unresolved_path",
      matchedProject: null,
    };
  }

  // Case 2: Existing directory (explicit path OR caller's current workspace cwd)
  // Strictly stay on the exact workspace directory — never jump across directories.
  const dir = path.resolve(raw || callerCwd || process.cwd());

  // 2a. Exact match against registered Codex project rootPaths
  for (const proj of projects) {
    for (const root of proj.rootPaths) {
      if (isSameOrSubPath(dir, root) === "exact") {
        return {
          cwd: dir,
          matchType: "exact_path",
          matchedProject: { id: proj.id, name: proj.name, rootPath: root },
        };
      }
    }
  }

  // 2b. Inside a registered Codex project (metadata only; keep cwd strictly as dir)
  let bestParent = null;
  for (const proj of projects) {
    for (const root of proj.rootPaths) {
      if (isSameOrSubPath(dir, root) === "child") {
        if (!bestParent || root.length > bestParent.root.length) {
          bestParent = { proj, root };
        }
      }
    }
  }
  if (bestParent) {
    return {
      cwd: dir,
      matchType: "within_project",
      matchedProject: { id: bestParent.proj.id, name: bestParent.proj.name, rootPath: bestParent.root },
    };
  }

  // 2c. Direct workspace directory (strictly use dir as-is)
  return {
    cwd: dir,
    matchType: "workspace_direct",
    matchedProject: null,
  };
}

function resolveCwdInput(input, callerCwd) {
  return resolveProjectTarget(input, callerCwd).cwd;
}

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

async function readTextInput(flags) {
  if (flags["text-file"]) {
    return fs.readFileSync(flags["text-file"], "utf8");
  }
  if (flags.stdin) {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    return Buffer.concat(chunks).toString("utf8");
  }
  if (typeof flags.text === "string") {
    return flags.text;
  }
  throw new Error("Provide message via --text <msg>, --text-file <path>, or --stdin");
}

function runCodexCli(args) {
  return new Promise((resolve, reject) => {
    const { bin, useShell } = resolveCodexBinary();
    const child = spawn(bin, args, {
      shell: useShell,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        ok: code === 0,
        exitCode: code,
        bin,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      });
    });
  });
}

async function runCodexQueueFallback(sessionId, text, cwdInput) {
  const args = ["queue", "--thread", sessionId, "--message", text, "--resume"];
  if (cwdInput) {
    args.push("-C", resolveCwdInput(cwdInput));
  }
  const res = await runCodexCli(args);
  const combined = [res.stdout, res.stderr].filter(Boolean).join("\n");
  const warningLines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /warn|failed to resume|could not|unable to|error/i.test(l));
  return {
    ok: res.stdout.includes("Queued message") || res.exitCode === 0,
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    resumeWarning: warningLines.length > 0 ? warningLines.join(" | ") : null,
  };
}

async function runCodexDeleteCli(sessionId) {
  const res = await runCodexCli(["delete", "--force", sessionId]);
  return {
    ok: res.exitCode === 0,
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

function safeJsonParse(str) {
  if (typeof str !== "string") return null;
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

export {
  PIPE_PATH,
  HOME_DIR,
  STATE_DIR,
  LOGS_DIR,
  DAEMON_META_PATH,
  DAEMON_STDERR_LOG,
  BUTLER_CONFIG_PATH,
  WATCH_STATE_DIR,
  WATCH_STATE_TTL_MS,
  DEFAULT_WATCH_TIMEOUT_SEC,
  DEFAULT_WATCH_STALL_TIMEOUT_SEC,
  DEFAULT_WATCH_ERROR_STREAK,
  CODEX_HOME,
  CODEX_GLOBAL_STATE,
  CODEX_GLOBAL_STATE_DB,
  CODEX_STATE_DB,
  CODEX_HISTORY_DB,
  CODEX_QUEUE_DB,
  CODEX_WRITER_LOCKS_DIR,
  DEFAULT_MODE,
  DEFAULT_APPROVAL,
  DEFAULT_BUTLER_MODEL,
  DEFAULT_BUTLER_THINKING,
  DEFAULT_BUTLER_TIMEOUT_SEC,
  DEFAULT_BUTLER_MAX_CONTEXT_TOKENS,
  DEFAULT_TASK_MODEL,
  DEFAULT_TASK_THINKING,
  DEFAULT_APP_POLL_MS,
  resolveCodexAcpEntry,
  resolveCodexBinary,
  resolveCodexCmd,
  ensureDirs,
  readCodexProjects,
  normalizeWinPath,
  isSameOrSubPath,
  resolveProjectTarget,
  resolveCwdInput,
  parseFlags,
  readTextInput,
  runCodexCli,
  runCodexQueueFallback,
  runCodexDeleteCli,
  safeJsonParse,
};
