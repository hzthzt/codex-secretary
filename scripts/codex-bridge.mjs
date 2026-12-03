#!/usr/bin/env node
/**
 * codex-bridge.mjs — Persistent ACP bridge daemon & Desktop App Soft-Takeover CLI for Codex
 *
 * Thin CLI entrypoint delegating to modular subsystems under ./lib/:
 *   - ./lib/config.mjs        Paths, env defaults, binary/project resolution, CLI helpers
 *   - ./lib/watch-state.mjs   Per-session watch cursor & sentinel config persistence
 *   - ./lib/desktop-store.mjs Read-only SQLite WAL inspection, lock checks, reactive app watcher
 *   - ./lib/butler.mjs        Desktop butler registry, health checks, AGENTS.md guardrail, dispatch & rotation
 *   - ./lib/acp-daemon.mjs    Mode B persistent @agentclientprotocol/codex-acp daemon & IPC client
 *   - ./lib/app-commands.mjs  Mode A Desktop App soft-takeover (`app ...`) command router
 */

import {
  readCodexProjects,
  resolveProjectTarget,
  parseFlags,
  readTextInput,
  runCodexQueueFallback,
} from "./lib/config.mjs";
import { writeWatchState, resolveWatchConfig } from "./lib/watch-state.mjs";
import { CodexAcpBridgeDaemon, sendIpc, ensureDaemonRunning } from "./lib/acp-daemon.mjs";
import { handleAppCommand } from "./lib/app-commands.mjs";

