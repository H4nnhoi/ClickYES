#!/usr/bin/env bash
# ClickYes installer — wires the PreToolUse hook into Claude Code and/or Codex.
# Usage:  ./install.sh [--claude] [--codex] [--global|--project <dir>]
#   no target flags  -> installs both
#   --project <dir>  -> Claude hook goes to <dir>/.claude/settings.json (default: global ~/.claude)
set -euo pipefail

CLICKYES_DIR="$(cd "$(dirname "$0")" && pwd)"
DO_CLAUDE=false; DO_CODEX=false; SCOPE="global"; PROJECT_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --claude) DO_CLAUDE=true ;;
    --codex)  DO_CODEX=true ;;
    --global) SCOPE="global" ;;
    --project) SCOPE="project"; PROJECT_DIR="${2:-}"; shift ;;
    *) echo "unknown arg: $1"; exit 1 ;;
  esac; shift
done
if ! $DO_CLAUDE && ! $DO_CODEX; then DO_CLAUDE=true; DO_CODEX=true; fi

merge_json() { # merge_json <target-file> <node-merge-expression-file-of-fragment>
  local target="$1"; local fragmentFile="$2"; local agent="$3"
  mkdir -p "$(dirname "$target")"
  [[ -f "$target" ]] && cp "$target" "$target.clickyes.bak" && echo "  backed up -> $target.clickyes.bak"
  node - "$target" "$fragmentFile" "$CLICKYES_DIR" "$agent" <<'NODE'
const fs = require('fs');
const [target, fragmentFile, dir, agent] = process.argv.slice(2);
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } };
const cfg = read(target);
const cmd = `node ${dir}/hook.js --agent ${agent}`;
cfg.hooks = cfg.hooks || {};
cfg.hooks.PreToolUse = cfg.hooks.PreToolUse || [];
// drop any prior ClickYes entries so re-running is idempotent
cfg.hooks.PreToolUse = cfg.hooks.PreToolUse.filter(
  (g) => !(g.hooks || []).some((h) => (h.command || '').includes('clickyes') || (h.command || '').includes('/hook.js'))
);
const entry = agent === 'claude'
  ? { matcher: 'Bash|Edit|Write|MultiEdit|Update|NotebookEdit', hooks: [{ type: 'command', command: cmd }] }
  : { hooks: [{ type: 'command', command: cmd }] };
cfg.hooks.PreToolUse.push(entry);
fs.writeFileSync(target, JSON.stringify(cfg, null, 2) + '\n');
console.log('  wrote', target);
NODE
}

echo "ClickYes dir: $CLICKYES_DIR"

if [[ "$(uname -s)" == "Darwin" ]] && command -v swiftc >/dev/null 2>&1; then
  echo "Building native ClickYes notifier…"
  bash "$CLICKYES_DIR/build-native.sh"
fi

if $DO_CLAUDE; then
  echo "Installing Claude Code hook…"
  if [[ "$SCOPE" == "project" ]]; then
    [[ -z "$PROJECT_DIR" ]] && { echo "  --project needs a directory"; exit 1; }
    merge_json "$PROJECT_DIR/.claude/settings.json" "" "claude"
  else
    merge_json "$HOME/.claude/settings.json" "" "claude"
  fi
fi

if $DO_CODEX; then
  echo "Installing Codex hook…"
  merge_json "$HOME/.codex/hooks.json" "" "codex"
  echo "  NOTE: ensure ~/.codex/config.toml has:  [features]  hooks = true"
  echo "  Then run Codex and use /hooks to trust the new hook."
fi

echo "Done. Start the daemon with:  node $CLICKYES_DIR/daemon.js --open"
