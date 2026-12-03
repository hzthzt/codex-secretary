/**
 * acp-daemon.mjs — Mode B persistent @agentclientprotocol/codex-acp daemon & IPC client.
 */

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import {
  PIPE_PATH,
  LOGS_DIR,
  DAEMON_META_PATH,
  DAEMON_STDERR_LOG,
  DEFAULT_MODE,
  DEFAULT_APPROVAL,
  DEFAULT_TASK_MODEL,
  DEFAULT_TASK_THINKING,
  ensureDirs,
  resolveCodexAcpEntry,
  readCodexProjects,
  resolveProjectTarget,
  resolveCwdInput,
} from "./config.mjs";
import { readButlerConfig } from "./butler.mjs";

class CodexAcpBridgeDaemon extends EventEmitter {
  constructor() {
    super();
    this.child = null;
    this.nextRpcId = 1;
    this.pendingRpc = new Map();
    this.initializedInfo = null;
    this.sessions = new Map(); // sessionId -> SessionRecord
    this.startedAt = new Date().toISOString();
    this.server = null;
  }

  logDaemon(msg) {
    ensureDirs();
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    try {
      fs.appendFileSync(DAEMON_STDERR_LOG, line);
    } catch {}
  }

  async startAcp() {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.initializedInfo;
    }

    const entry = resolveCodexAcpEntry();
    this.logDaemon(`Spawning codex-acp: ${entry} (INITIAL_AGENT_MODE=${DEFAULT_MODE})`);

