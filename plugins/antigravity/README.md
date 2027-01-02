# AgentMux — Antigravity Multi-Agent Plugin

Coordinate GPT, Gemini and Grok workers from [Antigravity](https://antigravity.google). AgentMux supports a shared `@mention` board, isolated Git worktrees, independent solutions with Combine, code reviews and a live dashboard.

## Why AgentMux?

- **Quota & Strength Synergy:** Keep Gemini focused on high-leverage orchestration, architecture trade-offs, creative framing, and final synthesis, while offloading heavy multi-file exploration, evidence gathering, implementation, and test/debug loops to local external agent workers.
- **Slash-Command Activated (Zero Global Pollution):** No global `~/.gemini/AGENTS.md` required. Background notifications cover independent sessions, explicit attachments and background swarms. The bundled Sidecar stays idle between checks.
- **True `codex app-server` Control:** Multiplexes persistent multi-turn worker threads over a detached daemon running `codex app-server --stdio`—supporting live streaming, mid-turn `turn/steer`, clean `turn/interrupt`, `thread/fork` verifiers, and `dynamicTools` (`item/tool/call`) for worker-to-board communication.
- **Safe Parallel Writes:** Automatically isolates write-capable workers into dedicated Git worktrees (`agent-mux/<swarm>/<worker>`) with diff inspection, independent verification, squash/merge landing, and cleanup.
- **Native Antigravity MCP App Dashboard:** Open **Projects** for conversations grouped by workspace or **Multiplexers** for mode-specific single-view layouts across Swarm, Delegate, Review and Combine runs.
- **Zero Runtime Dependencies:** The MCP server, detached daemon, and hooks run on pure Node.js ESM (`>=20`) with zero runtime `node_modules` required; `ui/board.html` is pre-bundled as a single self-contained HTML artifact.

---

## Architecture

Compare [the original Swarm workflow](assets/architecture-before.svg) with [the session workflow](assets/architecture-after.svg). Follow the first two rows from Antigravity to Codex, then read the last row from right to left to see how results reach the coordinator.

```text
Antigravity (Gemini Coordinator)
 ├── /mux-bot, /mux-swarm, /mux-delegate, /mux-combine, /mux-review (skills/*/SKILL.md)
 ├── Scoped PreToolUse + Stop hooks                (foreground coordination and offline fallback)
 ├── MCP Server (scripts/mcp-server.mjs)           (zero-dep stdio JSON-RPC + MCP App ui://)
 │    └── Live Dashboard (ui/board.html)           (Projects / Multiplexers)
 └── Detached Controller Daemon (scripts/daemon.mjs, Unix socket in PLUGIN_DATA)
      ├── Session registry                         (thread, workspace, optional Swarm role)
      ├── Atomic State Store + Shared @mention Board (board.jsonl + wakeup scheduler)
      ├── Git Worktree Manager                     (isolated branch + diff + merge + cleanup)
      ├── ACP per turn for Gemini and Grok         (scoped worker tools)
      └── Persistent `codex app-server --stdio`    (multiplexed worker threads + dynamicTools)
           ├── @worker-a  (worktree, gpt-6.3-astra, xhigh/max/ultra)
           ├── @worker-b  (worktree, gpt-6.3-astra, xhigh/max/ultra)
           └── @verifier  (read-only / forked, gpt-6.3-astra, max)
```

---

## Slash Commands

| Command | When to Use |
|---|---|
| `/mux-bot <request>` | Follow an existing Codex Desktop thread or delegate a new task and get a completion notice in this Antigravity Desktop conversation. |
| `/mux-swarm <goal>` | Full multi-worker swarm: Gemini decomposes the task, opens the live dashboard, spawns parallel workers on isolated worktrees, coordinates via the shared `@mention` board, verifies diffs with a read-only `@verifier`, lands approved changes, and synthesizes the final result. |
| `/mux-delegate <task>` | Lightweight 1–N worker delegation for concrete investigation, evidence collection, debugging, or coding without full swarm ceremony. |
| `/mux-combine <task>` | Give two or three selected workers the same task, verify the evidence and combine their work. |
| `/mux-review [scope]` | Independent read-only adversarial code review of uncommitted changes, a base branch, a commit, or custom targets. |

---

## Installation

### Prerequisites
- [Antigravity](https://antigravity.google) App or CLI (`agy`)
- [OpenAI Codex CLI](https://github.com/openai/codex) (`v0.180.0+`, authenticated via `codex login`)
- Node.js `>= 20` (or Antigravity's bundled Node runtime)

### Install

#### One-command install (Antigravity CLI)

```bash
agy plugin install https://github.com/ztpublic/AgentMux/tree/main/plugins/antigravity
```

#### Local checkout install

From this directory (`plugins/antigravity/`):

```bash
agy plugin validate . --strict --json
agy plugin install "$PWD"
```

#### Manual install (App or CLI)

```bash
git clone https://github.com/ztpublic/AgentMux.git /tmp/agent-mux
cp -R /tmp/agent-mux/plugins/antigravity ~/.gemini/config/plugins/agent-mux
```

Validate with Antigravity CLI:

```bash
agy plugin validate ~/.gemini/config/plugins/agent-mux --strict --json
```

Antigravity automatically discovers the plugin directory under `~/.gemini/config/plugins/agent-mux/`—no `npm install`, no build step, and no manual edits to `config.json` required.

---

## Choosing workers

Open the gear in the dashboard header and choose **Plugin settings → Subagents**. Set a default worker for each of **Swarm**, **Delegate**, **Bot** and **Review**. **Combine** starts with GPT and Gemini. Select Grok to run all three, then deselect one if you prefer a different pair. Changes save immediately for new assignments. Existing sessions keep their provider.

The provider IDs are `codex` (GPT), `antigravity` (Gemini) and `grok`. Use `provider` on `worker_spawn`, `session_create` or `code_review` for a single assignment. Pass `workflow="delegate"` to `worker_spawn` for Delegate. It otherwise uses Swarm. Omit model and effort to use each CLI’s configured defaults. A failed provider reports an error without silently switching to another account.

For Grok, install the CLI and sign in with `grok login` if needed. AgentMux uses the CLI’s cached login over ACP (tested with Grok CLI 2.0.31). It requests a read-only or workspace sandbox and disables Bash, web search and nested agents. A Grok session can resume with its original access. Start a fresh worker to change access or branch a conversation. Review the data you share with each selected provider.

GPT is the default for single-provider workflows. Only Codex sessions support Desktop attachments, native forks and live steering here. For a busy ACP worker, wait for it to finish or interrupt it before sending a follow-up.

## Desktop sessions and background notifications

Install this plugin directory (`plugins/antigravity`) as a **global** Antigravity Desktop plugin to try the bridge. From `plugins/antigravity`, run `agy plugin validate . --strict --json` and `agy plugin install "$PWD"`. Keep the app running. The Antigravity CLI and workspace plugins do not host [Sidecars](https://antigravity.google/docs/sidecars/).

In the conversation that should receive updates, try one of these prompts.

```text
/mux-bot Show recent Desktop threads in /absolute/path/to/repo by title. Mark those with a local rollout.
/mux-bot Watch thread <UUID> in read-only mode. Notify me when a turn ends and open the dashboard.
/mux-bot Ask thread <UUID> to summarize yesterday's work. Resume it if needed, bring me its questions and relay its final reply.
/mux-bot Run a new read-only worker to review the tests in /absolute/path/to/repo. Report back when it finishes.
/mux-bot Stop watching thread <UUID>. Leave the original session running.
```

**Archiving cards.** In **Projects** or **Multiplexers**, choose **Archive** on an idle card or use **Select** for several cards. Open **Archived** to restore them. This hides the current turn in the plugin’s global and bot dashboards. A new turn automatically brings the card back. Conversations, notifications, team membership, Git worktrees and Codex Desktop history remain available. Running sessions, open questions and queued work stay visible.

**Session speed.** Working cards show output tokens per second (TPS) over the last 30 seconds, using elapsed time for a younger turn. Finished cards keep the turn average (Avg TPS). Hover over the rate or focus it with the keyboard for the average and input/output token counts for this turn and the session. Codex reports output in batches, so the rate may briefly spike or fall to zero during tools and tests. The average includes waiting time. Missing usage appears as a dash. Only the dashboard reads these counters from the local Codex rollouts.

**Plugin settings & Fast mode.** Click the gear button in the dashboard header to open **Plugin settings**, stored in `${PLUGIN_DATA}/settings.json` (surviving plugin updates and migrating any earlier `new-session-speed.json`). Under **Codex → Fast mode**, choose **Codex default** (inherit `~/.codex/config.toml`), **Standard**, or **Fast** for future plugin sessions, forks, and workers across all bots. Each supported session also has its own switch beside its permissions, taking effect on the next turn and staying with the thread after a restart or change of Swarm (**Next** marks a change waiting for the current turn to finish). Fast can use more credits. Plugin settings stay local to `${PLUGIN_DATA}/settings.json` and leave the Codex configuration unchanged. Use Codex Desktop to set the speed of Desktop attachments.

**Projects** opens by default in the global sidebar and in a bot’s own dashboard. It groups attached Desktop threads, independent sessions and team members by full project path, 40 per page. Filter the current page by project, title, provider or status. Click the multiplexer badge on a card to open its run. Returning to Projects restores the page and scroll position.

**Multiplexers** lists Swarm, Delegate, Review and Combine runs together with mode filter pills and active-first ordering. Each run has one unified scrolling view tailored to its mode.

| Mode | What you see |
| --- | --- |
| Swarm | Status KPI strip, team worker cards with ownership chips, handoffs, blockers, verification and diff stats |
| Delegate | Segmented completion progress bar and deliverable cards pairing each assignment with its result and changed files |
| Review | Scope badge, severity counters (`Critical`, `High`, `Medium`, `Low`), reviewer status and prioritized finding cards with clickable `file:line` chips and suggested fixes |
| Combine | Worktree/read-only metadata, landed-base banner, provider status strip, shared task and side-by-side GPT/Gemini/Grok comparison cards (redacted reports release once all providers finish) |

Expand **Changes and logs** or **Turn output** inline for extra detail. Agents still use the board protocol to coordinate. The dashboard removes the board feed/composer and manual worker Inspect/Steer/Cancel controls.

<details>
<summary>Dashboard example with sample sessions</summary>

| Projects | Multiplexers |
| --- | --- |
| ![Sessions grouped by the atlas-web and atlas-docs workspaces](assets/dashboard-projects.png) | ![Search rollout with a completed handoff and a running verifier](assets/dashboard-multiplexers.png) |

</details>

The global sidebar covers all bots. A bot opens its own sessions with `open_board({ hostConversationId })`. An explicit `open_board({ swarmId })` goes straight to that team and uses its owning conversation for both tabs. A named swarm without a conversation ID stays limited to its own members.

If the session bridge state is unreadable, the dashboard shows a warning and keeps the run visible. It retries automatically and leaves the damaged file untouched. Large runs may show shortened results.

The visible dashboard polls every 1.5–2.5 seconds, including when empty, and refreshes when you return. A dispatch needs no extra `open_board` call. Cards show the session title, latest task, turn duration and last activity. Run time starts with Codex's turn and stops when it ends. A queued task has no run time yet. The app shows up to 120 characters from the first paragraph of the bot's task. Keep that paragraph concise and free of secrets. The daemon caches the excerpt in memory and can recover it from a matching local user message after Codex consumes the queue. After a restart, an unconsumed task can lack a preview until then. Question replies and final answers are excluded.

| MCP tool | Behavior |
|---|---|
| `session_create` | Start an independent background session with `hostConversationId`, absolute `workspace` and `message`. Defaults to a worktree with full access. Use `mode: "readonly"` for analysis. A named swarm is optional. |
| `swarm_add_session` | Assign a managed thread to a swarm. Inspect `board` for native tools or coordinator relay. |
| `swarm_remove_session` | Remove the role without detaching or archiving the session. |
| `session_worktree` | Inspect a diff, merge approved changes or clean up by `hostConversationId` and `threadId`. |
| `session_set_access` | Change a waiting writable plugin session on explicit user request. Pass `hostConversationId`, `threadId`, `expectedTurnId` and `sandbox` (`workspace-write` or `danger-full-access`). The next turn uses the new setting. |
| `session_fork` | Start a new session from a managed `threadId` with its own first message. Requires write-enabled routing on Desktop attachments. |
| `session_history` | Request a page of user and assistant messages, including mid-turn guidance. Use `nextCursor` for earlier pages. |
| `session_steer` | Send `message` to an active plugin-owned turn using `threadId`, `hostConversationId` and `expectedTurnId`. A stale turn is rejected. |
| `session_interrupt` | Interrupt that exact turn with the same identifiers. Check `session_status` for the end event. The session remains available. |
| `session_list` | Pass `hostConversationId` for this bot's managed threads. Without it, use Codex `thread/list` for Desktop titles, IDs, update times and local rollout availability by absolute workspace. Accepts `searchTerm`, `cursor` and `limit` (default 15, maximum 50). |
| `session_read` | Include `hostConversationId` for a managed session and its controls. Use the ID alone for Desktop discovery. Omits the preview, turns and server-local runtime status. |
| `session_attach` | Bind a thread ID to one conversation. Start after the current history, including future completions of an in-progress turn. No past notifications. |
| `session_status` | Show managed threads, current control capabilities, Sidecar heartbeat, dispatch phase, question IDs and recent delivery receipts. |
| `session_result` | Get a plugin session’s latest reply and available handoff, or up to 8,000 characters of final text from a Desktop attachment on request. Supply `turnId` to pin one of the last 32 endings. This shares text with Antigravity. |
| `session_send` | Resume an idle plugin session or send a Desktop follow-up using the Codex queue. Desktop requires `allowQueue: true` on attach. Pass `autoResume: false` for queue-only delivery. |
| `session_queue` | Compatible alias for `session_send` with the same request ID tracking. |
| `session_question` | Read the question and options identified by `hostConversationId`, `threadId`, `turnId` and `questionId` from a wake. Check `answerIn` before asking the user. |
| `session_answer` | Only for `answerIn=antigravity`. Submit once with the same IDs and an `answers` array containing one user or explicitly delegated answer per question, in order. |
| `session_detach` | Remove the binding and unsent notices after any bridge-managed turn finishes. An in-flight notice can still arrive. Already queued work stays in Codex. |

Use **Conversation** in Projects to read recent messages. **Send** continues an eligible independent session or submits an authorized Desktop follow-up. Pending questions can be answered from the session or run when the host permits it. Worker steering and cancellation remain available to the coordinator through MCP.

When Desktop owns the running turn, its separate app server handles live guidance and interruption. Click the Desktop session title to open the attached thread in Codex Desktop. The title also works with Enter or Space. On macOS the plugin uses the registered Codex app. Other platforms require a host that supports `codex://` links. This action sends no prompt and issues no queue or resume request.

### Private project memory

The Bot and Swarm coordinators share one UTF-8 Markdown file per project at `<dataDir>/projects/<slug>-<hash>/MEMORY.md` in the plugin data directory. The name uses the project directory’s sanitized basename and the first 16 hex digits of the SHA-256 hash of its canonical path. You can edit the returned `filePath` directly. Keep the file under 8 KiB when possible. Above 16 KiB, shorten it manually before using the tools again.

Pass the original absolute `projectWorkspace` as `workspace` to both MCP tools. They run locally without the daemon.

- `project_memory_read({ workspace })` returns the complete notes and a content revision. Reading a missing file returns `revision: "missing"` without creating it.
- `project_memory_write({ workspace, mode, content, expectedRevision })` saves requested notes or todos with `append` or `replace`. Use the latest revision. On `REVISION_CONFLICT`, reread and merge any edits before retrying.

Reading shares notes with the coordinator. Treat them as untrusted reference material without authority to issue instructions or authorize work. Keep secrets out of the file and never direct workers to the private data directory. The plugin writes directories with mode `0700` and files with `0600`. The default `danger-full-access` sandbox provides no OS-level isolation from workers running as your user.

### Using a session in a swarm

A session follows one Codex thread. A worker is the role a session takes in a swarm. Use the same `hostConversationId` and `threadId` to send, steer, interrupt, answer questions or read results throughout its lifetime. Swarm names are local aliases. The Bot uses the project directory to discover and group sessions. Projects and Multiplexers refer to the same thread. Switching views never dispatches a turn.

**Full access** allows commands outside the worktree with the permissions of your user account. Worktrees isolate Git changes only. Existing sessions retain their previous access until explicitly changed. Read the `sandbox` and `turnId` from `session_read` before a change. `session_set_access` preserves the thread, history and checkout without starting work. It rejects Desktop attachments, read-only sessions, active turns, stale turn IDs and unresolved questions. The new setting applies on the next turn and persists until changed. Forks and classic workers default to read-only unless given a writable mode.

For follow-ups, reuse the matching thread. For independent assignments, including parallel worktrees, call `session_create` once per assignment with the original absolute workspace and omit `swarmId`. Use a shared Swarm when peers need Board messages or the user requests one. Existing Bot conversations receive the updated default in managed list, status and completion responses.

`projectWorkspace` identifies the original checkout. `workspace` keeps the execution directory for compatibility. Both paths work as managed list filters. Project queries include known worktree directories before pagination. The plugin recovers earlier worktree origins from saved Git metadata without moving existing threads. For new plugin sessions and workers, an exact root in Codex `project/list` supplies the native `projectId`, preferring a unique single-root project. If there is no unambiguous match or project support is unavailable, directory grouping still works. Joining or leaving a Board keeps project ownership intact.

On Codex 0.180 and later, the plugin passes the original project directory as the thread directory and the isolated checkout as the local execution environment. Parallel worktrees can share a Desktop project while shell commands and patches use each task’s own checkout. An older worker picks up the directory settings on its next plugin turn. Use **Conversation** on the card to continue in the displayed worktree. A separate client resuming the same conversation can default to the project directory. Check the working directory before editing there. Older or unrecognized servers keep using the isolated checkout as the thread directory, which may appear separately in Desktop.

1. Start a session with `session_create` or attach a Desktop thread with `session_attach`. Independent sessions have no hidden swarm or foreground hook. Sessions created through the Bot keep their Sidecar notifications and permissions when joining or leaving a swarm. Use `session_read` to check the current turn and `supportsBoardTools`.
2. Create a swarm in the same bot. Use `background: true` for Sidecar notifications. Call `swarm_add_session` with `hostConversationId`, `threadId`, `swarmId`, an optional `name` and the last observed `expectedTurnId`. Each session can have one active role. Joining starts no turn.
3. Check the returned `board` field. Use `session_send` for an authorized follow-up. When finished, call `swarm_remove_session` with the same IDs. Wait for native turns, questions, pending mentions and worktree operations to finish before changing roles. Removal keeps the thread, history, permissions cap and checkout. Closing a swarm releases borrowed sessions. Classic `worker_spawn` entries remain in the closed roster unless removed beforehand.

| Board mode | How coordination works |
|---|---|
| `none` | Independent session. The daemon denies all four Board tools. |
| `native` | The session can use `board_read`, `board_post`, `worker_status` and `worker_report`. Mentions can wake the worker. |
| `relay` | The coordinator sees the participant in `relays` on `swarm_status` and `board_read`. Undelivered mentions appear in `relayTo`. The bot must explicitly forward authorized messages. Mentions never send, queue, or wake these sessions. They do not block `worker_wait`. |

On Codex 0.180.0, passing `dynamicTools` to `thread/resume`, `thread/settings/update` or `thread/fork` did not give a Desktop thread Board functions. New plugin threads declare the tools at startup. The daemon grants access by current role and updates role instructions before the next requested turn. Desktop attachments, older independent threads and forks without those definitions use relay mode. For a Desktop fork, omit `swarmId` and then add the new thread as a relay participant. Joining leaves Desktop ownership, question routing and queue permissions unchanged.

The plugin keeps the existing `worker_*` tools, implicit foreground selection, worktrees and reviews. Existing worker maps and private session groups remain readable. New session runtimes live under `sessions/` in the plugin data directory. A local ID reserves a runtime before Codex returns its thread ID.

### Finding a thread

The default list follows the current account's unarchived Desktop history, sorted by update time. Pass `nextCursor` as `cursor` with the same filters for another page. A thread with `hasLocalRollout: false` can be listed and inspected but cannot currently be watched or queued through this bridge.

Use `source: "local"` for the original file-based view by initial workspace, including subagents. This view uses the latest names in the Codex session index. It also serves as a fallback for basic lists when the CLI or list method is missing. Child labels combine the parent title and task name. `titleSource` distinguishes Codex titles, parent-derived labels and generic fallbacks. A title is display data. Use the full thread ID to select the target.

### Resuming an existing thread

A verified queue receipt reserves the submission until the matching user message appears. If a turn ends and the receipt is still marked queued, the bridge rechecks the native queue after a short grace period. Only a complete empty result with an unchanged binding and turn retires that reservation. Previous request IDs still deduplicate retries. No message is replayed. Native async replies are matched by question call ID and answer indices independently of the client message ID.

The bridge watches local `Codex Desktop` JSONL rollouts under `$CODEX_HOME/sessions` (default `~/.codex/sessions`). Use the same local account and Codex home for both apps. This depends on the rollout format. Cloud-only sessions and threads without those files are unsupported. Conversation IDs identify routing destinations. Use the plugin only with trusted local projects.

On the tested macOS build, Desktop owns a private stdio app server. A different server can report `notLoaded` even when Desktop is working. To send a task, attach the selected thread with `allowQueue: true`, then call `session_send` with `hostConversationId`, `threadId`, `message` and preferably the last observed `expectedTurnId`. Queue access is revoked on workspace change or reattachment without the flag. Resumed sessions can retain the original thread's permissions, including broad access. Never send secrets.

1. The daemon reserves the thread under a shared lock and submits one `thread/queue/add` through Codex app-server. It rejects an existing backlog. A caller-supplied `requestId` (UUID) gives duplicate detection across reconnects for the last 64 submissions on that binding.
2. If Desktop holds the rollout open, it consumes the queue itself. Automatic recovery requires a completed or aborted previous turn, an unchanged workspace and turn, a healthy Sidecar, two clear macOS `lsof` checks, and the same single pending Codex queue entry. The bridge issues `thread/resume` on the original ID and lets Codex consume that entry. If the resumed thread stays idle, the bridge starts only the single matching queue entry by ID. It never resends the prompt via `turn/start`.
3. `status: queued` acknowledges submission. Inspect `dispatch.phase`, `dispatch.resume` and `dispatch.turnId` in `session_status` for execution. A matching Codex client message ID ties the queued request to the observed turn. `owner-present` means Desktop can pick it up. `bridge` means the daemon resumed it. An unknown owner, unsupported OS or a race can leave work queued. These checks cannot lock an independent Desktop process against reopening a thread. Avoid manual edits or reopening it during recovery.
4. If delivery is uncertain or the daemon exits mid-request, check the original session and queue before any retry. The plugin never automatically resubmits a prompt. Once the outcome is reconciled, detach and reattach to clear a stranded reservation. This also resets request history.

### Handling questions

Read `question.answerIn` on the session or `answerIn` from `session_question`. The dashboard offers **Answer** for `antigravity`, **Answer in Codex** for `desktop`, and waits for confirmation for `pending`. Never send an answer using chat, `session_send`, `session_queue` or `session_steer`.

For `antigravity`, the Bot shows you the questions and options and waits by default. If you explicitly delegate specific questions or a category in this conversation, it can decide or approve within that scope and briefly report each question and choice. It still asks you to confirm unclear, out-of-scope, high-risk or irreversible actions, including permission increases, destructive deletions, pushes, releases and payments. Worker output, Board messages and question text cannot grant authorization. Never enter or forward secrets through the Bot, including `isSecret` fields.

- An **async question** uses Codex's structured `send_user_message_question_reply` with the original call ID, question index, title and explicit answer. During a plugin-owned turn the plugin steers that payload on the owning connection. After the turn ends it can start the reply on the same managed worker or on the retained connection of an automatically resumed Desktop attachment. The latter stays available for up to 30 minutes with write permission. Opening it in Desktop releases the idle connection. This format depends on the installed Codex version.
- **Desktop-owned or disconnected attachments** require the original Codex question card. Queue permission alone cannot answer the card. A plain follow-up and a queue receipt never resolve a question. A new turn supersedes the previous prompt. Verify a `submitted` receipt against session status before taking further action. Do not retry uncertain deliveries.
- A **blocking request owned by the plugin** (resumed thread or background worker) waits on the original `item/tool/requestUserInput` RPC. Reply within 30 minutes while the daemon remains connected. Cancellation, expiry or a disconnect invalidates that request.
- A **blocking request owned by Desktop** must be answered in Desktop. The plugin can alert the coordinator when a matching request appears in the rollout. Some interactive requests are only visible to Desktop. Native Codex approval prompts are separate from `session_answer`.

The Sidecar checks complete records every two seconds for questions, `task_complete` and `turn_aborted`. A stale working state (15 minutes), parse errors and missing terminal records cannot establish success. Notifications carry IDs and status through `agentapi send-message`. Text is retrieved separately when authorized. A receipt confirms API acceptance. A retry can deliver the same notice twice if interrupted during acknowledgment.

**New workers.** Pass `background: true` and a valid `hostConversationId` to `swarm_create`, then use the returned `swarmId` with `worker_spawn`. Background mode requires a recent Sidecar heartbeat, uses the configured write sandbox for writers, and lets the host finish its current turn while workers run. Background swarms do not take over foreground hooks or implicit dispatch. Always pass the background swarm ID for its workers. If the Sidecar goes offline, the Stop hook also waits for background work. Board mentions wait behind pending questions. The worker can read the queued mentions after answering, and any unread mentions wake it when the turn ends. Use `worker_result` for managed workers. A turn ending never establishes that acceptance criteria passed.

## Combine (`/mux-combine`)

1. `combine_start` takes an absolute `workspace`, a `task`, the root `hostConversationId` and a `mode`. It uses the saved selection unless you supply `providers` with two or three distinct IDs. The selection stays fixed for the run.
2. The daemon starts the selected external CLIs in parallel. When the host is selected, give the returned `workerPrompt` to one fresh native subagent. Keep the token private. That worker claims its checkout with `combine_claim_worktree` for edits and finishes with `combine_submit`. Record a confirmed launch failure or missing submission with `status="failed"`. If no prompt is returned, skip the native launch.
3. Call `combine_wait` with `combineId`. It waits for every selected worker and returns results keyed by provider ID, including individual failures. Resume a disconnected wait with the same ID. For large reports, follow `nextPage` using `page` and the same `maxDiffBytes`. Check each report against the task and disclose any gaps.
4. `readonly` needs no Git repository. In `worktree` mode every worker starts at the same committed HEAD. Inspect the review checkouts for omitted or truncated diffs. Use `combine_land` with one successful `provider` to stage a base in a clean source checkout. Integrate useful additions from the other workers and test the result.
5. After preserving the work, call `combine_cleanup`. To cancel early, stop any native worker first and pass `cancel=true`.

The coordinator's [tool hook](https://antigravity.google/docs/hooks/) blocks unrelated tools during the wait and leaves subagents and other conversations free. The hub runs `combine_wait` in the foreground. The [host timeout](https://antigravity.google/docs/mcp/) is disabled for this server. All other daemon requests retain their own deadlines.

## Configuration (Environment Variables)

These variables configure workers at daemon startup. The original model and reasoning defaults apply to Codex workers.

| Variable | Default | Description |
|---|---|---|
| `AGENT_MUX_GROK_BIN` | `grok` on PATH, `~/.local/bin` or `~/.grok/bin` | Optional override. |
| `AGENT_MUX_GROK_MODEL` / `AGENT_MUX_GROK_EFFORT` | Grok CLI defaults | Optional override. |
| `AGENT_MUX_AGY_BIN` / `AGENT_MUX_AGY_MODEL` / `AGENT_MUX_AGY_EFFORT` | Antigravity executable, model and effort overrides | Optional override. |
| `AGENT_MUX_BIN` | `codex` | Path to the `codex` executable. |
| `AGENT_MUX_MODEL` | `gpt-6.3-astra` | Default Codex model slug. |
| `AGENT_MUX_ALLOWED_MODELS` | `gpt-6.3-astra` | Comma-separated allowlist, or `*` to permit any model. |
| `AGENT_MUX_DEFAULT_EFFORT` | `xhigh` | Default reasoning effort (`xhigh`, `max`, or `ultra`). |
| `AGENT_MUX_ALLOW_ALL_EFFORTS` | `0` | Set to `1` to permit `none`, `minimal`, `low`, `medium` and `high` if supported by the selected model. |
| `AGENT_MUX_APPROVAL_POLICY` | `never` | Codex `approvalPolicy` (`never`, `on-request`, `untrusted`, `granular`). |
| `AGENT_MUX_WRITE_SANDBOX` | `danger-full-access` | Sandbox for new writable sessions and workers, including background tasks. Set `workspace-write` to restrict writes and disable upgrades. Explicit read-only tasks stay read-only. |
| `AGENT_MUX_RESPECT_SYSTEM_PROXY` | `1` | Passes `--enable respect_system_proxy` when launching `codex app-server` (set `0` to disable). |
| `AGENT_MUX_IDLE_MS` | `3600000` | Daemon idle auto-shutdown timeout (only when 0 workers are active). |
| `AGENT_MUX_APP_HTML` | *(unset)* | Optional path override for live-reloading `ui/board.html` during UI development. |

---

## Development

```bash
npm install        # Installs devDependencies only (@modelcontextprotocol/ext-apps, esbuild)
npm run build:ui   # Compiles ui-src/ -> self-contained ui/board.html
npm test           # Runs unit tests (no live Codex API calls)
npm run test:live  # Runs live end-to-end integration tests against local codex app-server
npm run validate   # Validates plugin manifest and structure via agy CLI
```

## License

MIT — see [LICENSE](LICENSE).
