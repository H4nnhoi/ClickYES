# ClickYes

![ClickYes banner](docs/assets/clickyes-readme-banner-1920x480.png)

Surface **Claude Code** and **Codex CLI** approval requests as actionable macOS
notifications, and answer them — **Yes / Yes, and… / No** — directly from the
notification or the browser panel instead of the terminal prompt.

```
Claude Code / Codex  ──PreToolUse hook──▶  ClickYes daemon  ──▶  macOS banner
        ▲                                        │                     │
        └────────── allow / deny / ask ◀─────────┘   ◀── Yes/No ── ClickYes UI
```

The agent's tool call is **paused** at the hook until you decide in the UI, then
the decision is translated into exactly the JSON each agent expects.

---

## Requirements

- **Node.js ≥ 18** (Claude Code already needs it; install separately for Codex).
- **macOS + Swift compiler** for native notification action buttons. On
  Linux/Windows the daemon still
  runs and the UI works — banners are just printed to the console instead.
- No npm install needed. The daemon and hook use only Node built-ins.

## Quick start

```bash
# 1. start the daemon (opens the UI in your browser)
node clickyes/daemon.js --open
#    UI:  http://127.0.0.1:4756

# 2. wire the hook into your agents (backs up existing configs)
bash clickyes/install.sh            # both Claude Code + Codex, global
#    or: bash clickyes/install.sh --claude --project /path/to/repo
#    or: bash clickyes/install.sh --codex
```

The installer builds `build/ClickYes-Claude.app` and `build/ClickYes-Codex.app`
automatically when `swiftc` is available. Each agent has its own notification
icon and asks for macOS notification permission the first time it is used.

Then use Claude Code / Codex as usual. When they want to run a command, choose
**Yes**, **Yes, and…**, or **No** in the notification or ClickYes window.
`Yes, and…` opens a small instruction field before sending the decision.

---

## Manual setup

If you prefer editing configs yourself, replace `__CLICKYES__` with the absolute
path to this folder.

### Claude Code — `~/.claude/settings.json` (or `<repo>/.claude/settings.json`)

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|Edit|Write|MultiEdit|Update|NotebookEdit",
        "hooks": [
          { "type": "command", "command": "node __CLICKYES__/hook.js --agent claude" }
        ]
      }
    ]
  }
}
```

The `matcher` selects which tools require approval. Use `".*"` to gate every
tool call.

### Codex CLI — `~/.codex/hooks.json`

```json
{
  "hooks": {
    "PreToolUse": [
      { "hooks": [ { "type": "command", "command": "node __CLICKYES__/hook.js --agent codex" } ] }
    ]
  }
}
```

Also enable hooks in `~/.codex/config.toml`:

```toml
[features]
hooks = true
```

Then start Codex and run `/hooks` once to **trust** the new hook (Codex requires
trusting each hook by hash before it runs).

---

## How decisions map to each agent

| You click     | Claude Code result                                   | Codex result                                  |
| ------------- | ---------------------------------------------------- | --------------------------------------------- |
| **Yes**       | `permissionDecision: allow` — runs now               | pass-through (`{}`) — runs now                |
| **No**        | `permissionDecision: deny` + reason                  | `deny` + reason (tool blocked)               |
| **Yes, and…** | `deny` + your note as the reason → agent re-plans    | `deny` + your note → agent applies it, retries|

**Why "Yes, and…" denies:** the only reliable channel to feed your extra
instruction back to the model before it acts is the deny reason. The current
action is held, the agent reads your note (e.g. *"back up first, then proceed"*),
incorporates it, and re-requests. This is intentional and matches how Codex hooks
work (Codex acts on `deny` only).

### Fail-safe behavior

If the daemon is down or a configured request timeout is reached:

- **Claude Code** → `permissionDecision: ask` — falls back to the *native*
  permission prompt. It **never auto-allows** (auto-allow would silently bypass
  Claude Code's permission system).
- **Codex** → `deny` (fail-closed). Pass `--fail-open` on the hook command to let
  commands through instead.

---

## Risk classification

Every request is auto-tagged and color-coded, driving the card accent:

- **High (red)** — `rm -rf`, `sudo`, `git push --force`, `git reset --hard`,
  piping remote scripts to a shell, `DROP TABLE`, writes to `.env`/keys, etc.
- **Medium (yellow)** — `git push`/`commit`, dependency installs, `mv`/`rm`,
  file edits, docker/terraform/kubectl mutations, etc.
- **Safe (green)** — read-only shell (`ls`, `cat`, `git status`…) and read tools.

Edit the `HIGH` / `MEDIUM` arrays in `daemon.js` to tune the rules.

---

## Configuration

| Env var                | Default   | Meaning                                   |
| ---------------------- | --------- | ----------------------------------------- |
| `CLICKYES_PORT`        | `4756`    | Daemon port (set for both daemon + hook). |
| `CLICKYES_TIMEOUT_MS`  | `0`       | Wait timeout in ms; `0` keeps it pending until interaction. |
| `CLICKYES_AGENT`       | `claude`  | Default agent if `--agent` is omitted.    |

The daemon binds to `127.0.0.1` only — it is not reachable from the network.
You can also change the timeout from the local UI. The setting is saved locally
in `.clickyes-settings.json`; an environment variable takes precedence at startup.

---

## Files

```
clickyes/
├── daemon.js          # local approval server + risk engine + macOS banners
├── hook.js            # PreToolUse hook for both Claude Code and Codex
├── install.sh         # merges the hook into your agent configs (with backups)
├── ui/
│   ├── index.html     # live ClickYes panel (polls the daemon)
│   └── support.js     # DC runtime
└── config/            # copy-paste snippets if you don't use install.sh
```

---

## Limitations

- **Codex** `PreToolUse` covers the **shell tool** only. To gate non-shell
  actions (e.g. `apply_patch`, MCP tools), govern them at the MCP boundary; the
  hook reliably catches shell-routed commands. For details, see OpenAI's Codex
  hooks docs (the authoritative schema for Codex decision fields).
- The UI shows the request metadata ClickYes actually receives (command, cwd,
  tool, raw input, computed risk). It does not fabricate a git diff or AI
  reasoning that the hook payload doesn't contain.
- One user, local machine. This is an approval front-end, not a multi-user
  policy server.

## Troubleshooting

- **Card never appears** → is the daemon running on the same port the hook uses?
  Check `curl http://127.0.0.1:4756/api/health`.
- **Claude keeps showing its own prompt** → the daemon was unreachable, so the
  hook fell back to `ask`. Start the daemon.
- **Codex ignores the hook** → confirm `[features] hooks = true` and that you
  trusted the hook via `/hooks`.