    const child = spawn(process.execPath, [entry], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        INITIAL_AGENT_MODE: DEFAULT_MODE,
      },
    });
    this.child = child;

    child.stderr.on("data", (chunk) => {
      this.logDaemon(`[codex-acp stderr] ${chunk.toString("utf8").trimEnd()}`);
    });

    child.on("exit", (code, signal) => {
      this.logDaemon(`codex-acp exited (code=${code}, signal=${signal})`);
      for (const [, entry] of this.pendingRpc) {
        entry.reject(new Error(`codex-acp exited unexpectedly (code=${code}, signal=${signal})`));
      }
      this.pendingRpc.clear();
      this.child = null;
      this.initializedInfo = null;
    });

    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => this.handleAcpLine(line));

    this.initializedInfo = await this.rpcRequest("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "antigravity-codex-bridge", version: "1.0.0" },
    });
    this.logDaemon(
      `Initialized codex-acp: ${JSON.stringify(this.initializedInfo?.agentInfo || {})}`
    );
    return this.initializedInfo;
  }

  rpcRequest(method, params) {
    if (!this.child || !this.child.stdin.writable) {
      return Promise.reject(new Error("codex-acp process is not running"));
    }
    const id = this.nextRpcId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      this.pendingRpc.set(id, { resolve, reject, method });
      this.child.stdin.write(JSON.stringify(payload) + "\n");
    });
  }

  rpcNotify(method, params) {
    if (!this.child || !this.child.stdin.writable) {
      throw new Error("codex-acp process is not running");
    }
    const payload = { jsonrpc: "2.0", method, params };
    this.child.stdin.write(JSON.stringify(payload) + "\n");
  }

  rpcRespond(id, result) {
    if (!this.child || !this.child.stdin.writable) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  }

  rpcRespondError(id, code, message) {
    if (!this.child || !this.child.stdin.writable) return;
    this.child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n"
    );
  }

  getOrCreateSession(sessionId, meta = {}) {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = {
        sessionId,
        cwd: meta.cwd || null,
        mode: meta.mode || DEFAULT_MODE,
        model: meta.model || null,
        title: meta.title || null,
        approval: meta.approval || DEFAULT_APPROVAL,
        loading: false,
        replayedCount: 0,
        seq: 0,
        events: [],
        activeTurn: null,
        lastTurn: null,
        pendingPermissions: new Map(), // reqId -> { rpcId, request, createdAt }
        logFile: path.join(LOGS_DIR, `${sessionId}.jsonl`),
      };
      this.sessions.set(sessionId, s);
    } else {
      if (meta.cwd) s.cwd = meta.cwd;
      if (meta.mode) s.mode = meta.mode;
      if (meta.model) s.model = meta.model;
      if (meta.title) s.title = meta.title;
      if (meta.approval) s.approval = meta.approval;
    }
    return s;
  }

  recordEvent(session, type, data = {}) {
    session.seq += 1;
    const ev = {
      seq: session.seq,
      ts: new Date().toISOString(),
      sessionId: session.sessionId,
      type,
      ...data,
    };
    session.events.push(ev);
    if (session.events.length > 1000) {
      session.events.splice(0, session.events.length - 1000);
    }
    try {
      fs.appendFileSync(session.logFile, JSON.stringify(ev) + "\n");
    } catch {}
    this.emit(`session:${session.sessionId}`, ev);
    return ev;
  }

  pickAllowOption(options = []) {
    return (
      options.find((o) => o.optionId === "implement_plan") ||
      options.find((o) => o.kind === "allow_always") ||
      options.find((o) => o.kind === "allow_once") ||
      options.find((o) => /allow|yes|approve|implement/i.test(`${o.kind || ""} ${o.optionId || ""} ${o.name || ""}`)) ||
      options[0]
    );
  }

  pickRejectOption(options = []) {
    return (
      options.find((o) => o.kind === "reject_once") ||
      options.find((o) => o.kind === "reject_always") ||
      options.find((o) => /reject|deny|cancel|no/i.test(`${o.kind || ""} ${o.optionId || ""} ${o.name || ""}`)) ||
      options[options.length - 1]
    );
  }

  handleAcpLine(line) {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.logDaemon(`[non-json stdout] ${line.slice(0, 300)}`);
      return;
    }

    // 1. Response to our outgoing RPC request
    if (msg.id !== undefined && !msg.method) {
      const pending = this.pendingRpc.get(msg.id);
      if (pending) {
        this.pendingRpc.delete(msg.id);
        if (msg.error) {
          const err = new Error(msg.error.message || JSON.stringify(msg.error));
          err.rpcError = msg.error;
          pending.reject(err);
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    // 2. Server-initiated request (e.g. session/request_permission)
    if (msg.id !== undefined && msg.method) {
      if (msg.method === "session/request_permission") {
        const params = msg.params || {};
        const session = this.getOrCreateSession(params.sessionId || "unknown");
        const options = params.options || [];
        const toolCall = params.toolCall || {};

        if (session.approval === "auto") {
          const chosen = this.pickAllowOption(options);
          this.rpcRespond(msg.id, {
            outcome: chosen
              ? { outcome: "selected", optionId: chosen.optionId }
              : { outcome: "cancelled" },
          });
          this.recordEvent(session, "permission_auto_approved", {
            toolCallId: toolCall.toolCallId,
            title: toolCall.title,
            kind: toolCall.kind,
            optionId: chosen?.optionId || null,
          });
        } else {
          const reqId = `perm_${Date.now()}_${msg.id}`;
          session.pendingPermissions.set(reqId, {
            rpcId: msg.id,
            params,
            createdAt: new Date().toISOString(),
          });
          this.recordEvent(session, "permission_required", {
            requestId: reqId,
            toolCallId: toolCall.toolCallId,
            title: toolCall.title,
            kind: toolCall.kind,
            options: options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
          });
        }
        return;
      }

      this.logDaemon(`Unsupported server request: ${msg.method}`);
      this.rpcRespondError(msg.id, -32601, `Method not supported: ${msg.method}`);
      return;
    }

    // 3. Notifications (session/update)
    if (msg.method === "session/update") {
      const sessionId = msg.params?.sessionId;
      const update = msg.params?.update;
      if (!sessionId || !update) return;
      const session = this.getOrCreateSession(sessionId);

      if (session.loading) {
        session.replayedCount += 1;
        return;
      }

      session.lastActivityAt = Date.now();
      this.emit(`activity:${sessionId}`);

      const kind = update.sessionUpdate;
      const turn = session.activeTurn;

      if (kind === "agent_message_chunk") {
        const text = update.content?.text ?? "";
        if (text && turn) turn.replyChunks.push(text);
        return;
      }

      if (kind === "agent_thought_chunk") {
        const text = update.content?.text ?? "";
        if (text && turn) turn.thoughtChunks.push(text);
        return;
      }

      if (kind === "tool_call") {
        const summary = {
          toolCallId: update.toolCallId,
          title: update.title,
          kind: update.kind,
          status: update.status,
        };
        if (turn) turn.toolCalls.push(summary);
        this.recordEvent(session, "tool_call", summary);
        return;
      }

      if (kind === "tool_call_update") {
        const status = update.status;
        const isError = status === "failed" || status === "error";
        if (turn) {
          const existing = turn.toolCalls.find((t) => t.toolCallId === update.toolCallId);
          if (existing) {
            if (status) existing.status = status;
            if (update.title) existing.title = update.title;
          }
        }
        if (isError || status === "completed") {
          this.recordEvent(session, isError ? "tool_error" : "tool_call_done", {
            toolCallId: update.toolCallId,
            title: update.title,
            status,
            contentPreview: update.content ? JSON.stringify(update.content).slice(0, 400) : undefined,
          });
        }
        return;
      }

      if (kind === "plan") {
        this.recordEvent(session, "plan", { entries: update.entries });
        return;
      }

      if (kind === "session_info_update") {
        if (update.title) session.title = update.title;
        if (update.title) {
          this.recordEvent(session, "session_info", { title: update.title });
        }
        return;
      }

      if (kind === "current_mode_update") {
        if (update.currentModeId) session.mode = update.currentModeId;
        this.recordEvent(session, "mode_changed", { mode: session.mode });
        return;
      }

      // Record any other notable updates concisely
      if (kind && !kind.endsWith("_chunk")) {
        this.recordEvent(session, `acp_${kind}`, {
          preview: JSON.stringify(update).slice(0, 400),
        });
      }
    }
  }

  parseModelAndThinkingSpec(modelInput, thinkingInput) {
    let model = typeof modelInput === "string" && modelInput.trim() ? modelInput.trim() : null;
    let thinking = typeof thinkingInput === "string" && thinkingInput.trim() ? thinkingInput.trim() : null;
    if (model) {
      const m = model.match(/^(.+?)\[([^\]]+)\]$/);
      if (m) {
        model = m[1].trim();
        if (!thinking) thinking = m[2].trim();
      }
    }
    return { model, thinking };
  }

  resolveDesiredTaskModelAndThinking(req, { fallbackToDefaults = true } = {}) {
    const explicit = this.parseModelAndThinkingSpec(req.model, req.thinking);
    if (!fallbackToDefaults) return explicit;
    const butlerCfg = readButlerConfig();
    const fallbackModel = DEFAULT_TASK_MODEL || butlerCfg?.defaultTaskModel || null;
    const fallbackThinking = DEFAULT_TASK_THINKING || butlerCfg?.defaultTaskThinking || null;
    const fb = this.parseModelAndThinkingSpec(fallbackModel, fallbackThinking);
    return {
      model: explicit.model || fb.model,
      thinking: explicit.thinking || fb.thinking,
    };
  }

  extractModelAndThinkingFromAcp(res) {
    const parsedFromModelId = this.parseModelAndThinkingSpec(res?.models?.currentModelId || null, null);
    let model = parsedFromModelId.model;
    let thinking = parsedFromModelId.thinking;
    if (Array.isArray(res?.configOptions)) {
      const mOpt = res.configOptions.find((o) => o.id === "model");
      const rOpt = res.configOptions.find((o) => o.id === "reasoning_effort");
      if (mOpt?.currentValue) model = String(mOpt.currentValue);
      if (rOpt?.currentValue) thinking = String(rOpt.currentValue);
    }
    return {
      model,
      thinking,
      modelId: model && thinking ? `${model}[${thinking}]` : model || res?.models?.currentModelId || null,
    };
  }

  async applySessionModelAndThinking(sessionId, desired, initialState = {}) {
    let { model: curModel, thinking: curThinking, modelId: curModelId } = initialState;
    const targetModel = desired?.model || null;
    const targetThinking = desired?.thinking || null;
    if (!targetModel && !targetThinking) {
      return { model: curModel || null, thinking: curThinking || null, modelId: curModelId || null };
    }

    let latestConfigOptions = null;
    try {
      if (targetModel && targetModel !== curModel) {
        const optRes = await this.rpcRequest("session/set_config_option", {
          sessionId,
          configId: "model",
          value: targetModel,
        });
        latestConfigOptions = optRes?.configOptions || latestConfigOptions;
        curModel = targetModel;
      }
      if (targetThinking && targetThinking !== curThinking) {
        const optRes = await this.rpcRequest("session/set_config_option", {
          sessionId,
          configId: "reasoning_effort",
          value: targetThinking,
        });
        latestConfigOptions = optRes?.configOptions || latestConfigOptions;
        curThinking = targetThinking;
      }
      if (latestConfigOptions) {
        return this.extractModelAndThinkingFromAcp({ configOptions: latestConfigOptions });
      }
      return {
        model: curModel || null,
        thinking: curThinking || null,
        modelId: curModel && curThinking ? `${curModel}[${curThinking}]` : curModel || curModelId || null,
      };
    } catch (err) {
      if (err?.rpcError?.code === -32601 && (targetModel || curModel)) {
        const legacyModel = targetModel || curModel;
        const legacyEffort = targetThinking || curThinking;
        const legacyId = legacyEffort ? `${legacyModel}[${legacyEffort}]` : legacyModel;
        await this.rpcRequest("session/set_model", { sessionId, modelId: legacyId });
        return { model: legacyModel, thinking: legacyEffort || null, modelId: legacyId };
      }
      throw err;
    }
  }

  async handleCommand(req) {
    const cmd = req.cmd;

    if (cmd === "ping") {
      return {
        ok: true,
        pid: process.pid,
        startedAt: this.startedAt,
        acpRunning: Boolean(this.child && this.child.exitCode === null),
        agentInfo: this.initializedInfo?.agentInfo || null,
        sessionCount: this.sessions.size,
      };
    }

    if (cmd === "stop") {
      setTimeout(() => this.shutdown(), 50);
      return { ok: true, message: "Daemon shutting down" };
    }

    if (cmd === "projects") {
      return { ok: true, projects: readCodexProjects() };
    }

    await this.startAcp();

    if (cmd === "list") {
      const target = req.cwd ? resolveProjectTarget(req.cwd, req.callerCwd) : null;
      const requestedCwd = target ? target.cwd : undefined;
      const sessions = [];
      let cursor = undefined;
      const maxPages = req.maxPages || 5;
      for (let i = 0; i < maxPages; i++) {
        const params = {};
        if (requestedCwd) params.cwd = requestedCwd;
        if (cursor) params.cursor = cursor;
        const res = await this.rpcRequest("session/list", params);
        if (Array.isArray(res?.sessions)) sessions.push(...res.sessions);
        if (!res?.nextCursor) break;
        cursor = res.nextCursor;
      }
      return {
        ok: true,
        cwd: requestedCwd || null,
        matchedProject: target?.matchedProject || null,
        count: sessions.length,
        sessions,
      };
    }

    if (cmd === "new") {
      const target = resolveProjectTarget(req.cwd, req.callerCwd);
      const cwd = target.cwd;
      const res = await this.rpcRequest("session/new", {
        cwd,
        mcpServers: [],
      });
      const sessionId = res.sessionId;
      const desiredMode = req.mode || DEFAULT_MODE;
      let activeMode = res.modes?.currentModeId || desiredMode;
      if (desiredMode && activeMode !== desiredMode) {
        await this.rpcRequest("session/set_mode", { sessionId, modeId: desiredMode });
        activeMode = desiredMode;
      }
      const initialModelState = this.extractModelAndThinkingFromAcp(res);
      const desiredModelSpec = this.resolveDesiredTaskModelAndThinking(req, { fallbackToDefaults: true });
      const appliedModel = await this.applySessionModelAndThinking(sessionId, desiredModelSpec, initialModelState);
      const session = this.getOrCreateSession(sessionId, {
        cwd,
        mode: activeMode,
        model: appliedModel.modelId || res.models?.currentModelId || null,
        approval: req.approval || DEFAULT_APPROVAL,
      });
      session.thinking = appliedModel.thinking || null;
      this.recordEvent(session, "session_created", {
        cwd,
        matchType: target.matchType,
        matchedProject: target.matchedProject,
        mode: session.mode,
        model: session.model,
        thinking: session.thinking,
        approval: session.approval,
      });
      return {
        ok: true,
        sessionId,
        cwd,
        matchType: target.matchType,
        matchedProject: target.matchedProject,
        mode: session.mode,
        model: session.model,
        thinking: session.thinking,
        approval: session.approval,
        availableModes: res.modes?.availableModes?.map((m) => m.id) || [],
        logFile: session.logFile,
      };
    }

    if (cmd === "load") {
      const sessionId = req.sessionId;
      if (!sessionId) throw new Error("Missing sessionId");
      let cwd = req.cwd ? resolveCwdInput(req.cwd, req.callerCwd) : null;

      // Auto-discover cwd from session/list if not explicitly supplied
      if (!cwd) {
        let cursor = undefined;
        for (let i = 0; i < 10; i++) {
          const listRes = await this.rpcRequest("session/list", cursor ? { cursor } : {});
          const found = (listRes?.sessions || []).find((s) => s.sessionId === sessionId);
          if (found) {
            cwd = found.cwd;
            break;
          }
          if (!listRes?.nextCursor) break;
          cursor = listRes.nextCursor;
        }
      }
      if (!cwd) cwd = resolveCwdInput(null, req.callerCwd);

      const existed = this.sessions.has(sessionId);
      const session = this.getOrCreateSession(sessionId, {
        cwd,
        approval: req.approval || DEFAULT_APPROVAL,
      });
      session.loading = true;
      session.replayedCount = 0;
      try {
        const res = await this.rpcRequest("session/load", {
          sessionId,
          cwd,
          mcpServers: [],
        });
        session.mode = res?.modes?.currentModeId || session.mode;
        const initialModelState = this.extractModelAndThinkingFromAcp(res);
        session.model = initialModelState.modelId || session.model;
        session.thinking = initialModelState.thinking || session.thinking || null;
        if (req.mode && session.mode !== req.mode) {
          await this.rpcRequest("session/set_mode", { sessionId, modeId: req.mode });
          session.mode = req.mode;
        }
        const explicitModelSpec = this.resolveDesiredTaskModelAndThinking(req, { fallbackToDefaults: false });
        if (explicitModelSpec.model || explicitModelSpec.thinking) {
          const appliedModel = await this.applySessionModelAndThinking(
            sessionId,
            explicitModelSpec,
            initialModelState
          );
          session.model = appliedModel.modelId || session.model;
          session.thinking = appliedModel.thinking || session.thinking;
        }
        this.recordEvent(session, "session_loaded", {
          cwd,
          mode: session.mode,
          model: session.model,
          thinking: session.thinking,
          replayedCount: session.replayedCount,
        });
        return {
          ok: true,
          sessionId,
          cwd,
          mode: session.mode,
          model: session.model,
          thinking: session.thinking,
          approval: session.approval,
          replayedCount: session.replayedCount,
          logFile: session.logFile,
        };
      } catch (err) {
        if (!existed) this.sessions.delete(sessionId);
        if (err?.rpcError?.data?.reason === "thread_active_writer") {
          const wrapped = new Error(
            `Session ${sessionId} is locked by another Codex client (e.g. Codex Desktop App). Close it there, create a new session, or use: codex-bridge.mjs queue ${sessionId} --text "..."`
          );
          wrapped.rpcError = err.rpcError;
          throw wrapped;
        }
        throw err;
      } finally {
        session.loading = false;
      }
    }

    if (cmd === "mode") {
      const { sessionId, mode } = req;
      const session = this.sessions.get(sessionId);
      if (!session) throw new Error(`Session ${sessionId} is not loaded in daemon. Run 'load' or 'new' first.`);
      await this.rpcRequest("session/set_mode", { sessionId, modeId: mode });
      session.mode = mode;
      this.recordEvent(session, "mode_changed", { mode });
      return { ok: true, sessionId, mode };
    }

    if (cmd === "model") {
      const { sessionId } = req;
      const session = this.sessions.get(sessionId);
      if (!session) throw new Error(`Session ${sessionId} is not loaded in daemon. Run 'load' or 'new' first.`);
      const desired = this.parseModelAndThinkingSpec(req.model, req.thinking);
      if (!desired.model && !desired.thinking) {
        throw new Error("Usage: codex-bridge.mjs model <sessionId> <model> [--thinking <level>]");
      }
      const current = this.parseModelAndThinkingSpec(session.model, session.thinking);
      const applied = await this.applySessionModelAndThinking(sessionId, desired, {
        ...current,
        modelId: session.model,
      });
      session.model = applied.modelId || session.model;
      session.thinking = applied.thinking || session.thinking || null;
      this.recordEvent(session, "model_changed", { model: session.model, thinking: session.thinking });
      return { ok: true, sessionId, model: session.model, thinking: session.thinking };
    }

    if (cmd === "approval") {
      const { sessionId, approval } = req;
      const session = this.sessions.get(sessionId);
      if (!session) throw new Error(`Session ${sessionId} is not loaded in daemon.`);
      if (!["auto", "manual"].includes(approval)) throw new Error("approval must be 'auto' or 'manual'");
      session.approval = approval;
      return { ok: true, sessionId, approval };
    }

    if (cmd === "send" || cmd === "ask") {
      const { sessionId, text } = req;
      if (!sessionId || !text) throw new Error("Missing sessionId or text");
      let session = this.sessions.get(sessionId);
      if (!session) {
        // Convenience: auto-load if not yet loaded
        await this.handleCommand({ cmd: "load", sessionId, cwd: req.cwd, mode: req.mode, model: req.model, thinking: req.thinking });
        session = this.sessions.get(sessionId);
      }
      if (session.activeTurn && session.activeTurn.status === "running") {
        throw new Error(
          `Session ${sessionId} already has an active running turn (${session.activeTurn.turnId}). Use 'steer' to inject mid-turn instructions or 'cancel' to abort.`
        );
      }

      const turnId = `turn_${Date.now()}`;
      const turn = {
        turnId,
        prompt: text,
        status: "running",
        startedAt: new Date().toISOString(),
        endedAt: null,
        replyChunks: [],
        thoughtChunks: [],
        toolCalls: [],
        stopReason: null,
        usage: null,
        error: null,
      };
      session.activeTurn = turn;
      const startEv = this.recordEvent(session, "turn_started", {
        turnId,
        promptPreview: text.slice(0, 300),
      });

      const promptPromise = this.rpcRequest("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text }],
      })
        .then((res) => {
          turn.status = res?.stopReason === "cancelled" ? "cancelled" : "completed";
          turn.endedAt = new Date().toISOString();
          turn.stopReason = res?.stopReason || "end_turn";
          turn.usage = res?.usage || null;
          turn.reply = turn.replyChunks.join("");
          turn.thought = turn.thoughtChunks.join("");
          session.lastTurn = turn;
          if (session.activeTurn === turn) session.activeTurn = null;
          this.recordEvent(session, turn.status === "cancelled" ? "turn_cancelled" : "turn_completed", {
            turnId,
            stopReason: turn.stopReason,
            usage: turn.usage,
            toolCallCount: turn.toolCalls.length,
            reply: turn.reply,
          });
          return turn;
        })
        .catch((err) => {
          turn.status = "error";
          turn.endedAt = new Date().toISOString();
          turn.error = err.message;
          turn.reply = turn.replyChunks.join("");
          session.lastTurn = turn;
          if (session.activeTurn === turn) session.activeTurn = null;
          this.recordEvent(session, "turn_error", {
            turnId,
            error: err.message,
            rpcError: err.rpcError,
            partialReply: turn.reply,
          });
          return turn;
        });

      if (cmd === "send") {
        // Detach promise errors (handled above) and return immediately
        return {
          ok: true,
          sessionId,
          turnId,
          seq: startEv.seq,
          status: "running",
          logFile: session.logFile,
        };
      }

      // cmd === "ask": wait for completion
      const done = await promptPromise;
      return {
        ok: done.status !== "error",
        sessionId,
        turnId: done.turnId,
        status: done.status,
        stopReason: done.stopReason,
        reply: done.reply,
        thought: done.thought || undefined,
        toolCalls: done.toolCalls,
        usage: done.usage,
        error: done.error || undefined,
      };
    }

    if (cmd === "steer") {
      const { sessionId, text } = req;
      if (!sessionId || !text) throw new Error("Missing sessionId or text");
      const session = this.sessions.get(sessionId);
      if (!session) throw new Error(`Session ${sessionId} is not loaded in daemon.`);
      const res = await this.rpcRequest("_session/steering", {
        sessionId,
        prompt: [{ type: "text", text }],
      });
      const ev = this.recordEvent(session, "steered", {
        text: text.slice(0, 500),
        result: res,
      });
      return { ok: true, sessionId, seq: ev.seq, result: res };
    }

    if (cmd === "cancel") {
      const { sessionId } = req;
      if (!sessionId) throw new Error("Missing sessionId");
      const session = this.sessions.get(sessionId);
      if (!session) throw new Error(`Session ${sessionId} is not loaded in daemon.`);
      this.rpcNotify("session/cancel", { sessionId });
      const ev = this.recordEvent(session, "cancel_requested", {});
      return { ok: true, sessionId, seq: ev.seq };
    }

    if (cmd === "approve" || cmd === "reject") {
      const { sessionId, requestId, optionId } = req;
      const session = this.sessions.get(sessionId);
      if (!session) throw new Error(`Session ${sessionId} is not loaded in daemon.`);
      const entry = requestId
        ? session.pendingPermissions.get(requestId)
        : session.pendingPermissions.values().next().value;
      if (!entry) throw new Error("No matching pending permission request");
      const actualReqId =
        requestId || [...session.pendingPermissions.entries()].find(([, v]) => v === entry)?.[0];
      const options = entry.params?.options || [];
      let chosen;
      if (optionId) {
        chosen = options.find((o) => o.optionId === optionId);
      } else if (cmd === "approve") {
        chosen = this.pickAllowOption(options);
      } else {
        chosen = this.pickRejectOption(options);
      }
      this.rpcRespond(entry.rpcId, {
        outcome: chosen
          ? { outcome: "selected", optionId: chosen.optionId }
          : { outcome: "cancelled" },
      });
      session.pendingPermissions.delete(actualReqId);
      this.recordEvent(session, cmd === "approve" ? "permission_approved" : "permission_rejected", {
        requestId: actualReqId,
        optionId: chosen?.optionId || null,
      });
      return { ok: true, sessionId, requestId: actualReqId, optionId: chosen?.optionId || null };
    }

    if (cmd === "status") {
      if (req.sessionId) {
        const s = this.sessions.get(req.sessionId);
        if (!s) return { ok: false, error: `Session ${req.sessionId} is not loaded in daemon` };
        return { ok: true, session: this.summarizeSession(s) };
      }
      return {
        ok: true,
        pid: process.pid,
        startedAt: this.startedAt,
        sessions: [...this.sessions.values()].map((s) => this.summarizeSession(s)),
      };
    }

    if (cmd === "log") {
      const s = this.sessions.get(req.sessionId);
      if (!s) throw new Error(`Session ${req.sessionId} is not loaded in daemon.`);
      const since = Number(req.since || 0);
      let events = s.events.filter((e) => e.seq > since);
      if (req.tail) events = events.slice(-Number(req.tail));
      return {
        ok: true,
        sessionId: s.sessionId,
        latestSeq: s.seq,
        running: Boolean(s.activeTurn),
        partialReply: s.activeTurn ? s.activeTurn.replyChunks.join("") : undefined,
        events,
      };
    }

    if (cmd === "watch") {
      const s = this.sessions.get(req.sessionId);
      if (!s) throw new Error(`Session ${req.sessionId} is not loaded in daemon.`);
      const since = Number(req.since || 0);
      const timeoutMs = Number(req.timeoutSec || 60) * 1000;
      const stallTimeoutMs =
        Number.isFinite(Number(req.stallTimeoutSec)) && Number(req.stallTimeoutSec) > 0
          ? Number(req.stallTimeoutSec) * 1000
          : 0;
      const errorStreakThreshold =
        Number.isFinite(Number(req.errorStreak)) && Number(req.errorStreak) > 0
          ? Math.floor(Number(req.errorStreak))
          : 0;
      const wakeOnFileChange = Boolean(req.wakeOnFileChange);
      const wakeTypes = new Set([
        "turn_completed",
        "turn_cancelled",
        "turn_error",
        "permission_required",
      ]);
      if (req.wakeOnError) wakeTypes.add("tool_error");

      const isAcpFileChangeEvent = (ev) => {
        if (!ev || ev.type !== "tool_call") return false;
        const k = String(ev.kind || "").toLowerCase();
        if (k === "edit" || k === "write" || k === "delete" || k === "move") return true;
        const title = String(ev.title || "").toLowerCase();
        return /\b(apply_patch|write_file|edit_file|create_file|delete_file)\b/.test(title);
      };

      const already = s.events.filter((e) => e.seq > since);
      let consecutiveErrors = 0;
      let streakEvents = [];
      let alreadyTrigger = null;
      let alreadyExtra = {};

      for (const ev of already) {
        if (wakeTypes.has(ev.type)) {
          alreadyTrigger = ev.type;
          break;
        }
        if (wakeOnFileChange && isAcpFileChangeEvent(ev)) {
          alreadyTrigger = "file_change";
          alreadyExtra = { fileChangeEvent: ev };
          break;
        }
        if (ev.type === "tool_error") {
          consecutiveErrors += 1;
          streakEvents.push(ev);
          if (errorStreakThreshold > 0 && consecutiveErrors >= errorStreakThreshold) {
            alreadyTrigger = "error_streak";
            alreadyExtra = { errorStreak: consecutiveErrors, errorEvents: streakEvents };
            break;
          }
        } else if (ev.type === "tool_call_done") {
          consecutiveErrors = 0;
          streakEvents = [];
        }
      }

      if (alreadyTrigger || (!s.activeTurn && already.length > 0 && s.lastTurn)) {
        return {
          ok: true,
          reason: alreadyTrigger || "idle",
          sessionId: s.sessionId,
          latestSeq: s.seq,
          running: Boolean(s.activeTurn),
          toolCallsSoFar: s.activeTurn ? s.activeTurn.toolCalls : s.lastTurn?.toolCalls || [],
          events: already,
          partialReply: s.activeTurn ? s.activeTurn.replyChunks.join("") : undefined,
          lastReply: !s.activeTurn ? s.lastTurn?.reply : undefined,
          ...alreadyExtra,
        };
      }

      return new Promise((resolve) => {
        const collected = [...already];
        let done = false;
        let lastActivityAt = Date.now();
        let stallTimer = null;

        const finish = (reason, extra = {}) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (stallTimer) clearTimeout(stallTimer);
          this.off(`session:${s.sessionId}`, onEvent);
          this.off(`activity:${s.sessionId}`, onActivity);
          resolve({
            ok: true,
            reason,
            sessionId: s.sessionId,
            latestSeq: s.seq,
            running: Boolean(s.activeTurn),
            toolCallsSoFar: s.activeTurn ? s.activeTurn.toolCalls : s.lastTurn?.toolCalls || [],
            partialReply: s.activeTurn ? s.activeTurn.replyChunks.join("") : undefined,
            lastReply: !s.activeTurn ? s.lastTurn?.reply : undefined,
            events: collected,
            ...extra,
          });
        };

        const armStallTimer = () => {
          if (stallTimeoutMs <= 0) return;
          if (stallTimer) clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            finish("stall_timeout", {
              stalledForSec: Math.round((Date.now() - lastActivityAt) / 1000),
            });
          }, stallTimeoutMs);
        };

        const onActivity = () => {
          lastActivityAt = Date.now();
          armStallTimer();
        };

        const onEvent = (ev) => {
          if (ev.seq <= since) return;
          collected.push(ev);
          onActivity();
          if (wakeTypes.has(ev.type)) {
            finish(ev.type);
            return;
          }
          if (wakeOnFileChange && isAcpFileChangeEvent(ev)) {
            finish("file_change", { fileChangeEvent: ev });
            return;
          }
          if (ev.type === "tool_error") {
            consecutiveErrors += 1;
            streakEvents.push(ev);
            if (errorStreakThreshold > 0 && consecutiveErrors >= errorStreakThreshold) {
              finish("error_streak", {
                errorStreak: consecutiveErrors,
                errorEvents: streakEvents,
              });
            }
          } else if (ev.type === "tool_call_done") {
            consecutiveErrors = 0;
            streakEvents = [];
          }
        };

        this.on(`session:${s.sessionId}`, onEvent);
        this.on(`activity:${s.sessionId}`, onActivity);
        armStallTimer();
        const timer = setTimeout(() => finish("timeout"), timeoutMs);
      });
    }

    throw new Error(`Unknown command: ${cmd}`);
  }

  summarizeSession(s) {
    return {
      sessionId: s.sessionId,
      cwd: s.cwd,
      title: s.title,
      mode: s.mode,
      model: s.model,
      approval: s.approval,
      seq: s.seq,
      logFile: s.logFile,
      running: Boolean(s.activeTurn),
      activeTurn: s.activeTurn
        ? {
            turnId: s.activeTurn.turnId,
            startedAt: s.activeTurn.startedAt,
            toolCallCount: s.activeTurn.toolCalls.length,
            recentToolCalls: s.activeTurn.toolCalls.slice(-5),
            partialReplyPreview: s.activeTurn.replyChunks.join("").slice(-500),
          }
        : null,
      pendingPermissions: [...s.pendingPermissions.entries()].map(([id, v]) => ({
        requestId: id,
        title: v.params?.toolCall?.title,
        kind: v.params?.toolCall?.kind,
        options: v.params?.options?.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
      })),
      lastTurn: s.lastTurn
        ? {
            turnId: s.lastTurn.turnId,
            status: s.lastTurn.status,
            stopReason: s.lastTurn.stopReason,
            endedAt: s.lastTurn.endedAt,
            replyPreview: (s.lastTurn.reply || "").slice(0, 500),
          }
        : null,
    };
  }

  async serve() {
    ensureDirs();
    if (process.platform !== "win32" && fs.existsSync(PIPE_PATH)) {
      try {
        fs.unlinkSync(PIPE_PATH);
      } catch {}
    }

    await this.startAcp();

    this.server = net.createServer((socket) => {
      socket.on("error", () => {});
      const rl = readline.createInterface({ input: socket });
      rl.on("error", () => {});
      rl.on("line", async (line) => {
        if (!line.trim()) return;
        let req;
        try {
          req = JSON.parse(line);
        } catch (e) {
          socket.write(JSON.stringify({ ok: false, error: `Invalid JSON: ${e.message}` }) + "\n");
          return;
        }
        try {
          const result = await this.handleCommand(req);
          if (!socket.destroyed) socket.write(JSON.stringify(result) + "\n");
        } catch (err) {
          if (!socket.destroyed) {
            socket.write(
              JSON.stringify({
                ok: false,
                error: err.message,
                rpcError: err.rpcError || undefined,
              }) + "\n"
            );
          }
        }
      });
    });

    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(PIPE_PATH, resolve);
    });

    fs.writeFileSync(
      DAEMON_META_PATH,
      JSON.stringify(
        {
          pid: process.pid,
          pipe: PIPE_PATH,
          startedAt: this.startedAt,
          defaultMode: DEFAULT_MODE,
          defaultApproval: DEFAULT_APPROVAL,
          agentInfo: this.initializedInfo?.agentInfo || null,
        },
        null,
        2
      )
    );
    this.logDaemon(`Bridge daemon listening on ${PIPE_PATH} (pid=${process.pid})`);
    console.log(
      JSON.stringify({
        ok: true,
        event: "daemon_ready",
        pid: process.pid,
        pipe: PIPE_PATH,
        defaultMode: DEFAULT_MODE,
        defaultApproval: DEFAULT_APPROVAL,
        agentInfo: this.initializedInfo?.agentInfo || null,
      })
    );

    process.on("SIGINT", () => this.shutdown());
    process.on("SIGTERM", () => this.shutdown());
  }

  shutdown() {
    this.logDaemon("Shutting down bridge daemon...");
    try {
      if (this.server) this.server.close();
    } catch {}
    try {
      if (this.child) {
        this.child.stdin.end();
        this.child.kill();
      }
    } catch {}
    try {
      if (fs.existsSync(DAEMON_META_PATH)) fs.unlinkSync(DAEMON_META_PATH);
    } catch {}
    process.exit(0);
  }
}

