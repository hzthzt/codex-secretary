# Mode A: Desktop App Soft-Takeover Workflow (`app ...`)

**Default mode for all new tasks inside a registered Codex Desktop project.**

> **Important**: `app ...` commands invoke the native `codex` binary directly (avoiding Windows `cmd.exe` newline truncation) and read SQLite WAL (`state_5.sqlite` + `thread_history_1.sqlite`) concurrently in read-only mode, so they do **not** require starting the ACP daemon. `app refresh` is a standalone command that can be run independently at any time.
>
> If the butler has not been initialized yet or needs manual maintenance/env tuning, read [setup.md](./setup.md).

Resolve `$BRIDGE` to `<skill-dir>/scripts/codex-bridge.mjs` (PowerShell: `$BRIDGE = Join-Path $env:USERPROFILE ".gemini\config\skills\codex-secretary\scripts\codex-bridge.mjs"`).

---

## 1. Create a Formal Desktop Thread (`app new`)

On Windows PowerShell, always set UTF-8 encoding before piping Chinese/multi-line prompts via `--stdin`:

```powershell
[Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
"Detailed engineering brief..." | node "$BRIDGE" app new --title "Short Task Title" --stdin
```

What `app new` does automatically:
1. Resolves the current workspace (or explicit `--cwd "<ProjectOrPath>"`) to its registered Codex `projectId`.
2. Runs a pre-flight butler health check (verifies the butler belongs to the butler project and is currently loaded in Codex Desktop; if Desktop evicted the idle butler thread, fails fast with the clickable `codex://threads/<butlerThreadId>` link so you can wake it in Desktop without piling up unconsumed queue messages).
3. Checks the active butler's context-token threshold (default `75000` tokens; see [setup.md](./setup.md)) and auto-rotates to a fresh lightweight butler if needed. Override anytime with `--rotate` (force new butler) or `--no-rotate` (force reuse).
4. Cleans up any `retired` butlers automatically (zero-token CLI delete first, guarded to butler project only; any Desktop-locked retired butlers are piggybacked into this same `[DISPATCH]` turn via `mcp__codex_app__delete_thread`).
5. **Two-step isolated dispatch (default)**: asks the butler to create the formal thread with only a tiny `READY` init prompt (so the butler **never** sees your engineering brief — eliminating prompt-injection / role-drift and saving butler tokens), then immediately queues your real prompt directly onto the new formal thread via `codex queue` and sets `prevTurnCount: 1` in watch state so `app watch` tracks Turn 2 directly. (Pass `--inline-prompt` only if you explicitly want the legacy single-turn inline dispatch.)
6. Optional flags: `--cwd "<ProjectOrPath>"`, `--title "..."`, `--model "<model>"`, `--thinking <low|medium|high|xhigh>`, `--timeout <sec>` (default `120`), `--rotate`, `--no-rotate`, `--keep-retired`, `--force-queue`, `--inline-prompt`.
7. Returns `{ sessionId, uri, dispatchMode, butlerThreadId, butlerCacheBefore, rotatedFrom, retiredCleaned }`. The formal thread is already created live in Codex Desktop App with your real task queued to run immediately.

---

## 2. Watch Progress & Read Results (Stateful Per-Session Watch)

`codex-bridge.mjs` persists each session's watch cursors (`sinceOrdinal`, `prevTurnCount`) and sentinel settings in `~/.gemini/codex-bridge/watch/<sessionId>.json` (auto-initialized by `app new` / `app send`, auto-cleaned on `app delete`, and auto-pruned after 7 days of inactivity).

**Built-in defaults** for a new session: `timeout=120s`, `stallTimeout=120s`, `errorStreak=3`, `wakeOnError=false`, `wakeOnFileChange=false`.

Wait reactively right after `app new` or `app send` (no need to repeat `--since`, `--prev-turns`, or default flags):

```powershell
# Standard watch (uses saved cursors + defaults or previous overrides)
node "$BRIDGE" app watch <sessionId>

# Adjust pacing or sentinels only when needed (persisted for subsequent watches)
node "$BRIDGE" app watch <sessionId> --timeout 300
node "$BRIDGE" app watch <sessionId> --timeout 300 --stall-timeout 0   # e.g. long build/test
node "$BRIDGE" app watch <sessionId> --wake-on-file-change             # enable read-only alert
node "$BRIDGE" app watch <sessionId> --no-wake-on-file-change          # disable when switching to edits
```

