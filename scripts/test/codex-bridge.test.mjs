import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { parseFlags, safeJsonParse, isSameOrSubPath } from "../lib/config.mjs";
import {
  extractCreatedThreadsFromItems,
  extractDeletedThreadsFromItems,
  extractSentMessagesFromItems,
  extractFailedMcpCallsFromItems,
  extractCompactJsonFromReply,
} from "../lib/desktop-store.mjs";
import {
  BUTLER_AGENTS_MD_MARKER,
  buildCreateThreadInstruction,
  ensureButlerAgentsMd,
} from "../lib/butler.mjs";
import { CodexAcpBridgeDaemon } from "../lib/acp-daemon.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_PATH = path.resolve(__dirname, "..", "codex-bridge.mjs");

function makeTempDir(prefix = "codex-bridge-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeCodexHome(rootDir, { butlerCwd, formalCwd }) {
  fs.mkdirSync(path.join(rootDir, "thread-writer-locks"), { recursive: true });

  const stateDb = new DatabaseSync(path.join(rootDir, "state_5.sqlite"));
  stateDb.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      cwd TEXT,
      title TEXT,
      model TEXT,
      reasoning_effort TEXT,
      source TEXT,
      thread_source TEXT,
      originator TEXT,
      archived INTEGER DEFAULT 0,
      rollout_path TEXT,
      created_at INTEGER,
      updated_at INTEGER,
      tokens_used INTEGER DEFAULT 0
    );
  `);
  stateDb
    .prepare(
      `INSERT INTO threads (id, cwd, title, model, reasoning_effort, archived, created_at, updated_at, tokens_used)
       VALUES (?, ?, ?, ?, ?, 0, 1796270000, 1796270100, 1000)`
    )
    .run("butler-1", butlerCwd, "Butler", "yuztart/gpt-6-luna", "low");
  stateDb
    .prepare(
      `INSERT INTO threads (id, cwd, title, model, reasoning_effort, archived, created_at, updated_at, tokens_used)
       VALUES (?, ?, ?, ?, ?, 0, 1796270000, 1796270100, 5000)`
    )
    .run("formal-1", formalCwd, "Formal Task", "yuztart/gpt-6.2-sol", "high");
  stateDb.close();

  const histDb = new DatabaseSync(path.join(rootDir, "thread_history_1.sqlite"));
  histDb.exec(`
    CREATE TABLE thread_turns (
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      rollout_ordinal INTEGER NOT NULL,
      status TEXT NOT NULL,
      error_json TEXT,
      started_at INTEGER,
      completed_at INTEGER,
      duration_ms INTEGER
    );
    CREATE TABLE thread_items (
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      rollout_ordinal INTEGER NOT NULL,
      updated_at_ordinal INTEGER NOT NULL,
      created_at_ms INTEGER,
      completed_at_ms INTEGER,
      item_type TEXT NOT NULL,
      item_json TEXT NOT NULL
    );
  `);
  histDb
    .prepare(
      `INSERT INTO thread_turns VALUES ('butler-1', 'turn-1', 1, 'completed', NULL, 1796270000, 1796270010, 10000)`
    )
    .run();
  histDb
    .prepare(
      `INSERT INTO thread_items VALUES ('butler-1', 'turn-1', 'msg-1', 10, 10, 1796270005000, 1796270005000, 'agentMessage', ?)`
    )
    .run(JSON.stringify({ type: "agentMessage", text: '{"ok":true,"thread_id":"formal-1"}' }));
  histDb.close();

  const queueDb = new DatabaseSync(path.join(rootDir, "queue_1.sqlite"));
  queueDb.exec(`
    CREATE TABLE queued_items (
      id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      queue_order INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
  `);
  queueDb.close();
}

function runBridgeCli(args, env) {
  try {
    const stdout = execFileSync(process.execPath, [BRIDGE_PATH, ...args], {
      env: { ...process.env, ...env },
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { ok: true, stdout: stdout.trim(), stderr: "" };
  } catch (err) {
    return {
      ok: false,
      code: err.status,
      stdout: String(err.stdout || "").trim(),
      stderr: String(err.stderr || "").trim(),
    };
  }
}

test("parseFlags and safeJsonParse handle standard and edge cases", () => {
  const { positional, flags } = parseFlags([
    "app",
    "new",
    "--title",
    "My Task",
    "--rotate",
    "--timeout",
    "90",
    "--force-queue",
  ]);
  assert.deepEqual(positional, ["app", "new"]);
  assert.equal(flags.title, "My Task");
  assert.equal(flags.rotate, true);
  assert.equal(flags.timeout, "90");
  assert.equal(flags["force-queue"], true);

  assert.deepEqual(safeJsonParse('{"a":1}'), { a: 1 });
  assert.equal(safeJsonParse("not-json"), null);
  assert.equal(safeJsonParse(null), null);
});

test("isSameOrSubPath matches exact, child, and unrelated paths", () => {
  const base = makeTempDir("codex-path-");
  const child = path.join(base, "sub");
  const other = makeTempDir("codex-other-");
  try {
    assert.equal(isSameOrSubPath(base, base), "exact");
    assert.equal(isSameOrSubPath(child, base), "child");
    assert.equal(isSameOrSubPath(other, base), null);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test("MCP item extractors parse created, deleted, sent, and failed calls", () => {
  const items = [
    {
      type: "mcpToolCall",
      tool: "create_thread",
      status: "completed",
      arguments: {
        target: { type: "project", projectId: "proj-1" },
        title: "Test",
        model: "yuztart/gpt-6.2-sol",
        thinking: "high",
      },
      result: { content: [{ text: '{"threadId":"t-123","hostId":"local"}' }] },
    },
    {
      type: "mcpToolCall",
      tool: "create_thread",
      status: "failed",
      arguments: { projectId: "proj-1", target: { projectId: "proj-1" } },
      result: { content: [{ text: "create_thread received invalid arguments." }] },
    },
    {
      type: "mcpToolCall",
      tool: "delete_thread",
      status: "completed",
      arguments: { threadId: "t-old" },
      result: { content: [{ text: '{"threadId":"t-old","deleted":true}' }] },
    },
    {
      type: "mcpToolCall",
      tool: "send_message_to_thread",
      status: "completed",
      arguments: { threadId: "t-123", model: "yuztart/gpt-6.2-sol", thinking: "high" },
      result: { content: [{ text: '{"threadId":"t-123"}' }] },
      durationMs: 210,
    },
  ];

  const created = extractCreatedThreadsFromItems(items);
  assert.equal(created.length, 1);
  assert.equal(created[0].threadId, "t-123");
  assert.equal(created[0].projectId, "proj-1");

  const failed = extractFailedMcpCallsFromItems(items, "create_thread");
  assert.equal(failed.length, 1);
  assert.match(failed[0].errorText, /invalid arguments/i);
  assert.ok(failed[0].argumentsKeys.includes("projectId"));

  const deleted = extractDeletedThreadsFromItems(items);
  assert.deepEqual(deleted, [{ threadId: "t-old", deleted: true }]);

  const sent = extractSentMessagesFromItems(items);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].threadId, "t-123");

  assert.deepEqual(extractCompactJsonFromReply('done:\n{"ok":true,"thread_id":"t-123"}'), {
    ok: true,
    thread_id: "t-123",
  });
});

test("buildCreateThreadInstruction wraps JSON with delimiters and closing guard", () => {
  const prompt = buildCreateThreadInstruction(
    "[DISPATCH]",
    { target: { type: "project", projectId: "p1" }, prompt: "READY" },
    "不要删除其他会话",
    '{"ok":true,"thread_id":"<新ID>"}'
  );
  assert.match(prompt, /<TOOL_ARGUMENTS_JSON>[\s\S]*<\/TOOL_ARGUMENTS_JSON>/);
  assert.match(prompt, /绝不要额外添加顶层 projectId/);
  assert.match(prompt, /【强约束】/);
});

test("ensureButlerAgentsMd creates and updates marked file without overwriting user AGENTS.md", () => {
  const dir = makeTempDir("codex-agents-");
  try {
    const r1 = ensureButlerAgentsMd(dir);
    assert.equal(r1.ok, true);
    const content = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8");
    assert.ok(content.includes(BUTLER_AGENTS_MD_MARKER));

    // Re-running updates cleanly when marker is present
    const r2 = ensureButlerAgentsMd(dir);
    assert.equal(r2.ok, true);

    // Must refuse to overwrite a non-butler AGENTS.md
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# User Repo Rules\n", "utf8");
    const r3 = ensureButlerAgentsMd(dir);
    assert.equal(r3.ok, false);
    assert.equal(r3.skipped, "existing_non_butler_agents_md");
    assert.equal(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"), "# User Repo Rules\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ACP daemon model & thinking parser supports both separate flags and bracket syntax", () => {
  const daemon = new CodexAcpBridgeDaemon();
  assert.deepEqual(daemon.parseModelAndThinkingSpec("yuztart/gpt-6.2-sol[high]", null), {
    model: "yuztart/gpt-6.2-sol",
    thinking: "high",
  });
  assert.deepEqual(daemon.parseModelAndThinkingSpec("yuztart/gpt-6.2-sol", "medium"), {
    model: "yuztart/gpt-6.2-sol",
    thinking: "medium",
  });
  assert.deepEqual(
    daemon.extractModelAndThinkingFromAcp({
      configOptions: [
        { id: "model", currentValue: "yuztart/gpt-6.2-sol" },
        { id: "reasoning_effort", currentValue: "high" },
      ],
    }),
    {
      model: "yuztart/gpt-6.2-sol",
      thinking: "high",
      modelId: "yuztart/gpt-6.2-sol[high]",
    }
  );
});

test("CLI integration: timeout never leaks stale reply, foreign butler is rejected, and role drift aborts fast", async () => {
  const sandbox = makeTempDir("codex-int-");
  const codexHome = path.join(sandbox, "codex-home");
  const stateDir = path.join(sandbox, "bridge-state");
  const butlerCwd = path.join(sandbox, "CodexButler");
  const formalCwd = path.join(sandbox, "MyRepo");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(butlerCwd, { recursive: true });
  fs.mkdirSync(formalCwd, { recursive: true });

  createFakeCodexHome(codexHome, { butlerCwd, formalCwd });
  const env = { CODEX_HOME: codexHome, CODEX_BRIDGE_STATE_DIR: stateDir };

  try {
    // 1. Timeout on waiting for Turn 2 must NOT leak Turn 1's historical lastReply or items
    const watchRes = runBridgeCli(
      ["app", "watch", "butler-1", "--since", "0", "--prev-turns", "1", "--timeout", "1", "--poll-ms", "150"],
      env
    );
    assert.equal(watchRes.ok, true);
    const watchJson = JSON.parse(watchRes.stdout);
    assert.equal(watchJson.reason, "timeout");
    assert.equal(watchJson.lastReply, undefined);
    assert.equal(watchJson.items.length, 0);

    // 2. Butler pointing to foreign formal thread must fail health check & refuse dispatch
    fs.writeFileSync(
      path.join(stateDir, "butler.json"),
      JSON.stringify({
        threadId: "formal-1",
        projectId: "proj-butler",
        projectName: "CodexButler",
        cwd: butlerCwd,
        history: [{ threadId: "formal-1", status: "active" }],
      })
    );
    const stForeign = JSON.parse(runBridgeCli(["app", "butler", "status"], env).stdout);
    assert.equal(stForeign.health.projectMatch, false);
    assert.equal(stForeign.health.readyForModeA, false);

    const refForeign = runBridgeCli(["app", "refresh", "--no-rotate"], env);
    assert.equal(refForeign.ok, false);
    assert.match(refForeign.stderr, /does not match configured butler project/i);

    // 3. Unloaded real butler (no lock file) must fail fast without queueing
    fs.writeFileSync(
      path.join(stateDir, "butler.json"),
      JSON.stringify({
        threadId: "butler-1",
        projectId: "proj-butler",
        projectName: "CodexButler",
        cwd: butlerCwd,
        history: [
          { threadId: "formal-1", status: "retired" },
          { threadId: "butler-1", status: "active" },
        ],
      })
    );
    const refUnloaded = runBridgeCli(["app", "refresh", "--no-rotate"], env);
    assert.equal(refUnloaded.ok, false);
    assert.match(refUnloaded.stderr, /not currently loaded in Codex Desktop/i);

    // 4. Prune must skip foreign retired thread instead of deleting it
    const pruneRes = runBridgeCli(["app", "butler", "prune", "--cli-only"], env);
    const pruneJson = JSON.parse(pruneRes.stdout);
    assert.equal(pruneJson.results[0].threadId, "formal-1");
    assert.equal(pruneJson.results[0].method, "skipped_foreign_project");
    assert.equal(pruneJson.results[0].deleted, false);

    // 5. Watch with butlerGuard immediately flags role drift on forbidden commandExecution
    const histDb = new DatabaseSync(path.join(codexHome, "thread_history_1.sqlite"));
    histDb
      .prepare(
        `INSERT INTO thread_turns VALUES ('butler-1', 'turn-2', 20, 'inProgress', NULL, 1796270200, NULL, NULL)`
      )
      .run();
    histDb
      .prepare(
        `INSERT INTO thread_items VALUES ('butler-1', 'turn-2', 'cmd-1', 21, 21, 1796270201000, 1796270202000, 'commandExecution', ?)`
      )
      .run(JSON.stringify({ type: "commandExecution", command: "rg --files", status: "completed", exitCode: 0 }));
    histDb.close();

    // Run desktop-store watchAppThread in a child process with CODEX_HOME pointing to fake DB
    const driftOut = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { watchAppThread } from ${JSON.stringify(
          new URL("../lib/desktop-store.mjs", import.meta.url).href
        )};
        const res = await watchAppThread("butler-1", {
          sinceOrdinal: 10,
          prevTurnCount: 1,
          timeoutSec: 5,
          pollMs: 100,
          butlerGuard: { allowedMcpTools: new Set(["create_thread"]), allowedSendTargetId: null },
        });
        console.log(JSON.stringify({ reason: res.reason, ok: res.ok, rogueType: res.rogueItem?.type }));`,
      ],
      { env: { ...process.env, ...env }, encoding: "utf8" }
    );
    const driftJson = JSON.parse(driftOut.trim());
    assert.equal(driftJson.ok, false);
    assert.equal(driftJson.reason, "butler_role_drift");
    assert.equal(driftJson.rogueType, "commandExecution");
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
