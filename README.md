# Myelin

**Understand it now. Recall it later.**

Myelin is a self-hosted workspace for studying hard material with an LLM and remembering what you learn. Work through math, ML, research papers, codebases, systems, science, or writing. Myelin turns the concepts and gaps into practice, then brings them back over days and weeks.

Anki asks you to write cards and rate your recall. Myelin extracts concepts as you study and grades your answers, from derivations and code to explanations, spot-the-flaw diagnoses, inline blanks, and quick multiple-choice checks. No card writing or Easy/Hard buttons. Where ChatGPT gives you a conversation, Myelin keeps an event-sourced record of what you know and schedules prerequisites before the topics that depend on them.

Run Myelin locally or on a small server for yourself and a few friends. Each invited user has a separate, private SQLite record.

## How it works

### Explore

Bring a paper, problem, code snippet, or question. Work through it with a peer-level reasoning partner. Select a phrase to open the **`Cite` | `???` | `Practice`** pill: cite the passage in your conversation, queue an “I don't understand this” flag, or send it straight to practice.

Myelin adds new ideas and gaps to your knowledge map automatically. Material you already know stays out.

### Practice

Practice in short, mixed sittings, ordered by your prerequisite graph so foundations come first. The exercise fits the material:

- Quick Snap MCQs.
- Derivation or code blanks with a single hole to fill.
- Spot-the-Flaw exercises: select the faulty step.
- Short answers, open derivations, or code.
- Two-beat mini-arcs with one shared setup.

Drills progress through four depths:

- `recall`: state the core idea.
- `rebuild`: derive it again from prerequisites.
- `explain`: justify why it holds.
- `use`: apply it in a new case.

Feedback highlights the exact spans it refers to in your answer. Use `Tidy ⌘⇧F` to clean up typos and notation.

### Progress

Track due reviews, mastery by topic, and thinking habits. During idle time after practice, background **Dream** passes use your configured LLM to consolidate a concise `learner.md` profile. That profile helps coaching adapt to your notation and recurring slips. Disable these passes with `MYELIN_AUTO_DREAM=0`.

## Quick start

### Prerequisites

- **Node.js >= 22.** Use `npm` for this workspace, never `pnpm`.
- **An LLM provider:**
  - **OpenRouter API key** for local runs or Docker deploys.
  - **Antigravity (`agy`) CLI** for local runs only, using your subscription without an API key. Install it, authenticate, and add it to `PATH`.

### Install, configure, and run

```bash
git clone https://github.com/limiteinductive/myelin.git
cd myelin
npm install
cp .env.example .env
```

Choose your provider in `.env`. Myelin loads `.env` automatically from your current directory and the repo root. Never commit it.

- **OpenRouter:** set `OPENROUTER_API_KEY=...`. In `.env`, **comment out or replace** the `MYELIN_JUDGE_MODEL=agy/...` line copied from `.env.example`. Leave `MYELIN_JUDGE_MODEL` unset to use `google/gemini-4-neon`, or set an OpenRouter model ID such as `google/gemini-2.5-flash`.
- **Local `agy` CLI:** keep `MYELIN_JUDGE_MODEL=agy/gemini-4-neon-low`, or choose another model your CLI supports. Set `MYELIN_AGY_BIN=/path/to/agy` if `agy` is not on `PATH`.

Build all packages, including the Solid 2.0 web app, then start the server:

```bash
npm run build
npm link -w @myelin/cli   # optional: puts `myelin` on PATH
myelin up                 # or: node packages/cli/dist/main.js up
```

> Build before `myelin up`: without the built web app, the server serves only the API. It can also start without a valid LLM key or `agy` CLI; the configuration error appears when you send your first message.

### Sign in

On first run, `myelin up` creates your data directory at `~/.myelin/data` (or `$MYELIN_DATA`) and your first user (`--name me`). It prints a **one-time sign-in link** at `http://127.0.0.1:4317` by default. Open it in your browser to sign in and set that device's session cookie.

Generate a fresh link for each browser or phone. Reuse your name for another device, or choose a new name to give a friend a separate record. Links are valid for 7 days:

```bash
myelin invite me       # adds another device for `me`
myelin invite alex     # creates a new user `alex` with a separate record
```

### Your first five minutes

