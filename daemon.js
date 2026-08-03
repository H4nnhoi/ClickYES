#!/usr/bin/env node
/**
 * ClickYes — local approval daemon
 * -------------------------------------------------------------
 * A zero-dependency HTTP server that receives approval requests from
 * Claude Code / Codex CLI hooks, surfaces them in a native-looking macOS
 * notification UI, and returns the user's decision (yes / yes-and / no)
 * back to the blocked agent.
 *
 * Endpoints:
 *   POST /api/request   -> hook posts a normalized request; long-polls until decided/timeout
 *   GET  /api/queue     -> UI polls pending + recently-decided requests
 *   POST /api/decide    -> UI posts {id, action, note}; resolves the held request
 *   GET  /              -> serves the ClickYes UI
 *
 * No external packages. Node >= 18.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const PORT = Number(process.env.CLICKYES_PORT || 4756);
const SETTINGS_FILE = path.join(__dirname, '.clickyes-settings.json');
const envTimeout = process.env.CLICKYES_TIMEOUT_MS;
let settings = { timeoutMs: envTimeout == null ? 0 : Math.max(0, Number(envTimeout) || 0) };
try {
  const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  if (envTimeout == null && Number.isFinite(saved.timeoutMs)) settings.timeoutMs = Math.max(0, saved.timeoutMs);
} catch (_) {}
const DECIDED_TTL_MS = 6000; // keep decided items visible in the UI briefly
const UI_DIR = path.join(__dirname, 'ui');
const IS_MAC = process.platform === 'darwin';
const NATIVE_APPS = {
  claude: path.join(__dirname, 'build', 'ClickYes-Claude.app'),
  codex: path.join(__dirname, 'build', 'ClickYes-Codex.app'),
};
const LEGACY_NATIVE_APP = path.join(__dirname, 'build', 'ClickYes.app');

/** @type {Map<string, any>} id -> request record (with held res + timer) */
const pending = new Map();
/** recently decided, kept for a short TTL so the UI can show the result strip */
let decided = [];

let seq = 0;
const newId = () => `cy_${Date.now().toString(36)}_${(seq++).toString(36)}`;

// ---------------------------------------------------------------------------
// Title + risk classification (single source of truth for hook + UI)
// ---------------------------------------------------------------------------
function titleFor(tool, command) {
  const t = (tool || '').toLowerCase();
  const c = (command || '').toLowerCase();
  if (t.includes('bash') || t.includes('shell') || t.includes('exec') || t === 'run') {
    if (/^\s*git\s+push/.test(c)) return 'Push to Remote Repository';
    if (/^\s*git\s+commit/.test(c)) return 'Create Commit';
    if (/^\s*git\s+/.test(c)) return 'Run Git Command';
    if (/\b(npm|yarn|pnpm|pip|apt|brew)\b/.test(c) && /\b(install|add|i)\b/.test(c)) return 'Install Dependencies';
    if (/^\s*rm\b/.test(c)) return 'Delete Files';
    if (/^\s*(mv|cp)\b/.test(c)) return 'Move / Copy Files';
    if (/^\s*docker\b/.test(c)) return 'Run Docker Command';
    return 'Execute Terminal Command';
  }
  if (t === 'write' || t === 'create' || t.includes('create_file')) return 'Write File';
  if (t === 'edit' || t === 'multiedit' || t.includes('str_replace') || t.includes('apply_patch') || t.includes('patch')) return 'Apply File Edit';
  if (t === 'read' || t === 'view' || t.includes('read_file')) return 'Read File';
  if (t.includes('web') || t.includes('fetch')) return 'Access the Web';
  if (t.includes('rename') || t.includes('refactor')) return 'Apply Refactoring';
  return tool ? `Run ${tool}` : 'Approval Request';
}