function printHelp() {
  console.log(`codex-bridge.mjs — Persistent ACP bridge & Desktop App Soft-Takeover CLI for Codex

Usage (ACP Full-Control Mode):
  node codex-bridge.mjs projects
  node codex-bridge.mjs resolve [dir-or-project]
  node codex-bridge.mjs daemon <status|start|stop|restart|run>
  node codex-bridge.mjs list [--cwd <dir-or-project>]
  node codex-bridge.mjs new [--cwd <dir-or-project>] [--mode agent-full-access] [--model <m>] [--thinking <level>] [--approval auto|manual]
  node codex-bridge.mjs load <sessionId> [--cwd <dir-or-project>] [--mode <mode>] [--model <m>] [--thinking <level>] [--approval auto|manual]
  node codex-bridge.mjs ask <sessionId> (--text "..." | --text-file <file> | --stdin)
  node codex-bridge.mjs send <sessionId> (--text "..." | --text-file <file> | --stdin)
  node codex-bridge.mjs watch <sessionId> [--since <seq>] [--timeout <sec>] [--stall-timeout <sec>] [--error-streak <n>] [--wake-on-file-change|--no-wake-on-file-change] [--wake-on-error|--no-wake-on-error]
  node codex-bridge.mjs steer <sessionId> (--text "..." | --text-file <file> | --stdin)
  node codex-bridge.mjs cancel <sessionId>
  node codex-bridge.mjs status [sessionId]
  node codex-bridge.mjs log <sessionId> [--since <seq>] [--tail <n>]
  node codex-bridge.mjs mode <sessionId> <read-only|workspace-write|agent|agent-full-access>
  node codex-bridge.mjs model <sessionId> <model> [--thinking <low|medium|high|xhigh>]
  node codex-bridge.mjs approval <sessionId> <auto|manual>
  node codex-bridge.mjs approve <sessionId> [requestId] [--option <optionId>]
  node codex-bridge.mjs reject <sessionId> [requestId] [--option <optionId>]
  node codex-bridge.mjs queue <sessionId> (--text "..." | --text-file <file> | --stdin) [--cwd <dir-or-project>]

Usage (Desktop App Soft-Takeover Mode — Instant Sidebar Visibility):
  node codex-bridge.mjs app butler [status | list | set <threadId> [--cwd <project>] | rotate [--delete-old] [--timeout <sec>] [--force-queue] | prune [threadId] [--cli-only] [--force-queue]]
  node codex-bridge.mjs app new [--cwd <dir-or-project>] [--title "..."] [--model <m>] [--thinking <low|medium|high>] [--rotate | --no-rotate] [--keep-retired] [--timeout <sec>] [--force-queue] [--inline-prompt] (--text "..." | --stdin)
  node codex-bridge.mjs app steer <sessionId> [--model <m>] [--thinking <low|medium|high|xhigh>] [--rotate | --no-rotate] [--keep-retired] [--timeout <sec>] [--force-queue] (--text "..." | --text-file <file> | --stdin)
  node codex-bridge.mjs app send <sessionId> (--text "..." | --text-file <file> | --stdin) [--cwd <dir-or-project>]
  node codex-bridge.mjs app ask <sessionId> (--text "..." | --text-file <file> | --stdin) [--cwd <dir-or-project>] [--timeout <sec>] [--stall-timeout <sec>] [--error-streak <n>] [--wake-on-file-change|--no-wake-on-file-change] [--poll-ms <ms>]
  node codex-bridge.mjs app watch <sessionId> [--since <ordinal>] [--prev-turns <n>] [--timeout <sec>] [--stall-timeout <sec>] [--error-streak <n>] [--wake-on-file-change|--no-wake-on-file-change] [--wake-on-error|--no-wake-on-error] [--poll-ms <ms>]
  node codex-bridge.mjs app status <sessionId> [--tail <n>]
  node codex-bridge.mjs app read <sessionId> [--since <ordinal> | --tail <n>]
  node codex-bridge.mjs app delete <sessionId> [--cli] [--timeout <sec>] [--force-queue]
  node codex-bridge.mjs app refresh [--cwd <dir-or-project>] [--rotate | --no-rotate] [--timeout <sec>] [--force-queue]
`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    printHelp();
    return;
  }

  const command = args[0];
  const { positional, flags } = parseFlags(args.slice(1));
  const callerCwd = process.cwd();

  if (command === "projects") {
    console.log(JSON.stringify({ ok: true, projects: readCodexProjects() }, null, 2));
    return;
  }

  if (command === "resolve") {
    const resolved = resolveProjectTarget(positional[0] || flags.cwd, callerCwd);
    console.log(JSON.stringify({ ok: true, callerCwd, ...resolved }, null, 2));
    return;
  }

  if (command === "daemon") {
    const sub = positional[0] || "status";
    if (sub === "run") {
      const daemon = new CodexAcpBridgeDaemon();
      await daemon.serve();
      return;
    }
    if (sub === "start") {
      const info = await ensureDaemonRunning();
      console.log(JSON.stringify(info, null, 2));
      return;
    }
    if (sub === "status") {
      try {
        const info = await sendIpc({ cmd: "ping" }, 2000);
        console.log(JSON.stringify(info, null, 2));
      } catch {
        console.log(JSON.stringify({ ok: false, running: false }, null, 2));
      }
      return;
    }
    if (sub === "stop") {
      try {
        const res = await sendIpc({ cmd: "stop" }, 3000);
        console.log(JSON.stringify(res, null, 2));
      } catch {
        console.log(JSON.stringify({ ok: true, message: "Daemon was not running" }, null, 2));
      }
      return;
    }
    if (sub === "restart") {
      try {
        await sendIpc({ cmd: "stop" }, 2000);
      } catch {}
      await new Promise((r) => setTimeout(r, 500));
      const info = await ensureDaemonRunning();
      console.log(JSON.stringify(info, null, 2));
      return;
    }
    throw new Error(`Unknown daemon subcommand: ${sub}`);
  }

  if (command === "queue") {
    const sessionId = positional[0];
    if (!sessionId) throw new Error("Missing sessionId");
    const text = await readTextInput(flags);
    const res = await runCodexQueueFallback(sessionId, text, flags.cwd || callerCwd);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (command === "app") {
    const res = await handleAppCommand(positional, flags, callerCwd);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  await ensureDaemonRunning();

  let payload;
  switch (command) {
    case "list":
      payload = {
        cmd: "list",
        cwd: flags.cwd,
        callerCwd,
        maxPages: flags["max-pages"] ? Number(flags["max-pages"]) : 5,
      };
      break;
    case "new":
      payload = {
        cmd: "new",
        cwd: flags.cwd,
        callerCwd,
        mode: flags.mode,
        model: flags.model,
        thinking: flags.thinking,
        approval: flags.approval,
      };
      break;
    case "load":
      payload = {
        cmd: "load",
        sessionId: positional[0],
        cwd: flags.cwd,
        callerCwd,
        mode: flags.mode,
        model: flags.model,
        thinking: flags.thinking,
        approval: flags.approval,
      };
      break;
    case "ask":
    case "send":
      payload = {
        cmd: command,
        sessionId: positional[0],
        text: await readTextInput(flags),
        cwd: flags.cwd,
        callerCwd,
        mode: flags.mode,
        model: flags.model,
        thinking: flags.thinking,
      };
      break;
    case "steer":
      payload = {
        cmd: "steer",
        sessionId: positional[0],
        text: await readTextInput(flags),
      };
      break;
    case "cancel":
      payload = { cmd: "cancel", sessionId: positional[0] };
      break;
    case "status":
      payload = { cmd: "status", sessionId: positional[0] };
      break;
    case "log":
      payload = {
        cmd: "log",
        sessionId: positional[0],
        since: flags.since ? Number(flags.since) : 0,
        tail: flags.tail ? Number(flags.tail) : undefined,
      };
      break;
    case "watch": {
      const watchCfg = resolveWatchConfig(positional[0], flags, { mode: "acp" });
      payload = {
        cmd: "watch",
        sessionId: positional[0],
        since: watchCfg.sinceSeq,
        timeoutSec: watchCfg.timeoutSec,
        stallTimeoutSec: watchCfg.stallTimeoutSec,
        errorStreak: watchCfg.errorStreak,
        wakeOnError: watchCfg.wakeOnError,
        wakeOnFileChange: watchCfg.wakeOnFileChange,
      };
      break;
    }
    case "mode":
      payload = { cmd: "mode", sessionId: positional[0], mode: positional[1] };
      break;
    case "model":
      payload = {
        cmd: "model",
        sessionId: positional[0],
        model: positional[1] || flags.model,
        thinking: flags.thinking,
      };
      break;
    case "approval":
      payload = { cmd: "approval", sessionId: positional[0], approval: positional[1] };
      break;
    case "approve":
    case "reject":
      payload = {
        cmd: command,
        sessionId: positional[0],
        requestId: positional[1],
        optionId: flags.option,
      };
      break;
    default:
      throw new Error(`Unknown command: ${command}`);
  }

  const res = await sendIpc(payload);
  if (command === "send" && res.ok && payload.sessionId) {
    const cfg = resolveWatchConfig(payload.sessionId, flags, { mode: "acp" });
    writeWatchState(payload.sessionId, {
      mode: "acp",
      sinceSeq: typeof res.seq === "number" ? res.seq : cfg.sinceSeq,
      timeoutSec: cfg.timeoutSec,
      stallTimeoutSec: cfg.stallTimeoutSec,
      errorStreak: cfg.errorStreak,
      wakeOnError: cfg.wakeOnError,
      wakeOnFileChange: cfg.wakeOnFileChange,
    });
  } else if (command === "watch" && res.ok && payload.sessionId) {
    const nextSinceSeq = typeof res.latestSeq === "number" ? res.latestSeq : payload.since;
    writeWatchState(payload.sessionId, {
      mode: "acp",
      sinceSeq: nextSinceSeq,
      timeoutSec: payload.timeoutSec,
      stallTimeoutSec: payload.stallTimeoutSec,
      errorStreak: payload.errorStreak,
      wakeOnError: payload.wakeOnError,
      wakeOnFileChange: payload.wakeOnFileChange,
    });
    res.watchConfig = {
      timeoutSec: payload.timeoutSec,
      stallTimeoutSec: payload.stallTimeoutSec,
      errorStreak: payload.errorStreak,
      wakeOnError: payload.wakeOnError,
      wakeOnFileChange: payload.wakeOnFileChange,
      sinceSeqUsed: payload.since,
      nextSinceSeq,
    };
  }
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exitCode = 1;
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
  process.exit(1);
});