1. Open the sign-in link printed by `myelin up`.
2. In **Explore**, work through a paper section, a tricky concept, or a code snippet. Select a confusing passage to use **`Cite`**, **`???`**, or **`Practice`**.
3. With a few concepts on your map, switch to **Practice**. Your first mixed sitting opens automatically; **Progress** updates as you go.

To seed your map from an existing study-mode log, run `myelin import study-mode <path>`.

## Connecting an AI agent (MCP)

Connect **Claude Code**, **Codex**, **T3 Code**, or another MCP client with `myelin mcp`. This stdio bridge connects your agent to Myelin's Streamable HTTP MCP server at `/mcp`. The endpoint requires a dedicated Bearer token and never accepts browser cookies.

### 1. Issue a token

Create a token for your user. Tokens are **read-only by default** and stored as hashes:

```bash
myelin token issue me --label claude-code --write-file ~/.myelin/mcp.token
```

### 2. Configure your MCP host

Configure your agent to run `myelin mcp` over stdio. If you skipped `npm link`, use `node /abs/path/to/myelin/packages/cli/dist/main.js mcp` instead. In the example below, replace the token file path with your own absolute path:

```json
{
  "mcpServers": {
    "myelin": {
      "command": "myelin",
      "args": [
        "mcp",
        "--url", "http://127.0.0.1:4317/mcp",
        "--token-file", "/Users/you/.myelin/mcp.token"
      ]
    }
  }
}
```

If you omit the URL, `myelin mcp` uses `MYELIN_MCP_URL`, falling back to `http://127.0.0.1:4317/mcp`. Supply the token through `MYELIN_MCP_TOKEN_FILE` or `MYELIN_MCP_TOKEN` as an alternative.

### Available MCP tools

| Tool | Access | Purpose |
| --- | --- | --- |
| `get_learning_snapshot` | Read (default) | Read `learner.md`, active goals, review and mastery counts, and recent activity |
| `search_memory` | Read (default) | Search the full text of units, practice attempts, explorations, briefings, and notes |
| `get_unit_graph` | Read (default) | Inspect prerequisites, dependents, recall state, and recent evidence for a unit |
| `read_thread` | Read (default) | Read an attempt, exploration, briefing, or page transcript, with pagination |
| `upsert_unit`, `link_prerequisite`, `note_habit` | Write (requires explicit grants) | Propose units, link prerequisites, or record observed thinking habits |

## Configuration

Configure Myelin through `.env`. Keep both `.env` and `data/` out of version control.

| Variable | Default | Purpose |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | — | Required for `deploy` and local runs that do not use `agy/*` |
| `MYELIN_JUDGE_MODEL` | `google/gemini-4-neon` | Base model for all roles: any OpenRouter model ID, or `agy/<model>` for the local Antigravity CLI |
| `MYELIN_DRILL_MODEL`, `MYELIN_CLARIFY_MODEL`, `MYELIN_EXPLORE_MODEL`, `MYELIN_PROMPT_MODEL`, `MYELIN_SIDECAR_MODEL`, `MYELIN_TIDY_MODEL` | inherits `MYELIN_JUDGE_MODEL` | Optional per-role model overrides |
| `MYELIN_JUDGE_EFFORT` | — | Optional reasoning effort hint, where supported |
| `MYELIN_AGY_BIN` | `agy` | Path to your local Antigravity CLI binary |
| `MYELIN_AGY_TRANSPORT` | — | Optional transport override for `agy` |
| `MYELIN_DATA` | `~/.myelin/data` | Stores `registry.sqlite` and each user's SQLite database |
| `MYELIN_URL` | `http://<host>:<port>` | Public base URL used in invite and sign-in links |
| `MYELIN_RWKV_DIR` | `data/models/sm72e25/sm72e25` | Optional RWKV-Instant (`sm72e25`) weights directory; must contain `architecture.json` and `weights.*.bin`. Fresh clones and Docker deploys omit `data/` and automatically fall back to calibrated FSRS-6 |
| `MYELIN_AUTO_DREAM` | enabled | Set to `0` or `false` to disable idle Dream profile updates |
| `MYELIN_RESOURCE_DIRS` | — | Extra read-only directories to expose to local `agy` sessions (optional) |
| `MYELIN_PERF_LOG` | `<data>/perf.jsonl` | Passive latency log, read by `myelin perf` |
| `MYELIN_WEB` | `packages/web/dist` | Location of the built static web assets |
| `MYELIN_MCP_URL` | `http://127.0.0.1:4317/mcp` | Server URL used by `myelin mcp` when no URL is passed |
| `MYELIN_MCP_TOKEN_FILE` / `MYELIN_MCP_TOKEN` | — | Token file path (preferred) or inline token value for `myelin mcp` |