const HIGH = [
  /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r/, // rm -rf / -fr
  /\bsudo\b/, /:\s*\(\s*\)\s*\{/, /\bmkfs\b/, /\bdd\s+if=/, />\s*\/dev\/sd/,
  /\bgit\s+push\b[^\n]*(--force|\s-f\b)/, /\bgit\s+push\b[^\n]*--force-with-lease/,
  /\bgit\s+reset\s+--hard\b/, /\bgit\s+clean\s+-[a-z]*d[a-z]*f|\bgit\s+clean\s+-[a-z]*f[a-z]*d/,
  /\bchmod\s+-?R?\s*777\b/, /\|\s*(sudo\s+)?(sh|bash|zsh)\b/, /curl[^|]*\|\s*(sh|bash)/, /wget[^|]*\|\s*(sh|bash)/,
  /\bdrop\s+(table|database)\b/, /\btruncate\s+table\b/, /\bdelete\s+from\b/,
  /\bshutdown\b|\breboot\b|\bkillall\b/, /\bnpm\s+publish\b/, /\bgit\s+push\b[^\n]*\s(main|master)\b/,
];
const MEDIUM = [
  /\bgit\s+push\b/, /\bgit\s+commit\b/, /\bgit\s+merge\b/, /\bgit\s+checkout\b/, /\bgit\s+rebase\b/, /\bgit\s+tag\b/,
  /\b(npm|yarn|pnpm)\s+(install|add|update|upgrade|remove|uninstall)\b/, /\bpip\s+install\b/,
  /\bapt(-get)?\s+(install|remove|purge)\b/, /\bbrew\s+(install|uninstall|upgrade)\b/,
  /\brm\b/, /\bmv\b/, /\bcp\s+-[a-z]*r/, /\bdocker\s+(rm|rmi|prune|build|run)\b/,
  /\bmigrate\b/, /\bmake\b/, /\bkubectl\s+(apply|delete)\b/, /\bterraform\s+(apply|destroy)\b/,
];

function classify(tool, command, rawInput) {
  const t = (tool || '').toLowerCase();
  const c = command || '';
  if (t.includes('bash') || t.includes('shell') || t.includes('exec') || t === 'run') {
    if (HIGH.some((r) => r.test(c))) return 'high';
    if (MEDIUM.some((r) => r.test(c))) return 'medium';
    // pure read-only shell
    if (/^\s*(ls|cat|pwd|echo|grep|find|head|tail|git\s+(status|log|diff|show|branch)|which|whoami|env|date)\b/.test(c)) return 'safe';
    return 'medium';
  }
  // file-writing tools mutate the working tree
  if (t === 'write' || t === 'create' || t.includes('create_file') ||
      t === 'edit' || t === 'multiedit' || t.includes('str_replace') ||
      t.includes('apply_patch') || t.includes('patch') || t.includes('rename')) {
    const fp = (rawInput && (rawInput.file_path || rawInput.path)) || '';
    if (/\.env|secret|credential|\.pem|id_rsa|\.aws|\.ssh/i.test(String(fp))) return 'high';
    return 'medium';
  }
  if (t === 'read' || t === 'view' || t.includes('read_file') || t === 'ls' || t.includes('glob') || t.includes('grep')) return 'safe';
  if (t.includes('web') || t.includes('fetch')) return 'medium';
  return 'medium';
}

function riskRationale(risk, tool, command) {
  if (risk === 'high') return 'High-impact or irreversible operation. Review the exact command carefully — it may delete data, rewrite history, escalate privileges, or run remote code.';
  if (risk === 'medium') return 'Modifies your working tree, dependencies, or remote state. Reversible in most cases (e.g. via git), but review before approving.';
  return 'Read-only or low-impact operation. No files or remote state are modified.';
}

// ---------------------------------------------------------------------------
// Native notification banner (macOS) — no-ops elsewhere
// ---------------------------------------------------------------------------
function notify(rec) {
  const line = rec.command ? rec.command.slice(0, 120) : rec.tool;
  if (!IS_MAC) {
    console.log(`\x1b[33m[ClickYes]\x1b[0m approval needed (${rec.agent}/${rec.risk}): ${rec.title} — ${line}`);
    return;
  }
  const nativeApp = NATIVE_APPS[rec.agent] || LEGACY_NATIVE_APP;
  if (fs.existsSync(nativeApp)) {
    const baseURL = `http://127.0.0.1:${PORT}`;
    const lifetime = settings.timeoutMs > 0 ? String(Math.ceil(settings.timeoutMs / 1000) + 10) : '0';
    execFile('open', [
      '-na', nativeApp, '--args',
      '--id', rec.id,
      '--agent', rec.agentName,
      '--title', rec.title,
      '--body', line,
      '--risk', rec.risk,
      '--base-url', baseURL,
      '--lifetime', lifetime,
    ], (err) => {
      if (err) console.error('[ClickYes] native notifier failed:', err.message);
    });
    return;
  }
  const sound = rec.risk === 'high' ? 'Sosumi' : rec.risk === 'medium' ? 'Funk' : 'Glass';
  const esc = (s) => String(s || '').replace(/["\\]/g, '\\$&');
  const script =
    `display notification "${esc(line)}" with title "ClickYes — ${esc(rec.agentName)}" ` +
    `subtitle "${esc(rec.title)} · ${rec.risk.toUpperCase()} risk" sound name "${sound}"`;
  execFile('osascript', ['-e', script], (err) => { if (err) console.error('[ClickYes] osascript failed:', err.message); });
}

function openBrowser(url) {
  if (IS_MAC) execFile('open', [url], () => {});
  else if (process.platform === 'win32') execFile('cmd', ['/c', 'start', '', url], () => {});
  else execFile('xdg-open', [url], () => {});
}

// ---------------------------------------------------------------------------
// Queue helpers
// ---------------------------------------------------------------------------
function pruneDecided() {
  const cut = Date.now() - DECIDED_TTL_MS;
  decided = decided.filter((d) => d.decidedAt > cut);
}

function publicView() {
  pruneDecided();
  const list = [];
  for (const rec of pending.values()) {
    list.push(viewOf(rec, 'pending'));
  }
  for (const d of decided) list.push(viewOf(d, d.action));
  // newest first
  list.sort((a, b) => b.createdAt - a.createdAt);
  return list;
}

function viewOf(rec, status) {
  return {
    id: rec.id,
    agent: rec.agent,
    agentName: rec.agentName,
    tool: rec.tool,
    title: rec.title,
    command: rec.command,
    cwd: rec.cwd,
    risk: rec.risk,
    riskRationale: rec.riskRationale,
    rawInput: rec.rawInputStr,
    createdAt: rec.createdAt,
    status,
    note: rec.note || '',
  };
}

function resolveRequest(id, action, note) {
  const rec = pending.get(id);
  if (!rec) return false;
  clearTimeout(rec.timer);
  pending.delete(id);
  rec.action = action;
  rec.note = note || '';
  rec.decidedAt = Date.now();
  decided.push(rec);
  try {
    rec.res.writeHead(200, { 'Content-Type': 'application/json' });
    rec.res.end(JSON.stringify({ action, note: note || '' }));
  } catch (_) {}
  return true;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => resolve(data));
    req.on('error', () => resolve(''));
  });
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

function serveStatic(res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  rel = decodeURIComponent(rel.split('?')[0]);
  const filePath = path.normalize(path.join(UI_DIR, rel));
  if (!filePath.startsWith(UI_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(filePath, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = req.url || '/';

  // --- hook posts a request and waits (long-poll) ---
  if (req.method === 'POST' && url === '/api/request') {
    const body = await readBody(req);
    let p; try { p = JSON.parse(body || '{}'); } catch { return json(res, 400, { error: 'bad json' }); }

    const agent = (p.agent || 'claude').toLowerCase();
    const agentName = agent === 'codex' ? 'Codex' : agent === 'gpt5' ? 'GPT-5' : agent === 'gemini' ? 'Gemini' : 'Claude';
    const tool = p.tool || 'unknown';
    const command = p.command || '';
    const rawInput = p.rawInput && typeof p.rawInput === 'object' ? p.rawInput : {};
    const risk = p.risk || classify(tool, command, rawInput);

    const rec = {
      id: newId(),
      agent, agentName, tool, command,
      cwd: p.cwd || '',
      title: titleFor(tool, command),
      risk,
      riskRationale: riskRationale(risk, tool, command),
      rawInputStr: (() => { try { return JSON.stringify(rawInput, null, 2).slice(0, 2000); } catch { return ''; } })(),
      createdAt: Date.now(),
      res,
    };
    pending.set(rec.id, rec);
    notify(rec);

    rec.timer = settings.timeoutMs > 0 ? setTimeout(() => {
      pending.delete(rec.id);
      try { json(res, 200, { action: 'timeout' }); } catch (_) {}
    }, settings.timeoutMs) : null;

    res.on('close', () => { // agent gave up / cancelled
      if (!res.writableEnded && pending.has(rec.id)) {
        if (rec.timer) clearTimeout(rec.timer);
        pending.delete(rec.id);
      }
    });
    return; // response is sent later, on decide/timeout
  }

  // --- UI polls the queue ---
  if (req.method === 'GET' && url.startsWith('/api/queue')) {
    return json(res, 200, { items: publicView(), ts: Date.now() });
  }

  // --- UI submits a decision ---
  if (req.method === 'POST' && url === '/api/decide') {
    const body = await readBody(req);
    let p; try { p = JSON.parse(body || '{}'); } catch { return json(res, 400, { error: 'bad json' }); }
    const ok = resolveRequest(p.id, p.action, p.note);
    return json(res, ok ? 200 : 404, { ok });
  }

  if (req.method === 'GET' && url === '/api/health') {
    return json(res, 200, { ok: true, pending: pending.size, platform: process.platform });
  }

  if (req.method === 'GET' && url === '/api/settings') {
    return json(res, 200, settings);
  }

  if (req.method === 'POST' && url === '/api/settings') {
    const body = await readBody(req);
    let p; try { p = JSON.parse(body || '{}'); } catch { return json(res, 400, { error: 'bad json' }); }
    const timeoutMs = Number(p.timeoutMs);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 24 * 60 * 60 * 1000) {
      return json(res, 400, { error: 'timeoutMs must be between 0 and 86400000' });
    }
    settings = { timeoutMs: Math.round(timeoutMs) };
    try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2) + '\n'); }
    catch (error) { return json(res, 500, { error: error.message }); }
    return json(res, 200, settings);
  }

  // --- static UI ---
  if (req.method === 'GET') return serveStatic(res, url);

  res.writeHead(405); res.end('method not allowed');
});

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${PORT}`;
  console.log(`ClickYes daemon listening on ${url}`);
  console.log(`  platform: ${process.platform}${IS_MAC ? ' (native notifications on)' : ' (notifications logged to console)'}`);
  if (IS_MAC && !Object.values(NATIVE_APPS).every((app) => fs.existsSync(app))) {
    console.log('  native action buttons unavailable; run: bash build-native.sh');
  }
  console.log(`  approval timeout: ${settings.timeoutMs ? `${Math.round(settings.timeoutMs / 1000)}s` : 'until interaction'}`);
  if (process.argv.includes('--open')) openBrowser(url);
});

process.on('SIGINT', () => { console.log('\nClickYes daemon stopping.'); process.exit(0); });
