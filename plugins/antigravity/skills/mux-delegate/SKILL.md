---
name: mux-delegate
description: Delegate one or more focused investigation, evidence-gathering, debugging, or coding tasks to external agent workers via AgentMux, then synthesize the results in Gemini.
disable-model-invocation: true
metadata:
  icon: bolt
---

# AgentMux Delegation (`/mux-delegate`)

Use the saved Delegate provider by default. Omit `provider`, `model` and `effort` unless explicitly requested. Map GPT to `codex`, Gemini to `antigravity` and Grok to `grok`. Pass `workflow="delegate"` on every `worker_spawn` call so the correct settings apply. Explicit overrides are per worker. Grok cannot fork or change its sandbox. Use a fresh read-only worker for verification. Wait for active ACP workers before sending follow-ups unless cancellation is authorized.

Use this streamlined workflow to offload concrete research, debugging, evidence collection, or coding tasks to local external agent workers while keeping Gemini focused on planning, judgment, and final synthesis.

## Workflow

1. **Create or reuse a lightweight delegation session** (via `call_mcp_tool` on `ServerName: "agent-mux_hub"`):
   - Call `swarm_create` with `workflow="delegate"`, a concise `title`, `goal`, `workspace`, and your `hostConversationId` (or pass `workspace` directly to `worker_spawn` to auto-initialize).
   - Optionally call `open_board` with `{ swarmId, hostConversationId }` if spawning multiple parallel workers so the user can monitor this conversation's progress.
2. **Spawn 1–N focused workers (`worker_spawn`)**:
   - **Read-only research / audit / bug investigation:** `mode: "readonly"`. Ask explicitly for raw facts, exact `file:line` citations, and reproducible command outputs.
   - **Code implementation / refactor:** `mode: "worktree"` inside a Git repo (isolates edits cleanly so you can inspect the diff before merging), or `mode: "shared"` if single-writer in-place edits are explicitly requested.
3. **Wait & inspect results**:
   - Call `worker_wait({ swarmId, waitFor: "all", timeoutSeconds: 180 })` (or `"any"` if streaming partial results).
   - Call `worker_result({ swarmId, name, includeDiff: true })` to inspect structured handoffs and diffs.
   - If follow-up clarification or refinement is needed, call `worker_steer({ swarmId, name, message })` to continue the exact same persistent worker conversation.
4. **Land & close**:
   - For worktree edits, verify tests/diffs, merge via `worker_worktree({ swarmId, name, action: "merge" })`, and clean up via `worker_worktree({ swarmId, name, action: "cleanup" })`.
   - Call `swarm_status({ swarmId, close: true })` when done.
5. **Synthesize in Gemini**:
   - Do not paste raw, hedged worker prose verbatim. Review the collected evidence/diffs, apply independent judgment, and deliver a crisp, decisive answer to the user.