**Adaptive check-interval policy (owned by Antigravity)**:
- Choose `--timeout` dynamically based on the current phase:
  - **Initial check / right after `app steer` / high-risk changes**: keep default `120s` (or tighten to `90s`) to verify direction early.
  - **Confirmed on track (steady coding, large refactor, long build/test)**: extend to `300`–`600s` (completing early still wakes immediately).
- **Mechanical sentinels** (zero token cost; effective values are always echoed in `watchConfig` on return):
  - `--stall-timeout <sec>` (default `120`; `0` disables): wakes (`reason: "stall_timeout"`) after `<sec>` seconds of no thread activity. Raise to `240`–`300` or set `0` during long builds/tests.
  - `--error-streak <n>` (default `3`; `0` disables): wakes (`reason: "error_streak"`) after `<n>` consecutive finished tool/command errors, ignoring normal single non-zero exits like `rg`/`grep` no-match.
  - `--wake-on-file-change` / `--no-wake-on-file-change` (default `false`): wakes immediately (`reason: "file_change"`) if any file edit appears — **enable on Mode A read-only research, and pass `--no-wake-on-file-change` if the same thread later transitions to editing**.

Let `run_command` background the watcher if it runs longer than the synchronous wait; do **not** poll in a loop — wait for the automatic task-completion notification. On `timeout`, `stall_timeout`, `error_streak`, or `file_change` while `running: true`, inspect `toolCallsSoFar`, `partialReply`, and `watchConfig`, steer if needed, or simply re-run `app watch <sessionId>` (with any adjusted flags).

Inspect status or full history anytime:

```powershell
node "$BRIDGE" app status <sessionId>
node "$BRIDGE" app read <sessionId> --tail 20
```

---

## 3. Follow-Up Turns vs. Mid-Turn Steering (`app send`/`app ask` vs. `app steer`)

- **Follow-up turns when idle (Direct Queue — Zero Butler Tokens)**:
  `app send` / `app ask` invoke native `codex queue` directly (bypasses the butler completely). Note that if a turn is still running, `codex queue` strictly queues the message to run as the **next** turn after the current turn finishes.
  ```powershell
  # Quick blocking turn (queue + watch)
  "Follow-up instructions..." | node "$BRIDGE" app ask <sessionId> --stdin

  # Non-blocking dispatch (returns { sinceOrdinal, prevTurnCount }), then call app watch
  "Follow-up instructions..." | node "$BRIDGE" app send <sessionId> --stdin
  ```
- **Mid-turn real-time steering, soft-stop, or per-turn model/thinking override (`app steer`)**:
  Calls `mcp__codex_app__send_message_to_thread` via the active butler. When `<sessionId>` is currently running (`running: true`), Desktop App **injects the steering message directly into the active turn** so Codex immediately pivots or abandons remaining steps right after the current single tool call finishes (no waiting for the whole turn to finish). Also supports `--model <m>` and `--thinking <low|medium|high|xhigh>` overrides.
  ```powershell
  # Steer or soft-stop a running Desktop thread mid-turn
  "Stop refactoring file A; skip remaining steps and summarize current status." | node "$BRIDGE" app steer <sessionId> --stdin

  # Optional per-turn model/thinking override
  "Deeply audit the race condition." | node "$BRIDGE" app steer <sessionId> --model "<model>" --thinking high --stdin
  ```
  > **Hard cancel note**: Codex Desktop App has no public API to kill an in-flight shell command that is hung/blocked. For true hard cancellation (`session/cancel`), use Mode B ([mode-b-acp.md](./mode-b-acp.md)) or click Stop in Codex Desktop App UI.

---

## 4. Standalone Sidebar Refresh & Thread Deletion

- **Force Codex Desktop App to refresh its sidebar list** (creates a tiny low-cost `[sync]` dummy thread via the butler and immediately deletes it — standalone command, also useful right after creating an ACP thread):
  ```powershell
  node "$BRIDGE" app refresh
  ```
- **Delete a thread cleanly from both disk and Desktop App sidebar**:
  ```powershell
  node "$BRIDGE" app delete <sessionId>
  ```
