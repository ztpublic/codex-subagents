# AgentMux

**AgentMux** lets Codex or Antigravity coordinate GPT, Gemini and Grok workers. Workers can collaborate on a shared `@mention` board or solve a task independently in isolated Git worktrees. The live dashboard groups Bot sessions under **Projects** and shows Swarm, Delegate, Review and Combine under **Multiplexers**.

## Repository Structure

Each host platform lives in its own self-contained plugin directory under `plugins/`:

| Host Plugin | Path | Status | Commands |
|---|---|---|---|
| **Antigravity** | [`plugins/antigravity/`](plugins/antigravity/) | Available | `/mux-bot`, `/mux-swarm`, `/mux-delegate`, `/mux-combine`, `/mux-review` |
| **Codex** | [`plugins/codex/`](plugins/codex/) | Available | `$mux:bot`, `$mux:swarm`, `$mux:delegate`, `$mux:combine`, `$mux:review` |
| **Claude Code** | `plugins/claude-code/` | Planned | — |
| **Grok** | `plugins/grok/` | Planned | — |

## Choose workers

Open the dashboard’s gear → **Plugin settings → Subagents** in either plugin. Set one default each for **Swarm**, **Delegate**, **Bot** and **Review**. Choose any two or all three workers for **Combine**. The plugins save their settings separately. Changes apply to new assignments.

| Worker | Provider ID | Local CLI |
|---|---|---|
| GPT | `codex` | `codex` |
| Gemini | `antigravity` | `agy` |
| Grok | `grok` | `grok` |

Sign in to the CLIs you intend to use. For Grok, run `grok login` once if needed. Grok is optional. The default single worker is Gemini in Codex and GPT in Antigravity.

## Combine

The default pair is GPT and Gemini. Select **Grok** alongside them, then run `$mux:combine` in Codex or `/mux-combine` in Antigravity. Each selected worker receives the same task. The coordinator waits for the reports, checks the evidence, integrates useful changes and explains which contributions it used. If you choose a pair that excludes the host, the host still coordinates and synthesizes the result.

## Quick Start (Codex Plugin)

With Node.js 20+, Git, Codex and an authenticated Antigravity CLI, run these commands from this repository root.

```bash
codex plugin marketplace add "$PWD"
codex plugin add mux@agent-mux-local
```

In a new Codex conversation, select `$mux:delegate` and describe a task. Codex coordinates Antigravity workers and opens the live dashboard beside the chat on supported desktop clients. See the [Codex plugin guide](plugins/codex/README.md) for all five skills, the dashboard, worktrees and permissions.

## Quick Start (Antigravity Plugin)

See [`plugins/antigravity/README.md`](plugins/antigravity/README.md) for full documentation.

### Install from a local checkout

```bash
agy plugin validate plugins/antigravity --strict --json
agy plugin install "$PWD/plugins/antigravity"
```

### Install from GitHub

```bash
agy plugin install https://github.com/ztpublic/AgentMux/tree/main/plugins/antigravity
```

## Development

Both plugins run without runtime npm dependencies. Both dashboards build from `plugins/antigravity/ui-src/`. The HTML, styles and views are shared. Each plugin bundles its own host connection into a self-contained `ui/board.html`.

```bash
npm --prefix plugins/antigravity install   # Dev dependencies (@modelcontextprotocol/ext-apps, esbuild)
npm run build:ui                           # Builds both self-contained board.html files
npm test                                   # Runs both plugin suites and cross-host provider tests
npm run test:live                          # Runs live integration tests against local codex app-server
npm run test:live:codex                    # Runs real Antigravity turns through an isolated Codex install
npm run validate                           # Checks both plugins with their host CLIs
npm run validate:codex                     # Tests Codex discovery and dispatch with a mock agy
```

## License

MIT — see [LICENSE](LICENSE).
