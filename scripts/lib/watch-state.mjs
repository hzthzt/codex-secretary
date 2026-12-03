/**
 * watch-state.mjs — Per-session watch cursor & sentinel config persistence.
 */

import fs from "node:fs";
import path from "node:path";
import {
  WATCH_STATE_DIR,
  WATCH_STATE_TTL_MS,
  DEFAULT_WATCH_TIMEOUT_SEC,
  DEFAULT_WATCH_STALL_TIMEOUT_SEC,
  DEFAULT_WATCH_ERROR_STREAK,
  DEFAULT_APP_POLL_MS,
} from "./config.mjs";

function sanitizeSessionFileId(sessionId) {
  return String(sessionId || "").replace(/[^a-zA-Z0-9._-]/g, "_");
}

function getWatchStatePath(sessionId) {
  return path.join(WATCH_STATE_DIR, `${sanitizeSessionFileId(sessionId)}.json`);
}

function readWatchState(sessionId) {
  if (!sessionId) return null;
  const filePath = getWatchStatePath(sessionId);
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function pruneStaleWatchStates(ttlMs = WATCH_STATE_TTL_MS) {
  try {
    if (!fs.existsSync(WATCH_STATE_DIR)) return;
    const now = Date.now();
    for (const name of fs.readdirSync(WATCH_STATE_DIR)) {
      if (!name.endsWith(".json")) continue;
      const full = path.join(WATCH_STATE_DIR, name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > ttlMs) fs.unlinkSync(full);
      } catch {}
    }
  } catch {}
}

function writeWatchState(sessionId, patch) {
  if (!sessionId) return null;
  fs.mkdirSync(WATCH_STATE_DIR, { recursive: true });
  const prev = readWatchState(sessionId) || {};
  const next = {
    ...prev,
    ...patch,
    sessionId,
    updatedAt: new Date().toISOString(),
  };
  const filePath = getWatchStatePath(sessionId);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), "utf8");
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    fs.writeFileSync(filePath, JSON.stringify(next, null, 2), "utf8");
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
  }
  pruneStaleWatchStates();
  return next;
}

function deleteWatchState(sessionId) {
  if (!sessionId) return false;
  const filePath = getWatchStatePath(sessionId);
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
  } catch {}
  return false;
}

function parseOptionalNumberFlag(val) {
  if (val === undefined || val === null || val === true || val === false || val === "") return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

function resolveWatchConfig(sessionId, flags = {}, { mode = "app", defaultTimeoutSec = DEFAULT_WATCH_TIMEOUT_SEC } = {}) {
  const saved = readWatchState(sessionId) || {};
  const explicitTimeout = parseOptionalNumberFlag(flags.timeout);
  const explicitStall = parseOptionalNumberFlag(flags["stall-timeout"]);
  const explicitStreak = parseOptionalNumberFlag(flags["error-streak"]);
  const explicitPollMs = parseOptionalNumberFlag(flags["poll-ms"]);
  const explicitSince = parseOptionalNumberFlag(flags.since);
  const explicitPrevTurns = parseOptionalNumberFlag(flags["prev-turns"]);

  const timeoutSec =
    explicitTimeout !== undefined && explicitTimeout > 0
      ? explicitTimeout
      : Number.isFinite(saved.timeoutSec) && saved.timeoutSec > 0
        ? saved.timeoutSec
        : defaultTimeoutSec;

  const stallTimeoutSec =
    explicitStall !== undefined && explicitStall >= 0
      ? explicitStall
      : Number.isFinite(saved.stallTimeoutSec) && saved.stallTimeoutSec >= 0
        ? saved.stallTimeoutSec
        : DEFAULT_WATCH_STALL_TIMEOUT_SEC;

  const errorStreak =
    explicitStreak !== undefined && explicitStreak >= 0
      ? Math.floor(explicitStreak)
      : Number.isFinite(saved.errorStreak) && saved.errorStreak >= 0
        ? Math.floor(saved.errorStreak)
        : DEFAULT_WATCH_ERROR_STREAK;

  const wakeOnError = flags["no-wake-on-error"]
    ? false
    : flags["wake-on-error"]
      ? true
      : typeof saved.wakeOnError === "boolean"
        ? saved.wakeOnError
        : false;

  const wakeOnFileChange = flags["no-wake-on-file-change"]
    ? false
    : flags["wake-on-file-change"]
      ? true
      : typeof saved.wakeOnFileChange === "boolean"
        ? saved.wakeOnFileChange
        : false;

  const pollMs =
    explicitPollMs !== undefined && explicitPollMs >= 100
      ? Math.floor(explicitPollMs)
      : Number.isFinite(saved.pollMs) && saved.pollMs >= 100
        ? Math.floor(saved.pollMs)
        : DEFAULT_APP_POLL_MS;

  if (mode === "acp") {
    const sinceSeq =
      explicitSince !== undefined && explicitSince >= 0
        ? Math.floor(explicitSince)
        : Number.isFinite(saved.sinceSeq) && saved.sinceSeq >= 0
          ? Math.floor(saved.sinceSeq)
          : 0;
    return {
      mode: "acp",
      sinceSeq,
      timeoutSec,
      stallTimeoutSec,
      errorStreak,
      wakeOnError,
      wakeOnFileChange,
    };
  }

  const sinceOrdinal =
    explicitSince !== undefined && explicitSince >= 0
      ? Math.floor(explicitSince)
      : Number.isFinite(saved.sinceOrdinal) && saved.sinceOrdinal >= 0
        ? Math.floor(saved.sinceOrdinal)
        : 0;

  const prevTurnCount =
    explicitPrevTurns !== undefined && explicitPrevTurns >= 0
      ? Math.floor(explicitPrevTurns)
      : saved.prevTurnCount !== undefined && saved.prevTurnCount !== null && Number.isFinite(saved.prevTurnCount)
        ? Math.floor(saved.prevTurnCount)
        : null;

  return {
    mode: "app",
    sinceOrdinal,
    prevTurnCount,
    timeoutSec,
    stallTimeoutSec,
    errorStreak,
    wakeOnError,
    wakeOnFileChange,
    pollMs,
  };
}

export {
  sanitizeSessionFileId,
  getWatchStatePath,
  readWatchState,
  pruneStaleWatchStates,
  writeWatchState,
  deleteWatchState,
  parseOptionalNumberFlag,
  resolveWatchConfig,
};
