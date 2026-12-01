# Solution Research & Design Protocol

Use this protocol whenever the user asks to investigate a technical problem, evaluate architecture, or design a solution with Codex.

## Ownership Split

- **Antigravity owns solution formulation**: You read project documentation directly (`docs/**`, `README.md`, PRD/design/architecture specs, ADRs, `AGENTS.md`), frame the problem, design the solution, weigh trade-offs, and decide whether a single clear recommendation or multiple options are warranted.
- **Codex owns codebase evidence gathering**: Codex searches and reads source code to retrieve concrete facts, trace call chains, expose constraints, and verify the feasibility/impact of your design ideas. Do **not** ask Codex to invent multiple candidate proposals unless the user explicitly asks for Codex's own proposals.

---

## 1. Read-Only Evidence-Gathering Dispatch

- **Enforce read-only boundaries**:
  - **Mode A (default)**: Explicitly state in the brief that this is a **read-only investigation** (do not modify, create, or delete project files), and pass `--wake-on-file-change` on the first `app watch <sessionId>` (it is saved per session for subsequent watches; if the same thread later transitions to editing code, pass `--no-wake-on-file-change`). Any accidental `fileChange` wakes you immediately to stop it via `app steer`.
  - **Mode B (hard read-only)**: When the user requests strict tool-level read-only protection (or the workspace is not a registered Codex Desktop project), create an ACP session and run `node "$BRIDGE" mode <sessionId> read-only` before dispatching.
- **Ask Codex for concrete codebase facts, not polished proposals**:
  1. **Current implementation & flow**: Relevant modules, entry points, call chains, and data/state flow backed by exact file paths and symbols.
  2. **Constraints & invariants**: Existing assumptions, dependencies, concurrency/compatibility constraints, and edge cases.
  3. **Targeted feasibility & impact checks**: Specific questions needed to inform or validate your solution direction (e.g., affected callers/files, extension points, migration/rollback touchpoints).

---

## 2. Evidence Audit, Verification Loop & Solution Formulation

**Never blindly accept vague codebase claims.** Use an iterative evidence loop to build your own solution:

1. **Audit evidence quality (under the no-source-code guardrail)**: Since Antigravity does not read source code directly, verify that Codex's findings cite concrete file paths, symbol references, and caller checks. Treat vague statements (e.g., "probably safe", "likely unused") as unverified.
2. **Send targeted follow-up queries (`app ask` / `ask`)**: Whenever evidence is incomplete, contradictory, or you want to stress-test a specific solution design against the codebase (e.g., checking callers, edge cases, or hidden coupling), send a focused follow-up round (typically 1–2 rounds; avoid endless loops).
3. **Formulate the solution yourself**: Combine user requirements, project documentation (`docs/**`, `README.md`, PRD/design/architecture specs), your own engineering judgment (plus external documentation lookups when helpful), and Codex's verified codebase evidence to produce the solution. Present a single clear recommendation when the best path is evident; present alternatives only when genuine product/architecture trade-offs need the user's call.

---

## 3. Reporting Expectations

Present **your formulated solution** as the centerpiece (recommended design, rationale, blast radius, and key risks), grounded in **Codex's codebase evidence** (summarizing verified files/symbols/constraints, and flagging any code-level claim that still relies on Codex's report or needs confirmation), along with the Codex `sessionId` (`codex://threads/<sessionId>`).
