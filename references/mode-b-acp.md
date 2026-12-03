# Mode B: ACP Full-Control Workflow (`codex-acp` Daemon)

Use Mode B when the user explicitly requests ACP, needs hard `cancel` (aborting a stuck command mid-execution), needs strict tool-level `mode read-only` or unattended auto-approve, or when the workspace is not a registered Codex Desktop project.

The daemon wraps `@agentclientprotocol/codex-acp` over a local IPC endpoint (Windows named pipe `\\.\pipe\antigravity-codex-acp-bridge-v1` or Unix socket in `os.tmpdir()`) and writes per-session NDJSON logs to `~/.gemini/codex-bridge/logs/<sessionId>.jsonl`.

Resolve `$BRIDGE` to `<skill-dir>/scripts/codex-bridge.mjs` (PowerShell: `$BRIDGE = Join-Path $env:USERPROFILE ".gemini\config\skills\codex-secretary\scripts\codex-bridge.mjs"`).

---

## 0. Ensure the Bridge Daemon Is Running (Important on Windows)

Before creating/controlling ACP sessions in a conversation, check if the daemon is already alive:

```powershell
node "$BRIDGE" daemon status
```

If `running` is `false`, start the daemon using `run_command` with **`IsDaemon: true`** (and `WaitMsBeforeAsync: 5000`) so the daemon persists across subsequent tool calls in this conversation (normal non-daemon `run_command` calls terminate child processes when they exit on Windows):

```powershell
node "$BRIDGE" daemon run
```

Wait until its output shows `"event": "daemon_ready"` (typically 2–4 seconds), then run all subsequent client commands normally (`IsDaemon: false`).

---

## 1. Strict Current-Workspace Binding (Zero-Config Default)

When `--cwd` is omitted, `codex-bridge.mjs` strictly uses the caller's exact current working directory (`process.cwd()`, i.e., Antigravity's Active Workspace) as Codex's `cwd`:
- If that exact path matches a registered Codex project in `~/.codex/.codex-global-state.json`, it records `matchedProject` (`exact_path`) and naturally belongs to the same Codex project.
- It **never** remaps or jumps to another folder (even if folder names happen to match).
- **Default in a project workspace**: omit `--cwd`.
- **Explicit override**: only pass `--cwd "<ProjectOrPath>"` when the user explicitly requests operating on a *different* project.
- **Inspect or list projects**: `node "$BRIDGE" resolve` / `node "$BRIDGE" projects`

---

## 2. Create or Load an ACP Session

Prefer creating a dedicated session for secretary-managed work so it never collides with Codex Desktop App's active-writer lock. Inside a project workspace, omit `--cwd` to auto-match:

```powershell
node "$BRIDGE" new
# Optional explicit model/thinking override (otherwise auto-applies CODEX_BRIDGE_DEFAULT_MODEL / butler.json defaultTaskModel & defaultTaskThinking)
node "$BRIDGE" new --model "<model>" --thinking high
```

(Or override explicitly with `--cwd "<ProjectOrPath>"` when targeting another project. You can also switch model/thinking on a loaded ACP session via `node "$BRIDGE" model <sessionId> <model> [--thinking <level>]`.)

**Default ACP Sidebar Sync**: Whenever a new ACP session is created (and its first turn is dispatched via `send`/`ask` so it has a title in `state_5.sqlite`), run the standalone sidebar refresh command so Codex Desktop App displays the new thread immediately without a restart (skip only if no butler is configured or Desktop App is closed):

```powershell
node "$BRIDGE" app refresh
```

To resume an existing unlocked session:

```powershell
node "$BRIDGE" load <sessionId>
```

> **Desktop Lock (`thread_active_writer`)**: If Codex Desktop App currently holds the thread open, `load` will fail cleanly. Either start a `new` session, switch to Mode A ([mode-a-desktop.md](./mode-a-desktop.md)), ask the user to close Codex Desktop App, or use the `queue` fallback:
> ```powershell
> node "$BRIDGE" queue <sessionId> --text "<message>" --cwd "<ProjectOrPath>"
> ```

