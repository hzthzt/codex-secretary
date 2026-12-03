/**
 * desktop-store.mjs — Read-only SQLite WAL inspection, lock checks, and reactive app watcher.
 */

import fs from "node:fs";
import path from "node:path";
import {
  CODEX_STATE_DB,
  CODEX_HISTORY_DB,
  CODEX_QUEUE_DB,
  CODEX_WRITER_LOCKS_DIR,
  DEFAULT_APP_POLL_MS,
  safeJsonParse,
} from "./config.mjs";

let _sqliteModulePromise = null;
async function getSqliteDatabaseSync() {
  if (!_sqliteModulePromise) {
    _sqliteModulePromise = import("node:sqlite");
  }
  const mod = await _sqliteModulePromise;
  return mod.DatabaseSync;
}

async function withReadOnlyDb(dbPath, fn) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Codex SQLite database not found: ${dbPath}`);
  }
  const DatabaseSync = await getSqliteDatabaseSync();
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      return fn(db);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || "");
      if (attempt < 5 && /busy|locked/i.test(msg)) {
        await new Promise((r) => setTimeout(r, 60 * (attempt + 1)));
        continue;
      }
      throw err;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {}
      }
    }
  }
  throw lastErr;
}

function getThreadWriterLockPath(threadId) {
  return path.join(CODEX_WRITER_LOCKS_DIR, `${threadId}.lock`);
}

function isThreadLoadedInDesktop(threadId) {
  if (!threadId) return false;
  try {
    return fs.existsSync(getThreadWriterLockPath(threadId));
  } catch {
    return false;
  }
}

async function countPendingQueuedItems(threadId) {
  if (!threadId || !fs.existsSync(CODEX_QUEUE_DB)) return null;
  try {
    return await withReadOnlyDb(CODEX_QUEUE_DB, (db) => {
      const row = db
        .prepare("SELECT COUNT(*) AS c FROM queued_items WHERE thread_id = ?")
        .get(threadId);
      return Number(row?.c || 0);
    });
  } catch {
    return null;
  }
}

function summarizeAppItem(row) {
  const obj = safeJsonParse(row.item_json) || {};
  const type = row.item_type || obj.type || "unknown";
  const base = {
    ordinal: row.rollout_ordinal,
    turnId: row.turn_id,
    itemId: row.item_id,
    type,
    createdAtMs: row.created_at_ms,
    completedAtMs: row.completed_at_ms,
  };

  if (type === "userMessage") {
    const text = Array.isArray(obj.content)
      ? obj.content.map((c) => c.text || "").join("\n")
      : obj.text || "";
    return { ...base, text };
  }
  if (type === "agentMessage") {
    return { ...base, text: obj.text || "", phase: obj.phase || null };
  }
  if (type === "commandExecution") {
    return {
      ...base,
      command: obj.command || obj.cmd || null,
      status: obj.status || null,
      exitCode: obj.exitCode ?? obj.exit_code ?? null,
      outputPreview: typeof obj.aggregatedOutput === "string"
        ? obj.aggregatedOutput.slice(-400)
        : typeof obj.output === "string"
          ? obj.output.slice(-400)
          : undefined,
    };
  }
  if (type === "fileChange") {
    const changes = Array.isArray(obj.changes)
      ? obj.changes.map((c) => ({ path: c.path, kind: c.kind }))
      : undefined;
    return { ...base, status: obj.status || null, changes };
  }
  if (type === "mcpToolCall") {
    return {
      ...base,
      server: obj.server || null,
      tool: obj.tool || null,
      status: obj.status || null,
      arguments: obj.arguments || null,
      result: obj.result || null,
      error: obj.error || null,
      durationMs: obj.durationMs ?? null,
    };
  }
  if (type === "reasoning") {
    const summary = Array.isArray(obj.summary) ? obj.summary.join("\n") : "";
    return { ...base, summaryPreview: summary.slice(0, 300) };
  }
  return { ...base, rawPreview: String(row.item_json || "").slice(0, 300) };
}

function isAppItemError(summary) {
  if (!summary) return false;
  if (summary.status === "failed" || summary.status === "error") return true;
  if (summary.type === "commandExecution" && typeof summary.exitCode === "number" && summary.exitCode !== 0) {
    return true;
  }
  if (summary.type === "mcpToolCall" && summary.error != null) {
    return true;
  }
  return false;
}

async function getAppThreadMeta(threadId) {
  return withReadOnlyDb(CODEX_STATE_DB, (db) => {
    const row = db
      .prepare(
        "SELECT id, cwd, title, model, reasoning_effort, source, thread_source, originator, archived, rollout_path, created_at, updated_at, tokens_used FROM threads WHERE id = ?"
      )
      .get(threadId);
    return row ? { ...row } : null;
  });
}

async function getAppThreadSnapshot(threadId, { sinceOrdinal = 0, tail = 0, includeMeta = true } = {}) {
  const meta = includeMeta ? await getAppThreadMeta(threadId) : null;
  const hist = await withReadOnlyDb(CODEX_HISTORY_DB, (db) => {
    const turns = db
      .prepare(
        "SELECT turn_id, rollout_ordinal, status, error_json, started_at, completed_at, duration_ms FROM thread_turns WHERE thread_id = ? ORDER BY rollout_ordinal ASC"
      )
      .all(threadId)
      .map((r) => ({ ...r }));

    const maxOrdRow = db
      .prepare("SELECT COALESCE(MAX(rollout_ordinal), 0) AS m FROM thread_items WHERE thread_id = ?")
      .get(threadId);
    const latestOrdinal = Number(maxOrdRow?.m || 0);

    let itemRows;
    if (tail > 0) {
      itemRows = db
        .prepare(
          "SELECT thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, completed_at_ms, item_type, item_json FROM thread_items WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT ?"
        )
        .all(threadId, tail)
        .reverse();
    } else {
      itemRows = db
        .prepare(
          "SELECT thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, completed_at_ms, item_type, item_json FROM thread_items WHERE thread_id = ? AND rollout_ordinal > ? ORDER BY rollout_ordinal ASC"
        )
        .all(threadId, sinceOrdinal);
    }

    const lastAgentRow = db
      .prepare(
        "SELECT item_json FROM thread_items WHERE thread_id = ? AND item_type = 'agentMessage' ORDER BY rollout_ordinal DESC LIMIT 1"
      )
      .get(threadId);
    const lastAgent = lastAgentRow ? safeJsonParse(lastAgentRow.item_json) : null;

    return {
      turns,
      latestOrdinal,
      items: itemRows.map(summarizeAppItem),
      lastReply: lastAgent?.text || null,
    };
  });

  const latestTurn = hist.turns.length > 0 ? hist.turns[hist.turns.length - 1] : null;
  const running = Boolean(latestTurn && latestTurn.status === "inProgress");

  return {
    meta,
    threadId,
    turnCount: hist.turns.length,
    turns: hist.turns,
    latestTurn,
    running,
    latestOrdinal: hist.latestOrdinal,
    items: hist.items,
    lastReply: hist.lastReply,
  };
}

function extractCreatedThreadsFromItems(items) {
  const created = [];
  for (const it of items) {
    if (it.type !== "mcpToolCall" || it.tool !== "create_thread" || it.status !== "completed") continue;
    const text = it.result?.content?.[0]?.text;
    const parsed = safeJsonParse(text);
    if (parsed?.threadId) {
      created.push({
        threadId: parsed.threadId,
        hostId: parsed.hostId || "local",
        title: it.arguments?.title || null,
        model: it.arguments?.model || null,
        thinking: it.arguments?.thinking || null,
        projectId: it.arguments?.target?.projectId || it.arguments?.projectId || null,
        prompt: it.arguments?.prompt || null,
      });
    }
  }
  return created;
}

function extractDeletedThreadsFromItems(items) {
  const deleted = [];
  for (const it of items) {
    if (it.type !== "mcpToolCall" || it.tool !== "delete_thread" || it.status !== "completed") continue;
    const text = it.result?.content?.[0]?.text;
    const parsed = safeJsonParse(text);
    const tid = parsed?.threadId || it.arguments?.threadId;
    if (tid) {
      deleted.push({
        threadId: tid,
        deleted: parsed?.deleted !== false,
      });
    }
  }
  return deleted;
}

function extractSentMessagesFromItems(items) {
  const sent = [];
  for (const it of items) {
    if (
      it.type !== "mcpToolCall" ||
      it.tool !== "send_message_to_thread" ||
      it.status !== "completed" ||
      it.error != null
    ) {
      continue;
    }
    const text = it.result?.content?.[0]?.text;
    const parsed = safeJsonParse(text);
    const tid = parsed?.threadId || it.arguments?.threadId;
    if (tid) {
      sent.push({
        threadId: tid,
        model: it.arguments?.model || null,
        thinking: it.arguments?.thinking || null,
        durationMs: it.durationMs ?? null,
      });
    }
  }
  return sent;
}

function extractFailedMcpCallsFromItems(items, toolName = null) {
  const failed = [];
  for (const it of items) {
    if (it.type !== "mcpToolCall") continue;
    if (toolName && it.tool !== toolName) continue;
    const text = it.result?.content?.[0]?.text || "";
    const isErr =
      it.status === "failed" ||
      it.status === "error" ||
      it.error != null ||
      /invalid arguments/i.test(text);
    if (isErr) {
      failed.push({
        tool: it.tool,
        status: it.status,
        argumentsKeys: it.arguments && typeof it.arguments === "object" ? Object.keys(it.arguments) : [],
        errorText: text || (it.error ? JSON.stringify(it.error) : "unknown_mcp_error"),
      });
    }
  }
  return failed;
}

function extractCompactJsonFromReply(reply) {
  if (typeof reply !== "string" || !reply.trim()) return null;
  const trimmed = reply.trim();
  const direct = safeJsonParse(trimmed);
  if (direct && typeof direct === "object") return direct;
  const match = trimmed.match(/\{[\s\S]*\}/);
  if (match) {
    const parsed = safeJsonParse(match[0]);
    if (parsed && typeof parsed === "object") return parsed;
  }
  return null;
}

function getSqliteFileSignature(dbPath) {
  const parts = [];
  for (const suffix of ["", "-wal"]) {
    const p = dbPath + suffix;
    try {
      const st = fs.statSync(p);
      parts.push(`${st.size}:${st.mtimeMs}`);
    } catch {
      parts.push("missing");
    }
  }
  return parts.join("|");
}

async function getAppLastAgentReply(threadId) {
  return withReadOnlyDb(CODEX_HISTORY_DB, (db) => {
    const row = db
      .prepare(
        "SELECT item_json FROM thread_items WHERE thread_id = ? AND item_type = 'agentMessage' ORDER BY rollout_ordinal DESC LIMIT 1"
      )
      .get(threadId);
    const parsed = row ? safeJsonParse(row.item_json) : null;
    return parsed?.text || null;
  });
}

async function pollAppThreadIncremental(threadId, { sinceOrdinal = 0, updatedCursor = 0, initialFetch = true } = {}) {
  return withReadOnlyDb(CODEX_HISTORY_DB, (db) => {
    const turns = db
      .prepare(
        "SELECT turn_id, rollout_ordinal, status, error_json, started_at, completed_at, duration_ms FROM thread_turns WHERE thread_id = ? ORDER BY rollout_ordinal ASC"
      )
      .all(threadId)
      .map((r) => ({ ...r }));

    const ordRow = db
      .prepare(
        "SELECT COALESCE(MAX(rollout_ordinal), 0) AS m, COALESCE(MAX(updated_at_ordinal), 0) AS u FROM thread_items WHERE thread_id = ?"
      )
      .get(threadId);
    const latestOrdinal = Number(ordRow?.m || 0);
    const latestUpdatedOrdinal = Number(ordRow?.u || 0);

    let deltaItems = [];
    if (initialFetch) {
      if (latestOrdinal > sinceOrdinal) {
        const rows = db
          .prepare(
            "SELECT thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, completed_at_ms, item_type, item_json FROM thread_items WHERE thread_id = ? AND rollout_ordinal > ? ORDER BY rollout_ordinal ASC"
          )
          .all(threadId, sinceOrdinal);
        deltaItems = rows.map(summarizeAppItem);
      }
    } else if (latestUpdatedOrdinal > updatedCursor && latestOrdinal > sinceOrdinal) {
      const rows = db
        .prepare(
          "SELECT thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, completed_at_ms, item_type, item_json FROM thread_items WHERE thread_id = ? AND updated_at_ordinal > ? AND rollout_ordinal > ? ORDER BY rollout_ordinal ASC"
        )
        .all(threadId, updatedCursor, sinceOrdinal);
      deltaItems = rows.map(summarizeAppItem);
    }

    const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    const running = Boolean(latestTurn && latestTurn.status === "inProgress");

    return {
      turns,
      turnCount: turns.length,
      latestTurn,
      running,
      latestOrdinal,
      latestUpdatedOrdinal,
      deltaItems,
    };
  });
}

function isAppToolFinished(summary) {
  if (!summary) return false;
  if (summary.type !== "commandExecution" && summary.type !== "mcpToolCall" && summary.type !== "fileChange") {
    return false;
  }
  if (summary.status === "inProgress") return false;
  if (summary.completedAtMs != null) return true;
  if (summary.status === "completed" || summary.status === "failed" || summary.status === "error") return true;
  if (summary.type === "commandExecution" && typeof summary.exitCode === "number") return true;
  if (summary.type === "mcpToolCall" && summary.error != null) return true;
  return false;
}

async function watchAppThread(
  threadId,
  {
    sinceOrdinal = 0,
    prevTurnCount = null,
    timeoutSec = 60,
    stallTimeoutSec = 0,
    errorStreak = 0,
    wakeOnError = false,
    wakeOnFileChange = false,
    pollMs = DEFAULT_APP_POLL_MS,
    butlerGuard = null,
  } = {}
) {
  const safePollMs =
    Number.isFinite(Number(pollMs)) && Number(pollMs) >= 100
      ? Math.floor(Number(pollMs))
      : DEFAULT_APP_POLL_MS;
  const forceCheckMs = Math.min(Math.max(safePollMs * 2, 1000), 3000);
  const deadline = Date.now() + Number(timeoutSec || 60) * 1000;
  const stallTimeoutMs =
    Number.isFinite(Number(stallTimeoutSec)) && Number(stallTimeoutSec) > 0
      ? Number(stallTimeoutSec) * 1000
      : 0;
  const errorStreakThreshold =
    Number.isFinite(Number(errorStreak)) && Number(errorStreak) > 0
      ? Math.floor(Number(errorStreak))
      : 0;

  const itemsByOrdinal = new Map();
  let updatedCursor = 0;
  let initialFetch = true;
  let lastFileSig = null;
  let lastDbCheckAt = 0;
  let lastState = null;
  let lastActivityAt = Date.now();
  let prevLatestUpdatedOrdinal = 0;
  let prevTurnCountSeen = 0;

  const getPrevTurnIds = (turns) => {
    if (prevTurnCount === null || prevTurnCount === undefined || prevTurnCount <= 0 || !Array.isArray(turns)) {
      return null;
    }
    const ids = new Set();
    for (let i = 0; i < Math.min(prevTurnCount, turns.length); i++) {
      if (turns[i]?.turn_id) ids.add(turns[i].turn_id);
    }
    return ids.size > 0 ? ids : null;
  };

  const findRogueButlerItem = (deltaItems, prevTurnIds) => {
    if (!butlerGuard || !Array.isArray(deltaItems) || deltaItems.length === 0) return null;
    const allowedMcp = butlerGuard.allowedMcpTools || new Set();
    const allowedTarget = butlerGuard.allowedSendTargetId || null;
    for (const item of deltaItems) {
      if (prevTurnIds && item.turnId && prevTurnIds.has(item.turnId)) continue;
      if (item.type === "commandExecution" || item.type === "fileChange") {
        return item;
      }
      if (item.type === "mcpToolCall") {
        if (!allowedMcp.has(item.tool)) {
          return item;
        }
        if (
          item.tool === "send_message_to_thread" &&
          allowedTarget &&
          item.arguments?.threadId &&
          item.arguments.threadId !== allowedTarget
        ) {
          return item;
        }
      }
    }
    return null;
  };

  const summarizeCollected = (turns = lastState?.turns) => {
    const prevTurnIds = getPrevTurnIds(turns);
    const items = [...itemsByOrdinal.values()]
      .filter((i) => !(prevTurnIds && i.turnId && prevTurnIds.has(i.turnId)))
      .sort((a, b) => a.ordinal - b.ordinal);
    const toolCalls = items.filter(
      (i) => i.type === "commandExecution" || i.type === "fileChange" || i.type === "mcpToolCall"
    );
    const agentMsgs = items.filter((i) => i.type === "agentMessage");
    const newReply = agentMsgs.length > 0 ? agentMsgs[agentMsgs.length - 1].text : undefined;
    return { items, toolCalls, newReply };
  };

  while (true) {
    const now = Date.now();
    const stallDeadline = stallTimeoutMs > 0 ? lastActivityAt + stallTimeoutMs : Infinity;
    const fileSig = getSqliteFileSignature(CODEX_HISTORY_DB);
    const shouldQueryDb =
      initialFetch ||
      fileSig !== lastFileSig ||
      now - lastDbCheckAt >= forceCheckMs ||
      now >= deadline ||
      now >= stallDeadline;

    if (shouldQueryDb) {
      const wasInitial = initialFetch;
      const state = await pollAppThreadIncremental(threadId, {
        sinceOrdinal,
        updatedCursor,
        initialFetch,
      });
      lastState = state;
      lastFileSig = fileSig;
      lastDbCheckAt = Date.now();
      initialFetch = false;

      if (wasInitial) {
        prevLatestUpdatedOrdinal = state.latestUpdatedOrdinal;
        prevTurnCountSeen = state.turnCount;
      } else if (
        state.latestUpdatedOrdinal > prevLatestUpdatedOrdinal ||
        state.turnCount > prevTurnCountSeen ||
        state.deltaItems.length > 0
      ) {
        lastActivityAt = Date.now();
        prevLatestUpdatedOrdinal = state.latestUpdatedOrdinal;
        prevTurnCountSeen = state.turnCount;
      }

      if (state.latestUpdatedOrdinal > updatedCursor) {
        updatedCursor = state.latestUpdatedOrdinal;
      }
      for (const item of state.deltaItems) {
        itemsByOrdinal.set(item.ordinal, item);
      }

      const targetTurn =
        prevTurnCount !== null && prevTurnCount !== undefined
          ? state.turns[prevTurnCount] || null
          : state.latestTurn;

      if (butlerGuard && state.deltaItems.length > 0) {
        const prevTurnIds = getPrevTurnIds(state.turns);
        const rogueItem = findRogueButlerItem(state.deltaItems, prevTurnIds);
        if (rogueItem) {
          const { items, toolCalls, newReply } = summarizeCollected(state.turns);
          return {
            ok: false,
            reason: "butler_role_drift",
            sessionId: threadId,
            turnCount: state.turnCount,
            latestOrdinal: state.latestOrdinal,
            running: state.running,
            turn: targetTurn,
            rogueItem,
            toolCallsSoFar: toolCalls,
            partialReply: newReply,
            lastReply: newReply,
            items,
          };
        }
      }

      if (targetTurn && targetTurn.status !== "inProgress") {
        const { items, toolCalls, newReply } = summarizeCollected();
        const isErr =
          targetTurn.status === "failed" ||
          targetTurn.status === "error" ||
          Boolean(targetTurn.error_json);
        const isCancelled = targetTurn.status === "interrupted" || targetTurn.status === "cancelled";
        const reason = isErr ? "turn_error" : isCancelled ? "turn_cancelled" : "turn_completed";
        const lastReply = newReply !== undefined ? newReply : await getAppLastAgentReply(threadId);
        return {
          ok: !isErr,
          reason,
          sessionId: threadId,
          turnCount: state.turnCount,
          latestOrdinal: state.latestOrdinal,
          running: false,
          turn: targetTurn,
          toolCallsSoFar: toolCalls,
          lastReply,
          items,
        };
      }

      if (wakeOnFileChange && state.deltaItems.length > 0) {
        const fileChangeItem = state.deltaItems.find((i) => i.type === "fileChange");
        if (fileChangeItem) {
          const { items, toolCalls, newReply } = summarizeCollected();
          return {
            ok: true,
            reason: "file_change",
            sessionId: threadId,
            turnCount: state.turnCount,
            latestOrdinal: state.latestOrdinal,
            running: state.running,
            turn: targetTurn,
            fileChangeItem,
            toolCallsSoFar: toolCalls,
            partialReply: newReply,
            items,
          };
        }
      }

      if (wakeOnError && state.deltaItems.length > 0) {
        const errItem = state.deltaItems.find(isAppItemError);
        if (errItem) {
          const { items, toolCalls, newReply } = summarizeCollected();
          return {
            ok: true,
            reason: "tool_error",
            sessionId: threadId,
            turnCount: state.turnCount,
            latestOrdinal: state.latestOrdinal,
            running: state.running,
            turn: targetTurn,
            errorItem: errItem,
            toolCallsSoFar: toolCalls,
            partialReply: newReply,
            items,
          };
        }
      }

      if (errorStreakThreshold > 0 && state.deltaItems.length > 0) {
        const { items, toolCalls, newReply } = summarizeCollected();
        let streak = 0;
        let streakItems = [];
        for (const item of toolCalls) {
          if (!isAppToolFinished(item)) continue;
          if (isAppItemError(item)) {
            streak += 1;
            streakItems.push(item);
          } else {
            streak = 0;
            streakItems = [];
          }
        }
        if (streak >= errorStreakThreshold) {
          return {
            ok: true,
            reason: "error_streak",
            sessionId: threadId,
            turnCount: state.turnCount,
            latestOrdinal: state.latestOrdinal,
            running: state.running,
            turn: targetTurn,
            errorStreak: streak,
            errorItems: streakItems,
            toolCallsSoFar: toolCalls,
            partialReply: newReply,
            items,
          };
        }
      }
    }

    const nowAfter = Date.now();
    if (stallTimeoutMs > 0 && nowAfter - lastActivityAt >= stallTimeoutMs) {
      const targetTurn =
        prevTurnCount !== null && prevTurnCount !== undefined
          ? lastState.turns[prevTurnCount] || null
          : lastState.latestTurn;
      const { items, toolCalls, newReply } = summarizeCollected();
      return {
        ok: true,
        reason: "stall_timeout",
        stalledForSec: Math.round((nowAfter - lastActivityAt) / 1000),
        sessionId: threadId,
        turnCount: lastState.turnCount,
        latestOrdinal: lastState.latestOrdinal,
        running: lastState.running,
        turn: targetTurn,
        toolCallsSoFar: toolCalls,
        partialReply: newReply,
        items,
      };
    }

    if (nowAfter >= deadline) {
      const targetTurn =
        prevTurnCount !== null && prevTurnCount !== undefined
          ? lastState.turns[prevTurnCount] || null
          : lastState.latestTurn;
      const { items, toolCalls, newReply } = summarizeCollected();
      // Never fall back to getAppLastAgentReply() on timeout — returning a stale reply
      // from a previous turn causes butler dispatch/rotation to misread old thread IDs.
      const lastReply = newReply !== undefined ? newReply : undefined;
      return {
        ok: true,
        reason: "timeout",
        sessionId: threadId,
        turnCount: lastState.turnCount,
        latestOrdinal: lastState.latestOrdinal,
        running: lastState.running,
        turn: targetTurn,
        toolCallsSoFar: toolCalls,
        partialReply: newReply,
        lastReply,
        items,
      };
    }

    const nextWakeAt = stallTimeoutMs > 0 ? Math.min(deadline, lastActivityAt + stallTimeoutMs) : deadline;
    const remainingMs = nextWakeAt - nowAfter;
    if (remainingMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(safePollMs, remainingMs)));
    }
  }
}

export {
  withReadOnlyDb,
  getThreadWriterLockPath,
  isThreadLoadedInDesktop,
  countPendingQueuedItems,
  summarizeAppItem,
  isAppItemError,
  getAppThreadMeta,
  getAppThreadSnapshot,
  extractCreatedThreadsFromItems,
  extractDeletedThreadsFromItems,
  extractSentMessagesFromItems,
  extractFailedMcpCallsFromItems,
  extractCompactJsonFromReply,
  getSqliteFileSignature,
  getAppLastAgentReply,
  pollAppThreadIncremental,
  isAppToolFinished,
  watchAppThread,
};