## Self-hosting (`deploy`)

For HTTPS hosting, use a Linux host with Docker and point a domain to it:

```bash
myelin deploy <ssh-host> [--domain learn.example.com] [--name me]
```

Before you run `deploy`:

- **OpenRouter is required.** The Docker image does not include the local `agy` CLI. Set `OPENROUTER_API_KEY` and use an OpenRouter model ID for `MYELIN_JUDGE_MODEL` in place of `agy/...`.
- **Calibrated FSRS-6 is the remote default.** `deploy` does not upload `data/`. To use RWKV on the remote host, supply the weights separately.

Run `invite` or `metrics` remotely with `--on <ssh-host>`:

```bash
myelin invite alex --on <ssh-host>
myelin metrics me --on <ssh-host>
```

## CLI reference

Run `myelin --help` or `node packages/cli/dist/main.js --help` for command help.

```bash
myelin up [--port 4317] [--host 127.0.0.1] [--data DIR] [--name me]
myelin deploy <ssh-host> [--domain D] [--name me]
myelin invite <name> [--url URL] [--data DIR] [--on <ssh-host>]
myelin token issue [user] [--label NAME] [--write-file PATH] [--data DIR]
myelin token list [user] [--data DIR]
myelin token revoke <id> [--data DIR]
myelin mcp [--url URL] [--token-file PATH]
myelin import study-mode <path> [--user NAME] [--data DIR]
myelin metrics [name] [--data DIR] [--on <ssh-host>]
myelin perf [--data DIR] [--last N]
myelin memory [name] [--data DIR] [--last N]
```

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `⌘↵` / `Ctrl+↵` | Check / Send / Next (`↵` submits single-line short answers and inline blanks) |
| `⌘⇧F` | Clean up draft formatting and typos (`⌘Z` undoes) |
| `⌘\` | Toggle sidebar |
| `⌘[` / `⌘]` (or `⌥←` / `⌥→`) | Navigate back / forward |
| `1`–`5` | Select an MCQ option or a Spot-the-Flaw step |
| `Esc` | Cancel a request in progress or close a popover |

## Architecture & development

Myelin is a TypeScript monorepo built with `Node >= 22` and npm workspaces:

| Package | Role |
| --- | --- |
| [`packages/core`](packages/core) | Event-sourced knowledge graph and FSRS-6 scheduler; evidence-class and replay reducers |
| [`packages/server`](packages/server) | Hono HTTP, SSE, and `/mcp` server; SQLite store; optional RWKV-Instant recall scorer; sitting planner; pipelines for grading, Explore, and Dream |
| [`packages/web`](packages/web) | Solid 2.0 + Vite app for Explore, Practice, and Progress, with KaTeX math and selection citations |
| [`packages/cli`](packages/cli) | `myelin` CLI (`up`, `deploy`, `invite`, `token`, `mcp`, `import`, `metrics`, `perf`, `memory`) |

### Local development

```bash
npm run typecheck
npm run build
npm test
```

For server development with automatic restarts:

```bash
npm run watch:server
```

`npm run watch:server`, `npm run perf`, and `npm run memory` use `--data data/m4`. This development directory lives inside the repo, separate from `~/.myelin/data`.

`watch:server` restarts on changes to `packages/*/dist`. After a source edit, run `npm run build` or leave `tsc -w` running in a separate process.

### Contributing & agent instructions

- Read [AGENTS.md](AGENTS.md) first for workspace tooling (`npm` only), Solid 2.0 patterns, UI and token conventions (`--v2-*`), and engineering principles.
- Use [design/README.md](design/README.md) for visual tokens and layout principles.
- `CLAUDE.md` reflects an earlier single-thread architecture and has drifted from the shipped UI. For authoritative guidance, use [AGENTS.md](AGENTS.md) and the codebase.
