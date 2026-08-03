#!/usr/bin/env node
/**
 * ClickYes — PreToolUse hook (works for both Claude Code and Codex CLI)
 * -------------------------------------------------------------------------
 * Reads the tool-call JSON from stdin, forwards it to the ClickYes daemon,
 * waits for the user's decision, and prints the agent-specific JSON that the
 * caller expects on stdout.
 *
 * Usage in config:
 *   node /path/to/clickyes/hook.js --agent claude
 *   node /path/to/clickyes/hook.js --agent codex
 *
 * Decision mapping:
 *   yes      -> allow (Claude) / pass-through (Codex)
 *   no       -> deny  with reason
 *   yesand   -> deny  with reason = user's added instruction (agent re-plans)
 *   timeout / daemon unreachable:
 *       Claude -> "ask" (fall back to the native permission prompt — never auto-allow)
 *       Codex  -> deny  (fail-closed; Codex has no "ask") unless --fail-open
 */
'use strict';

const http = require('http');

const args = process.argv.slice(2);
const getFlag = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const AGENT = (getFlag('--agent', process.env.CLICKYES_AGENT || 'claude')).toLowerCase();
const PORT = Number(process.env.CLICKYES_PORT || 4756);
const FAIL_OPEN = args.includes('--fail-open');

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    if (process.stdin.isTTY) return resolve('');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
    // Codex/other callers sometimes pass JSON as argv[1] instead of stdin
    setTimeout(() => { if (!data) resolve(''); }, 50).unref();
  });
}

function normalize(raw) {
  let j = {};
  try { j = JSON.parse(raw || '{}'); } catch { j = {}; }
  // Some callers pass JSON as the first non-flag argv
  if (!j.tool_name && !j.tool && !j.toolName) {
    const argJson = args.find((a) => a.startsWith('{'));
    if (argJson) { try { j = JSON.parse(argJson); } catch (_) {} }
  }
  const tool = j.tool_name || j.tool || j.toolName || (j.hookSpecificOutput && j.hookSpecificOutput.toolName) || 'unknown';
  const ti = j.tool_input || j.toolInput || j.input || j.arguments || {};
  const command =
    ti.command || ti.cmd || ti.script ||
    (Array.isArray(ti.argv) ? ti.argv.join(' ') : null) ||
    (Array.isArray(ti.command) ? ti.command.join(' ') : null) ||
    ti.file_path || ti.path || j.command || '';
  const cwd = j.cwd || ti.cwd || j.workspace || process.cwd();
  return { tool, command: String(command || ''), cwd, rawInput: ti && typeof ti === 'object' ? ti : {} };
}

function ask(daemonPayload) {
  return new Promise((resolve) => {
    const body = Buffer.from(JSON.stringify(daemonPayload));
    const req = http.request(
      { host: '127.0.0.1', port: PORT, path: '/api/request', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({ action: 'error' }); } });
      }
    );
    req.on('error', () => resolve({ action: 'unreachable' }));
    req.write(body);
    req.end();
  });
}

// ---- agent-specific output -------------------------------------------------
function emitClaude(action, note, reasonTool) {
  let permissionDecision = 'ask';
  let reason = '';
  if (action === 'yes') { permissionDecision = 'allow'; reason = 'Approved by user via ClickYes.'; }
  else if (action === 'no') { permissionDecision = 'deny'; reason = 'Denied by user via ClickYes.'; }
  else if (action === 'yesand') {
    permissionDecision = 'deny';
    reason = `User approved this action but asked you to adjust it first: "${note}". Incorporate this instruction, then re-attempt.`;
  } else {
    // timeout / unreachable / error -> fall back to the native prompt, never auto-allow
    permissionDecision = 'ask';
    reason = 'ClickYes was unavailable; falling back to the standard permission prompt.';
  }
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason: reason },
  }));
  process.exit(0);
}

function emitCodex(action, note) {
  // Codex only acts on "deny"; anything else lets the command run as-is.
  let deny = false;
  let reason = '';
  if (action === 'no') { deny = true; reason = 'Denied by user via ClickYes.'; }
  else if (action === 'yesand') { deny = true; reason = `User approved with an adjustment: "${note}". Apply this instruction, then continue.`; }
  else if (action === 'yes') { deny = false; }
  else { // timeout / unreachable
    deny = !FAIL_OPEN;
    reason = 'ClickYes approval timed out (fail-closed). Re-run when the daemon is available, or pass --fail-open.';
  }
  if (deny) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    }));
    // Belt-and-suspenders for versions that block on exit code:
    process.exit(2);
  } else {
    process.stdout.write('{}');
    process.exit(0);
  }
}

(async () => {
  const raw = await readStdin();
  const n = normalize(raw);
  const decision = await ask({ agent: AGENT, tool: n.tool, command: n.command, cwd: n.cwd, rawInput: n.rawInput });
  const action = decision.action || 'error';
  const note = decision.note || '';
  if (AGENT === 'codex') emitCodex(action, note);
  else emitClaude(action, note, n.tool);
})();