// ============================================================================
// IPC Client helpers
// ============================================================================

function sendIpc(payload, timeoutMs = 0) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(PIPE_PATH);
    let settled = false;
    let timer = null;

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new Error(`IPC timeout after ${timeoutMs}ms`));
        }
      }, timeoutMs);
    }

    const done = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket.end();
      if (err) reject(err);
      else resolve(val);
    };

    socket.on("error", (err) => done(err));
    socket.on("connect", () => {
      const rl = readline.createInterface({ input: socket });
      rl.on("error", (err) => done(err));
      rl.once("line", (line) => {
        rl.close();
        try {
          done(null, JSON.parse(line));
        } catch (e) {
          done(new Error(`Invalid daemon response: ${line}`));
        }
      });
      socket.write(JSON.stringify(payload) + "\n");
    });
  });
}

async function ensureDaemonRunning() {
  try {
    const pong = await sendIpc({ cmd: "ping" }, 2000);
    if (pong?.ok) return pong;
  } catch {}

  ensureDirs();
  const scriptPath = path.resolve(process.argv[1]);
  const child = spawn(process.execPath, [scriptPath, "daemon", "run"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env },
  });
  child.unref();

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const pong = await sendIpc({ cmd: "ping" }, 1500);
      if (pong?.ok) return pong;
    } catch {}
  }
  throw new Error(`Failed to start codex-bridge daemon within 15s. Check ${DAEMON_STDERR_LOG}`);
}

// ============================================================================
// CLI argument parsing & execution
// ============================================================================

export { CodexAcpBridgeDaemon, sendIpc, ensureDaemonRunning };