---

## 3. Send Tasks (Short vs. Long-Running)

Always set UTF-8 encoding in PowerShell when piping Chinese or multi-line prompts via `--stdin` (or pass `--text-file <utf8-file>`):

```powershell
[Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
```

### A. Quick / Short Turn (`ask`)

```powershell
"Your prompt here" | node "$BRIDGE" ask <sessionId> --stdin
```

### B. Long-Running Task with Supervision (`send` + `watch`)

1. **Dispatch non-blockingly** (returns `{ turnId, seq }`):
   ```powershell
   "Detailed engineering brief..." | node "$BRIDGE" send <sessionId> --stdin
   ```
2. **Start reactive stateful sentinel watcher** (persists `sinceSeq` and sentinel flags per session in `~/.gemini/codex-bridge/watch/<sessionId>.json`, auto-pruned after 7 days; defaults: `timeout=120s`, `stallTimeout=120s`, `errorStreak=3`, `wakeOnError=false`, `wakeOnFileChange=false`):
   ```powershell
   # Uses saved cursor (initialized by `send`) and defaults/saved watch config
   node "$BRIDGE" watch <sessionId>

   # Pass flags only when adjusting pacing or sentinels (persisted for subsequent watches)
   node "$BRIDGE" watch <sessionId> --timeout 300 --stall-timeout 0
   ```
   - Exits immediately on `turn_completed`, `turn_error`, `turn_cancelled`, `permission_required`, `stall_timeout`, `error_streak`, `file_change`, or checkpoint `timeout`, and echoes `watchConfig` in the output.
   - **Adaptive pacing**: Adjust `--timeout` dynamically by phase (`90`–`120s` initially or right after `steer`; `300`–`600s` once confirmed on track). Adjust `--stall-timeout` (`120s` default; `240`–`300s` or `0` during long builds/tests). Toggle read-only alert with `--wake-on-file-change` / `--no-wake-on-file-change`.
   - Let `run_command` background the watcher if it runs longer than the synchronous wait; do **not** poll in a loop — wait for the automatic task-completion notification.
3. **Inspect checkpoint & decide**:
   - If `reason` is `turn_completed`: review `lastReply` and summarize for the user.
   - If `reason` is `timeout`, `stall_timeout`, `error_streak`, or `file_change` and Codex is still running (`running: true`): inspect `events`, `toolCallsSoFar`, `partialReply`, and `watchConfig` (or call `status <sessionId>` / `log <sessionId> --tail 20`).
     - On track → call `watch <sessionId>` again (passing updated `--timeout` / `--stall-timeout` only when changing pacing).
     - Drifting, stuck, or hit a snag → inject mid-turn steering (`steer`) or abort (`cancel`).

---

## 4. Mid-Turn Steering & Graceful Cancellation

- **Steer mid-turn** (`_session/steering`, injects new guidance without aborting the turn):
  ```powershell
  "Stop modifying file A; focus only on file B and run the unit tests." | node "$BRIDGE" steer <sessionId> --stdin
  ```
- **Gracefully cancel** (`session/cancel`, aborts current turn while preserving session history):
  ```powershell
  node "$BRIDGE" cancel <sessionId>
  ```

---

## 5. Mode, Approval & Daemon Control

- Switch mode dynamically (`read-only`, `workspace-write`, `agent`, `agent-full-access`):
  ```powershell
  node "$BRIDGE" mode <sessionId> read-only
  ```
- Toggle permission handling (`auto` default vs. `manual`):
  ```powershell
  node "$BRIDGE" approval <sessionId> manual
  node "$BRIDGE" approve <sessionId> [requestId]
  node "$BRIDGE" reject <sessionId> [requestId]
  ```
- Inspect or restart daemon:
  ```powershell
  node "$BRIDGE" daemon status
  node "$BRIDGE" daemon restart
  node "$BRIDGE" daemon stop
  ```
