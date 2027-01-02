# AgentMux for Codex

Codex coordinates and verifies the work. Choose Gemini (default), GPT or Grok for assignments. Each worker has its own conversation. A local Node.js daemon keeps work running when an MCP client disconnects.

## Install

Tested on macOS with Node.js 24, Codex CLI 0.180.0-alpha.5.1 and Antigravity CLI 1.6.7. Use Node.js 20 or later, Git, a Codex build with local plugins and a signed-in `agy` with ACP support. The daemon uses Unix sockets. No API key, npm install or UI build is needed.

From the **AgentMux repository root**, run

```bash
codex plugin marketplace add "$PWD"
codex plugin add mux@agent-mux-local
```

**Upgrading an existing installation** — Finish active work, then run `codex plugin add mux@agent-mux-local` again from the updated checkout. If you installed the older plugin named `agent-mux`, first run `codex plugin remove agent-mux@agent-mux-local`. The existing marketplace and session data stay in place.

Start a new Codex session. Open `/skills` or type `$` and choose an AgentMux skill. The names below are the ones Codex reports through `skills/list`. Codex uses [explicit skill mentions](https://learn.chatgpt.com/docs/build-skills) for these workflows. The original Antigravity slash commands correspond to the following skills.

| Antigravity command | Try this in Codex |
| --- | --- |
| `/mux-bot` | `$mux:bot Start a read-only investigation of our build configuration and tell me when it finishes.` |
| `/mux-delegate` | `$mux:delegate Find the cause of the failing pagination test. Cite files and lines.` |
| `/mux-swarm` | `$mux:swarm Split parser and formatter fixes across two workers. Verify each diff before integrating.` |
| `/mux-review` | `$mux:review Check my changes against main for regressions.` |
| `/mux-combine` | `$mux:combine Investigate incremental indexing and recommend a design that handles interrupted updates.` |

For optional background notices and slash aliases, review and trust the plugin's `UserPromptSubmit` hook in Codex. The [Codex hooks guide](https://learn.chatgpt.com/docs/hooks) explains hook trust and execution. If your client forwards a literal `/mux-…` prompt to Codex, the hook selects the corresponding skill. Clients that reserve slash commands require the `$` form. All five skills can run without the hook. Installation is local to your Codex profile. To uninstall, use `codex plugin remove mux@agent-mux-local`. Remove the catalog separately with `codex plugin marketplace remove agent-mux-local`. Finish active work and preserve any edits first.

## How it works

```text
Codex coordinator
  ├─ Five skills and conversation hooks
  └─ hub MCP server over stdio
       └─ Local daemon on a private Unix socket
            ├─ Session records, board, questions and project notes
            ├─ Git worktrees and reports from Combine
            ├─ Live dashboard for the conversation panel and local browser
            └─ agy acp, grok agent stdio or codex app-server
                 └─ Scoped worker tools for files and team communication
```

### Sessions and background work

- `session_create` starts a worker asynchronously. Use its stable `threadId` with `session_read`, `session_wait`, `session_status`, `session_history`, `session_result`, `session_fork` and `session_worktree`. The provider’s `nativeThreadId` arrives during startup. A prompt can fail even after the CLI creates a conversation.
- `session_send` resumes an idle conversation. Supply the latest `expectedTurnId` and a stable `requestId` to avoid duplicate retries. `session_queue` combines pending guidance into the next turn. `session_interrupt` cancels an exact plugin-owned turn and clears pending messages. `session_steer` cancels that turn and resumes the same conversation with the requested guidance. ACP has no live prompt injection in this adapter. Unfinished turns are marked interrupted on daemon restart and are never replayed automatically.
- `session_set_access` can pause edits on an idle writable session with `access="readonly"` and restore them with `access="accept-edits"`. Both require the latest `expectedTurnId` and take effect on the next turn. The original checkout stays in place. Read-only sessions and external attachments cannot be upgraded.
- `session_list` defaults to managed sessions. Use `source="agy"` with an absolute workspace to discover saved conversations visible to the local CLI. The native cursor paginates these results. `session_attach` observes an existing ID from that workspace. The daemon checks update timestamps every 15 seconds. External timestamps can miss updates or reflect metadata changes. Only turns run by the plugin have a confirmed end signal. Observation starts read-only. Enable `allowQueue` only to resume a known idle conversation after checking ownership. A resumed attachment uses read-only mode. `session_detach` stops monitoring and leaves the original conversation in place.
- To report a result during an active Codex turn, use bounded `session_wait` or `worker_wait` calls. For background assignments, use the dashboard or return to the same conversation. The optional prompt hook uses the root Codex thread ID supplied as `hostConversationId` and reports status changes on the next user prompt. It sends IDs and status only. It cannot wake an idle Codex chat.
- If a worker uses `worker_question`, inspect it with `session_question` and supply one authorized answer via `session_answer`. The answer starts a follow-up. These tools do not grant native permission requests. Keep credentials out of prompts, questions, board messages and notes.

### Workers, boards and verification

`swarm_create` starts a shared team. Use `worker_spawn` to launch parallel members and `swarm_add_session` or `swarm_remove_session` to change idle memberships in the same project and host conversation. `worker_wait` can return on a board update or question. `worker_result` includes the handoff and optional diff and logs. Use `worker_steer` to queue follow-ups or `worker_cancel` to stop work. Only Antigravity workers support `worker_fork` here. A read-only fork can inspect the writer's checkout.

`board_post` and `board_read` share messages. Mentions of `@name` or `@all` can start another turn, even after an earlier one finished. Unavailable recipients appear in `relayTo`. Peer wakeups stop after 16 deliveries until a coordinator post. Workers receive short-lived credentials for their own team, handoff, question and workspace search tools. Use `swarm_status` with `close=true` to close a finished team.

### Live dashboard

Ask Codex to show the AgentMux dashboard for this chat. **Projects** groups Bot and team sessions by workspace. Filter sessions by title, project, ID or status. Use **Conversation** for a thread’s history.

**Multiplexers** lists Swarm, Delegate, Review and Combine together with mode filter pills. Select a run for a single mode-specific view of team handoffs, delegated deliverables, prioritized review findings or side-by-side provider reports. Expand large diffs and logs inline. Combine shows live provider status and releases redacted report previews when the run finishes. Board messages and manual worker commands stay in the agent protocol.

On clients that support [OpenAI conversation panels](https://developers.openai.com/plugins/build/extensions), `open_board` provides an MCP App. The embedded view reads data through the host. If the host cannot display the app, Codex uses the [built-in browser](https://learn.chatgpt.com/docs/browser) beside the chat where available. Terminal clients can use the private link. The plugin never launches Chrome or another external app.

Use `hostConversationId` to see the current conversation, `swarmId` to open a team within its conversation, or `threadId` for a single session. With no IDs, including a manual launch from the conversation menu, the dashboard lists all managed sessions. Anyone on the machine with a private link can read sessions and runs in its scope and use the API to post to visible boards. Mentions can start turns. Links expire on daemon restart.

### Choosing workers

Open the gear in the dashboard header and choose **Plugin settings → Subagents**. Set a default worker for each of **Swarm**, **Delegate**, **Bot** and **Review**. **Combine** starts with GPT and Gemini. Select Grok to run all three, then deselect one if you prefer a different pair. Changes save immediately for new assignments. Existing sessions keep their provider.

The provider IDs are `codex` (GPT), `antigravity` (Gemini) and `grok`. Use `provider` on `worker_spawn`, `session_create` or `code_review` for a single assignment. Pass `workflow="delegate"` to `worker_spawn` for Delegate. It otherwise uses Swarm. Omit model and effort to use each CLI’s configured defaults. A failed provider reports an error without silently switching to another account.

For Grok, install the CLI and sign in with `grok login` if needed. AgentMux uses the CLI’s cached login over ACP (tested with Grok CLI 2.0.31). It requests a read-only or workspace sandbox and disables Bash, web search and nested agents. A Grok session can resume with its original access. Start a fresh worker to change access or branch a conversation. Review the data you share with each selected provider.

The embedded Codex panel can open settings from any conversation. In a browser, use a global `open_board` link without conversation, team or session IDs. Anyone with that global link can change settings. The plugin stores them in `settings.json` under its own data directory. The **Codex → Fast mode** setting applies to new GPT workers started by the daemon. A native Combine subagent inherits its host’s configuration.

### Worker permissions and worktrees

GPT workers use Codex’s read-only or workspace-write sandbox. The following table describes Antigravity’s behavior.

| Mode | Behavior |
| --- | --- |
| `readonly` | Runs in the selected directory with normal ACP permissions. The client rejects write and terminal permission requests. On macOS a `sandbox-exec` rule additionally denies filesystem writes under the workspace. Other platforms rely on agy settings and permission checks. |
| `worktree` | Default for new assignments. Uses a fresh branch at committed HEAD and agy `accept-edits` for files in the checkout. Uncommitted changes are excluded. Requires a Git repo with a commit. |
| `shared` | In-place `accept-edits` for explicitly requested single-writer tasks. Existing files can change directly. |

The adapter runs `agy acp --sandbox --include-default-customizations=false` and only grants one-time requests for the worker's scoped MCP tools. It never passes `--dangerously-skip-permissions`. Workers can use native file tools and `workspace_search` for path listings and literal search. Search skips ignored files, symlinks, common sensitive paths, dependency directories and large or binary content. A terminal request can end an agy turn. Codex runs shell checks and verifies changes. Git worktrees separate edits. They provide no OS security boundary. Use trusted projects and check which data you authorize the agent to share with Antigravity.

Inspect with `worker_worktree` or `session_worktree` and `action="diff"`. Merging requires a clean source tree. The default squash stages changes for review. The `merge` and `cherry-pick` strategies create commits. Cleanup forcibly removes the worker checkout and branch, including unmerged edits. Preserve needed work before cleanup.

### Reviews and Combine

`code_review` creates an independent read-only reviewer. The plugin prepares a patch for uncommitted, base-branch or commit scopes. Uncommitted review includes staged, unstaged and non-ignored untracked files. Use a custom scope to restrict the brief to selected files. Large patches may be truncated. A timed-out review continues in its worker.

#### Combine two or three results

1. `combine_start` takes an absolute `workspace`, a `task`, the root `hostConversationId` and a `mode`. It uses the saved selection unless you supply `providers` with two or three distinct IDs. The selection stays fixed for the run.
2. The daemon starts the selected external CLIs in parallel. When the host is selected, give the returned `workerPrompt` to one fresh native subagent. Keep the token private. That worker claims its checkout with `combine_claim_worktree` for edits and finishes with `combine_submit`. Record a confirmed launch failure or missing submission with `status="failed"`. If no prompt is returned, skip the native launch.
3. Call `combine_wait` with `combineId`. It waits for every selected worker and returns results keyed by provider ID, including individual failures. Resume a disconnected wait with the same ID. For large reports, follow `nextPage` using `page` and the same `maxDiffBytes`. Check each report against the task and disclose any gaps.
4. `readonly` needs no Git repository. In `worktree` mode every worker starts at the same committed HEAD. Inspect the review checkouts for omitted or truncated diffs. Use `combine_land` with one successful `provider` to stage a base in a clean source checkout. Integrate useful additions from the other workers and test the result.
5. After preserving the work, call `combine_cleanup`. To cancel early, stop any native worker first and pass `cancel=true`.

When selected, the native worker needs permission to edit the assigned checkout under the data directory. For that worker the coordinator uses `wait_agent` before collecting the results. Combine has no deadline. The plugin sets the [Codex MCP request timeout](https://learn.chatgpt.com/docs/extend/mcp) to 24 hours. If it expires, the coordinator resumes waiting with the same Combine ID. Other daemon requests keep their own deadlines.

When enabled, the [Codex hooks](https://learn.chatgpt.com/docs/hooks) block unrelated local tools and premature completion in the coordinating thread while work is pending. Hosted tools such as web search bypass tool hooks, so the skill also requires exclusive foreground waiting. The plugin cannot suspend the host model itself.

### Local configuration

The daemon reads environment settings at startup. The plugin forwards the following variables from the Codex process.

| Variable | Default |
| --- | --- |
| `AGENT_MUX_GROK_BIN` | `grok` on PATH, `~/.local/bin` or `~/.grok/bin` |
| `AGENT_MUX_GROK_MODEL` / `AGENT_MUX_GROK_EFFORT` | Grok CLI defaults |
| `AGENT_MUX_AGY_BIN` / `AGENT_MUX_AGY_MODEL` / `AGENT_MUX_AGY_EFFORT` | Antigravity executable, model and effort overrides |
| `AGENT_MUX_CODEX_BIN` | `codex` on PATH |
| `AGENT_MUX_BIN` | `agy` on PATH or `~/.local/bin/agy` |
| `AGENT_MUX_MODEL` | Current agy model. Check `agy models` before overriding. |
| `AGENT_MUX_DEFAULT_EFFORT` | Current agy effort. Unsupported model and effort pairs fail explicitly. |
| `AGENT_MUX_DATA_DIR` | `$CODEX_HOME/agent-mux` or `~/.codex/agent-mux` |
| `AGENT_MUX_IDLE_MS` | 3600000. Workers and active watches keep the daemon running. |

Private data includes local session metadata, recent messages, log tails, board text, Combine state, worktrees and per-project notes. It persists independently of the plugin cache. Antigravity maintains its own conversation history. Use `project_memory_read` and `project_memory_write` with the latest revision to maintain user-requested notes, up to 16 KiB per project. Do not share the data directory with the reverse-direction plugin.

## Development

Run from the repository root.

```bash
npm run test:codex       # Offline tests with a fake agy and temporary Git repositories
npm run validate:codex   # Install into a temporary CODEX_HOME, check skills and tools, run a mock turn
npm run test:live:codex  # Uses your signed-in agy and consumes quota
```

The live smoke test creates an isolated fixture and an Antigravity conversation. It checks a worktree edit, a worker post, the clean source tree and a resumed reply. The temporary Codex profile is removed on success. The test prints the native agy ID so you can identify the test conversation in Antigravity history.
