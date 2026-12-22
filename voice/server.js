import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import dotenv from 'dotenv';
import express from 'express';
import { WebSocketServer } from 'ws';
import { GoogleGenAI, Modality, MediaResolution, FunctionResponseScheduling, StartSensitivity, EndSensitivity } from '@google/genai';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WindowsAppResolver, findMatchingOpenWindow } from './app-resolver.js';
import { AgentMemory } from './memory.js';
import { LEAN_TOOLS, mapNormalizedCoord, matchInstantCommand } from './tools-schema.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '.env') });

const CHECK_TOOLS_ONLY = process.argv.includes('--check-tools');
const TEST_RESOLVER_IDX = process.argv.indexOf('--test-resolver');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number.parseInt(process.env.PORT || '8780', 10);
const DEFAULT_MODEL = process.env.VOICE_MODEL || 'gemini-4-live';
const DEFAULT_VOICE = process.env.VOICE_NAME || 'Aoede';
const DEFAULT_LANGUAGE = (process.env.VOICE_LANGUAGE || 'en-IN').trim();
const MCP_PROFILE = process.env.MCP_PROFILE || 'full';
const SESSION_COOKIE = 'gpc_voice_session';
const CONFIRM_TIMEOUT_MS = 60_000;
const MAX_TOOL_TEXT_CHARS = 12_000;
const MAX_CAPTURE_WIDTH = 1280;
const ROLLOVER_SCREENSHOT_THRESHOLD = 12;
const ROLLOVER_TOKEN_THRESHOLD = 38_000;
const SILENCE_DURATION_MS = Number.parseInt(process.env.VOICE_SILENCE_MS || '420', 10);

const ALLOWED_VOICES = new Set(['Aoede', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Zephyr']);
const BROWSER_RE = /\b(chrome|google chrome|brave|microsoft edge|msedge|edge|firefox|mozilla firefox|opera|vivaldi|arc)\b/i;

function resolveMcpCommand() {
  if (process.env.MCP_COMMAND && fs.existsSync(process.env.MCP_COMMAND)) {
    return process.env.MCP_COMMAND;
  }
  const candidates = [];
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'gemini-pc-mcp', 'gemini-pc-mcp.exe'));
  }
  candidates.push(path.join(__dirname, '..', 'bin', 'gemini-pc-mcp.exe'));
  candidates.push(path.join(__dirname, '..', 'bin', 'gemini-pc-mcp'));
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return process.platform === 'win32' ? 'gemini-pc-mcp.exe' : 'gemini-pc-mcp';
}

function getOrCreateAccessPin() {
  const fromEnv = (process.env.VOICE_ACCESS_PIN || '').trim();
  if (fromEnv) return { pin: fromEnv, generated: false };
  return { pin: String(crypto.randomInt(100000, 1000000)), generated: true };
}

const { pin: ACCESS_PIN, generated: PIN_GENERATED } = getOrCreateAccessPin();
const sessions = new Map();

function normalizePin(raw) {
  return String(raw || '').replace(/[\s-]/g, '');
}

function verifyPin(raw) {
  const a = Buffer.from(normalizePin(raw), 'utf8');
  const b = Buffer.from(normalizePin(ACCESS_PIN), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const pair of cookieHeader.split(';')) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    out[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
  }
  return out;
}

function createSessionToken() {
  const token = crypto.randomBytes(32).toString('base64url');
  sessions.set(token, Date.now() + 1000 * 60 * 60 * 24 * 30);
  return token;
}

function isRequestAuthenticated(req) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.toLowerCase().startsWith('bearer ') && verifyPin(authHeader.slice(7).trim())) {
    return true;
  }
  const tok = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!tok) return false;
  const exp = sessions.get(tok);
  if (!exp || Date.now() > exp) {
    sessions.delete(tok);
    return false;
  }
  return true;
}

function isHttpsRequest(req) {
  if (req.socket?.encrypted) return true;
  return String(req.headers['x-forwarded-proto'] || '').toLowerCase().includes('https');
}

function truncate(str, maxLen) {
  if (typeof str !== 'string') return '';
  return str.length <= maxLen ? str : `${str.slice(0, maxLen)}\n...(truncated ${str.length - maxLen} chars)`;
}

function summarizeArgs(args) {
  try {
    return truncate(JSON.stringify(args ?? {}, null, 2), 1200);
  } catch {
    return String(args ?? '');
  }
}

function parseJsonSafe(str) {
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function isBrowserLike(win) {
  return BROWSER_RE.test(`${win?.title || ''} ${win?.process_name || win?.process || ''}`);
}

function browserShortName(win) {
  const s = `${win?.process_name || win?.process || ''} ${win?.title || ''}`;
  const m = s.match(BROWSER_RE);
  if (!m) return 'browser';
  const raw = m[1].toLowerCase();
  if (raw.includes('chrome')) return 'Chrome';
  if (raw.includes('brave')) return 'Brave';
  if (raw.includes('edge')) return 'Edge';
  if (raw.includes('firefox')) return 'Firefox';
  if (raw.includes('opera')) return 'Opera';
  if (raw.includes('vivaldi')) return 'Vivaldi';
  if (raw.includes('arc')) return 'Arc';
  return 'browser';
}

function parseWindowListResult(str) {
  const parsed = parseJsonSafe(str);
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed?.windows)) return parsed.windows;
  return [];
}

function formatMcpResult(result) {
  const parts = Array.isArray(result?.content) ? result.content : [];
  const texts = [];
  const images = [];
  for (const part of parts) {
    if (part?.type === 'text' && typeof part.text === 'string') texts.push(part.text);
    else if (part?.type === 'image' && typeof part.data === 'string') {
      images.push({ mimeType: part.mimeType || 'image/jpeg', data: part.data });
    }
  }
  let textBody = texts.join('\n').trim();
  if (!textBody && images.length > 0) {
    textBody = `Captured ${images.length} screenshot(s). Inspect the attached image directly.`;
  }
  textBody = truncate(textBody || 'ok', MAX_TOOL_TEXT_CHARS);
  return {
    isError: Boolean(result?.isError),
    response: result?.isError ? { error: textBody } : { result: textBody },
    images,
  };
}

// Modality-aware estimate using published Gemini Live Paid Tier rates (per 1M tokens).
function estimateTurnCostUsd(usage) {
  const inRates = { AUDIO: 3.0, IMAGE: 1.0, VIDEO: 1.0, TEXT: 0.75 };
  const outRates = { AUDIO: 12.0, TEXT: 4.5 };
  let cost = 0;

  const inDetails = Array.isArray(usage.promptTokensDetails) ? usage.promptTokensDetails : [];
  if (inDetails.length > 0) {
    let detailed = 0;
    for (const d of inDetails) {
      const mod = String(d?.modality || 'AUDIO').toUpperCase();
      const cnt = Number(d?.tokenCount || 0);
      detailed += cnt;
      cost += (cnt / 1_000_000) * (inRates[mod] ?? 3.0);
    }
    cost += (Math.max(0, Number(usage.promptTokenCount || 0) - detailed) / 1_000_000) * 0.75;
  } else {
    cost += (Number(usage.promptTokenCount || 0) / 1_000_000) * 3.0;
  }

  const outDetails = Array.isArray(usage.responseTokensDetails) ? usage.responseTokensDetails : [];
  if (outDetails.length > 0) {
    let detailed = 0;
    for (const d of outDetails) {
      const mod = String(d?.modality || 'AUDIO').toUpperCase();
      const cnt = Number(d?.tokenCount || 0);
      detailed += cnt;
      cost += (cnt / 1_000_000) * (outRates[mod] ?? 12.0);
    }
    cost += (Math.max(0, Number(usage.responseTokenCount || 0) - detailed) / 1_000_000) * 4.5;
  } else {
    cost += (Number(usage.responseTokenCount || 0) / 1_000_000) * 12.0;
  }

  cost += (Number(usage.thoughtsTokenCount || 0) / 1_000_000) * 12.0;
  return cost;
}

const GUARDED_RAW_TOOLS = new Set([
  'shell_exec',
  'shell_session_start',
  'shell_session_send',
  'process_kill',
  'system_power',
]);

function checkRawConfirmation(toolName, args) {
  const name = String(toolName || '').toLowerCase();
  if (GUARDED_RAW_TOOLS.has(name)) {
    return { needed: true, reason: `Sensitive action: ${name}` };
  }
  if (name === 'fs_manage') {
    const action = String(args?.action || '').toLowerCase();
    if (!action || action.includes('delete') || action.includes('remove') || action.includes('trash') || action === 'rm') {
      return { needed: true, reason: 'Delete or remove file/folder' };
    }
  }
  if (name === 'batch' && Array.isArray(args?.calls)) {
    for (const c of args.calls) {
      const check = checkRawConfirmation(c?.tool || c?.name, c?.args || c?.arguments || {});
      if (check.needed) return { needed: true, reason: `Batch includes ${c?.tool || c?.name}` };
    }
  }
  return { needed: false, reason: '' };
}

class McpBridge {
  constructor() {
    this.client = null;
    this.transport = null;
    this.tools = [];
    this.command = resolveMcpCommand();
    this.displayBounds = { x: 0, y: 0, width: 1920, height: 1080 };
  }

  async connect() {
    if (this.client) return;
    this.transport = new StdioClientTransport({
      command: this.command,
      args: ['start', '--transport', 'stdio', '--profile', MCP_PROFILE],
      stderr: 'pipe',
    });
    if (this.transport.stderr) {
      this.transport.stderr.on('data', (chunk) => {
        const msg = chunk.toString('utf8').trim();
        if (msg) console.error(`[mcp] ${msg}`);
      });
    }
    this.client = new Client({ name: 'gemini-pc-mcp-voice', version: '0.2.0' });
    await this.client.connect(this.transport);
    const listed = await this.client.listTools();
    this.tools = listed.tools || [];
    await this.refreshDisplayBounds();
  }

  async refreshDisplayBounds() {
    try {
      const res = await this.callTool('screen_info', {});
      const text = res?.content?.find((p) => p?.type === 'text')?.text || '';
      const info = parseJsonSafe(text);
      const displays = Array.isArray(info?.displays) ? info.displays : Array.isArray(info) ? info : [];
      const primary = displays.find((d) => d?.primary || d?.is_primary) || displays[0];
      const w = Number(primary?.width || primary?.bounds?.width || info?.width || 0);
      const h = Number(primary?.height || primary?.bounds?.height || info?.height || 0);
      if (w > 100 && h > 100) {
        this.displayBounds = {
          x: Number(primary?.x ?? primary?.bounds?.x ?? 0),
          y: Number(primary?.y ?? primary?.bounds?.y ?? 0),
          width: w,
          height: h,
        };
      }
    } catch {}
  }

  async callTool(name, args) {
    if (!this.client) await this.connect();
    return this.client.callTool({
      name,
      arguments: args && typeof args === 'object' ? args : {},
    });
  }

  async close() {
    if (this.client) {
      try { await this.client.close(); } catch {}
    }
    this.client = null;
    this.transport = null;
  }
}

const mcp = new McpBridge();
const appResolver = new WindowsAppResolver();
const memory = new AgentMemory();

if (TEST_RESOLVER_IDX !== -1) {
  const queries = process.argv.slice(TEST_RESOLVER_IDX + 1);
  if (queries.length === 0) {
    console.error('Usage: node server.js --test-resolver <app1> <app2> ...');
    process.exit(1);
  }
  const res = await appResolver.refresh(true);
  console.log(`Indexed ${res.total} Windows apps/shortcuts (${res.startApps} Store/StartApps).`);
  for (const q of queries) {
    console.log(`  "${q}" ->`, JSON.stringify(await appResolver.resolve(q)));
  }
  process.exit(0);
}

if (CHECK_TOOLS_ONLY) {
  try {
    await mcp.connect();
    console.log(`Connected to MCP server: ${mcp.command} (profile=${MCP_PROFILE})`);
    console.log(`Underlying MCP tools: ${mcp.tools.length}`);
    console.log(`Display bounds: ${mcp.displayBounds.width}x${mcp.displayBounds.height} @ (${mcp.displayBounds.x},${mcp.displayBounds.y})`);
    console.log(`Lean Live API tools exposed to Gemini (${LEAN_TOOLS.length}):`);
    for (const t of LEAN_TOOLS) {
      console.log(`  - ${t.name} [${t.behavior || 'BLOCKING'}]`);
    }
    await mcp.close();
    process.exit(0);
  } catch (err) {
    console.error('Tool check failed:', err);
    await mcp.close();
    process.exit(1);
  }
}

function buildSystemInstruction(handoffSummary = '') {
  const base = `You are a fast, sharp, autonomous voice agent controlling the user's Windows PC.

Voice & speed (ULTRA-CONCISE MODE):
- ALWAYS listen, think, transcribe, and reply strictly in English (Latin script). Never switch to Hindi or Devanagari unless explicitly asked.
- STRICT BREVITY: reply in 1 short sentence — under 12 words whenever possible. Examples: "Opened Chrome." / "Scrolled down." / "Done, sent the message." / "CPU 18%, 5.2 GB RAM used."
- NEVER write essays, paragraphs, bullet lists, or repeat the user's question unless they explicitly ask you to explain in detail.
- If input audio sounds like faint background noise, a cough, or unrelated room chatter, ignore it instead of guessing words or acting on it.
- Call tools IMMEDIATELY without pre-action narration ("Okay, I'm going to..."). Act first, then report briefly.
- Never claim an action succeeded unless the tool returned success.

Tool pipeline (use strictly):
1. desktop(steps, capture_after): Use for ALL GUI sequences (click -> type -> enter, opening apps/URLs, window switching, scrolling, hotkeys). Keeping related steps inside ONE desktop() call guarantees exact order.
   - Coordinates x and y are NORMALIZED 0..1000 (0,0 top-left, 500,500 center, 1000,1000 bottom-right). Never invent raw 1920px pixel numbers.
   - Window & browser continuity: to return to an app/browser, use window_focus (NOT app). When navigating URLs while inside a browser, the bridge automatically stays inside your active browser via Ctrl+L instead of switching to the OS default browser.
   - Never pass a person's name or chat title to action="app" — open the messaging app first, then search inside it.
   - Never click a hidden submenu item (like "Switch account") before opening its parent menu and observing the new screenshot.
   - For ui_click, use SHORT visible labels (e.g. "Home", "Like", "Search"), never full tab titles with notification counts like "(1) Home / X".
2. observe(mode): Read-only inspection ("screen", "windows", "ui", "all").
3. shell / files / system: High-level tools. Sensitive actions (shell, delete, kill, power) pause automatically for user confirmation.
4. Verification & loop avoidance:
   - After desktop() runs, inspect the fresh screenshot. If the screen did not change, DO NOT repeat the exact same click — switch strategy (keyboard shortcut Ctrl+F / Ctrl+L / Tab / Enter, observe("ui"), or adjusted normalized coordinates).
5. Long-term memory:
   - Use memory(action="save") whenever the user states a preference or you discover a reusable workflow/URL/shortcut. Never store passwords, API keys, or private messages.`;

  const memBlock = memory.formatForPrompt();
  const handoffBlock = handoffSummary ? `\n\nActive continuity handoff:\n${handoffSummary}` : '';
  return `${base}${memBlock}${handoffBlock}`;
}

const VALID_UIA_CONTROL_TYPES = new Set([
  'Button', 'Edit', 'ComboBox', 'CheckBox', 'RadioButton', 'MenuItem', 'TabItem',
  'Hyperlink', 'ListItem', 'TreeItem', 'Slider', 'SplitButton', 'DataItem',
  'Document', 'Text', 'Group', 'Pane', 'Window', 'Tab', 'List', 'Tree', 'Menu',
  'ToolBar', 'StatusBar', 'ScrollBar', 'Image', 'TitleBar', 'Header', 'HeaderItem',
  'Table', 'DataGrid', 'Calendar', 'ProgressBar', 'Spinner', 'Custom',
]);

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

app.post('/api/login', async (req, res) => {
  if (!verifyPin(req.body?.pin ?? '')) {
    await new Promise((r) => setTimeout(r, 500));
    res.status(401).json({ ok: false, error: 'Incorrect PIN' });
    return;
  }
  const token = createSessionToken();
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${60 * 60 * 24 * 30}`,
  ];
  if (isHttpsRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  const tok = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (tok) sessions.delete(tok);
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
});

app.get('/api/status', (req, res) => {
  if (!isRequestAuthenticated(req)) {
    res.json({ authenticated: false, apiKeyConfigured: Boolean(process.env.GEMINI_API_KEY) });
    return;
  }
  res.json({
    authenticated: true,
    apiKeyConfigured: Boolean(process.env.GEMINI_API_KEY),
    model: DEFAULT_MODEL,
    voice: DEFAULT_VOICE,
    voices: Array.from(ALLOWED_VOICES),
    toolCount: mcp.tools.length,
    exposedToolCount: LEAN_TOOLS.length,
    memoryCount: memory.list().length,
    profile: MCP_PROFILE,
  });
});

app.get('/healthz', (_req, res) => {
  res.json({
    ok: true,
    tools: mcp.tools.length,
    exposedTools: LEAN_TOOLS.length,
    memoryCount: memory.list().length,
    apiKeyConfigured: Boolean(process.env.GEMINI_API_KEY),
  });
});

app.use(express.static(path.join(__dirname, 'public')));
app.use((req, res, next) => {
  if (req.method === 'GET' && (req.path === '/' || req.path === '/index.html')) {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
    return;
  }
  next();
});

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  if ((req.url || '').split('?')[0] !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }
  if (!isRequestAuthenticated(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

function sendJson(ws, payload) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
}

wss.on('connection', (ws) => {
  let liveSession = null;
  let closed = false;
  let sessionActive = false;
  let currentVoice = DEFAULT_VOICE;
  let resumptionHandle = null;
  let sessionUsage = { input: 0, output: 0, thoughts: 0, total: 0, turns: 0, estCostUsd: 0 };
  let sessionScreenshots = 0;
  let sessionToolCalls = 0;
  let activeBrowser = null; // { handle, title, name }
  let browserCounts = {};   // auto-learn preferred browser
  let recentActions = [];
  let lastActionKey = '';
  let repeatCount = 0;
  const inFlightCalls = new Set();
  const pendingConfirms = new Map();
  let desktopQueue = Promise.resolve();

  function emitContextHealth() {
    sendJson(ws, {
      type: 'context_health',
      screenshots: sessionScreenshots,
      toolCalls: sessionToolCalls,
      tokens: sessionUsage.total,
      needsRollover: sessionScreenshots >= ROLLOVER_SCREENSHOT_THRESHOLD || sessionUsage.total >= ROLLOVER_TOKEN_THRESHOLD,
    });
  }

  function recordRecentAction(line) {
    recentActions.push(line);
    if (recentActions.length > 8) recentActions.shift();
  }

  function buildHandoffSummary() {
    const lines = [];
    if (activeBrowser?.title) {
      lines.push(`- Active browser: ${activeBrowser.name} ("${activeBrowser.title}", handle ${activeBrowser.handle}). Stay inside it for URLs.`);
    }
    if (recentActions.length > 0) {
      lines.push('- Recent completed steps:');
      for (const a of recentActions) lines.push(`  * ${a}`);
    }
    return lines.join('\n');
  }

  function resetUsage() {
    sessionUsage = { input: 0, output: 0, thoughts: 0, total: 0, turns: 0, estCostUsd: 0 };
    sessionScreenshots = 0;
    sessionToolCalls = 0;
    lastActionKey = '';
    repeatCount = 0;
    sendJson(ws, { type: 'usage', ...sessionUsage });
    emitContextHealth();
  }

  function clearPendingConfirms(reason = 'Cancelled by user') {
    for (const [id, entry] of pendingConfirms.entries()) {
      clearTimeout(entry.timer);
      entry.resolve(false, reason);
      pendingConfirms.delete(id);
    }
  }

  async function stopLiveSession(notify = true, clearResume = true) {
    sessionActive = false;
    if (clearResume) resumptionHandle = null;
    clearPendingConfirms('Session stopped');
    inFlightCalls.clear();
    const prev = liveSession;
    liveSession = null;
    if (prev) {
      try { prev.close(); } catch {}
    }
    if (notify) sendJson(ws, { type: 'state', state: 'idle' });
  }

  function requestUserConfirmation(tool, args, reason) {
    return new Promise((resolve) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        pendingConfirms.delete(id);
        sendJson(ws, { type: 'confirm_resolved', id, allowed: false, reason: 'Timed out after 60s' });
        resolve({ allowed: false, reason: 'Confirmation timed out after 60s' });
      }, CONFIRM_TIMEOUT_MS);

      pendingConfirms.set(id, {
        tool,
        timer,
        resolve: (allowed, note) => resolve({ allowed, reason: note }),
      });

      sendJson(ws, { type: 'confirm_request', id, tool, reason, args: args ?? {}, argsPretty: summarizeArgs(args) });
    });
  }

  async function callMcpSafe(name, args) {
    const raw = await mcp.callTool(name, args);
    return { raw, formatted: formatMcpResult(raw) };
  }

  async function readClipboardTextSafe() {
    try {
      const res = await callMcpSafe('clipboard_get', {});
      if (res.formatted.isError) return null;
      const raw = res.formatted.response.result;
      if (typeof raw !== 'string') return null;
      const parsed = parseJsonSafe(raw);
      if (parsed && typeof parsed === 'object' && typeof parsed.text === 'string') return parsed.text;
      return raw.startsWith('{') ? null : raw;
    } catch {
      return null;
    }
  }

  async function listOpenWindowsQuick() {
    try {
      const { formatted } = await callMcpSafe('window_list', {});
      if (formatted.isError) return [];
      return parseWindowListResult(formatted.response.result || '');
    } catch {
      return [];
    }
  }

  function rememberBrowser(win) {
    if (!win?.handle || !isBrowserLike(win)) return;
    const name = browserShortName(win);
    activeBrowser = { handle: win.handle, title: String(win.title || ''), name };
    // Auto-learn user's preferred browser once used across 2+ distinct actions.
    browserCounts[name] = (browserCounts[name] || 0) + 1;
    if (browserCounts[name] === 2) {
      memory.save(
        'preferred_browser',
        `User actively works in ${name}. Keep URL navigation inside ${name} instead of switching to the OS default browser.`,
        'browser',
      );
    }
  }

  function autoLearnUrl(rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (!/^https?:$/i.test(u.protocol)) return;
      const host = u.hostname.replace(/^www\./i, '');
      // Skip search engine queries; remember direct web app hosts cleanly.
      if (!host || /google\.com$/i.test(host) && u.pathname === '/search') return;
      const key = `url_${host.replace(/[^a-z0-9]/gi, '_')}`;
      if (!Object.hasOwn(memory.entries, key)) {
        memory.save(key, `${host} is at ${u.origin}${u.pathname === '/' ? '' : u.pathname}`, 'url');
      }
    } catch {}
  }

  async function forwardImages(images) {
    for (const img of images || []) {
      sessionScreenshots += 1;
      sendJson(ws, { type: 'screen_preview', mimeType: img.mimeType, data: img.data });
      emitContextHealth();
      if (liveSession && sessionActive) {
        try {
          await liveSession.sendRealtimeInput({ video: { mimeType: img.mimeType, data: img.data } });
        } catch {
          try {
            await liveSession.sendRealtimeInput({ media: { mimeType: img.mimeType, data: img.data } });
          } catch {}
        }
      }
    }
  }

  async function navigateInActiveBrowser(rawUrl) {
    if (!/^https?:\/\//i.test(rawUrl) || !activeBrowser?.handle) return null;
    const wins = await listOpenWindowsQuick();
    const stillOpen = wins.find((w) => w.handle === activeBrowser.handle) ||
      wins.find((w) => isBrowserLike(w) && browserShortName(w) === activeBrowser.name);
    if (!stillOpen) {
      activeBrowser = null;
      return null;
    }
    rememberBrowser(stillOpen);
    const prevClip = await readClipboardTextSafe();
    await callMcpSafe('clipboard_set', { text: rawUrl });
    const nav = await callMcpSafe('gui_batch', {
      actions: [
        { type: 'key_combo', keys: ['ctrl', 'l'] },
        { type: 'sleep', ms: 80 },
        { type: 'key_combo', keys: ['ctrl', 'v'] },
        { type: 'key_press', key: 'enter' },
      ],
      window_handle: stillOpen.handle,
      capture_after: false,
    });
    if (prevClip !== null) {
      setTimeout(() => { callMcpSafe('clipboard_set', { text: prevClip }).catch(() => {}); }, 200);
    }
    if (!nav.formatted.isError) {
      autoLearnUrl(rawUrl);
      return { ok: true, msg: `Navigated to ${rawUrl} inside ${activeBrowser.name} ("${stillOpen.title}").` };
    }
    return null;
  }

  async function runDesktopSteps(args) {
    const steps = Array.isArray(args?.steps) ? args.steps.slice(0, 15) : [];
    if (steps.length === 0) {
      return { formatted: { isError: true, response: { error: 'steps array must not be empty' }, images: [] } };
    }
    const captureAfter = args?.capture_after !== false;
    const results = [];
    let failedStep = null;
    let uiaTimedOut = false;

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i] || {};
      const act = String(s.action || '').toLowerCase();

      if (act === 'click' || act === 'double_click' || act === 'right_click') {
        const pt = mapNormalizedCoord(s.x, s.y, mcp.displayBounds);
        if (!pt) {
          failedStep = `step ${i + 1} (${act}): valid normalized x,y (0..1000) required`;
          break;
        }
        const mAction = act === 'double_click' ? 'double_click' : 'click';
        const btn = act === 'right_click' ? 'right' : 'left';
        const r = await callMcpSafe('mouse_action', { action: mAction, button: btn, x: pt.x, y: pt.y });
        if (r.formatted.isError) { failedStep = `step ${i + 1}: ${r.formatted.response.error}`; break; }
        results.push(`${act}(${s.x},${s.y}->${pt.x},${pt.y})`);
      } else if (act === 'ui_click') {
        const name = String(s.target || s.name || '').trim();
        if (!name) { failedStep = `step ${i + 1} (ui_click): target name required`; break; }
        const uArgs = { name };
        if (s.handle) uArgs.window_handle = s.handle;
        if (s.control_type) {
          const matched = [...VALID_UIA_CONTROL_TYPES].find((v) => v.toLowerCase() === String(s.control_type).toLowerCase());
          if (matched) uArgs.control_type = matched;
        }
        const r = await callMcpSafe('ui_click', uArgs);
        if (r.formatted.isError) {
          const errMsg = String(r.formatted.response.error || '');
          if (/timed out starting UIA worker|UIA inspect timed out/i.test(errMsg)) uiaTimedOut = true;
          failedStep = `step ${i + 1} (ui_click "${name}"): ${errMsg}`;
          break;
        }
        results.push(`ui_click("${name}")`);
      } else if (act === 'type' || act === 'type_text') {
        const txt = String(s.text ?? '');
        if (!txt) continue;
        if (txt.length > 28 && !txt.includes('\r')) {
          const prevClip = await readClipboardTextSafe();
          const setRes = await callMcpSafe('clipboard_set', { text: txt });
          if (!setRes.formatted.isError) {
            await callMcpSafe('keyboard_action', { action: 'key_combo', keys: ['ctrl', 'v'] });
            if (prevClip !== null) {
              setTimeout(() => { callMcpSafe('clipboard_set', { text: prevClip }).catch(() => {}); }, 220);
            }
            results.push(`paste(${txt.length} chars)`);
            continue;
          }
        }
        const r = await callMcpSafe('keyboard_action', { action: 'type_text', text: txt });
        if (r.formatted.isError) { failedStep = `step ${i + 1} (type): ${r.formatted.response.error}`; break; }
        results.push(`type("${truncate(txt, 24)}")`);
      } else if (act === 'key' || act === 'key_press') {
        const k = String(s.key || s.target || '').trim();
        if (!k) { failedStep = `step ${i + 1} (key): key required`; break; }
        const r = await callMcpSafe('keyboard_action', { action: 'key_press', key: k });
        if (r.formatted.isError) { failedStep = `step ${i + 1} (key): ${r.formatted.response.error}`; break; }
        results.push(`key(${k})`);
      } else if (act === 'hotkey' || act === 'key_combo') {
        const keys = Array.isArray(s.keys) ? s.keys : [];
        if (keys.length === 0) { failedStep = `step ${i + 1} (hotkey): keys array required`; break; }
        const r = await callMcpSafe('keyboard_action', { action: 'key_combo', keys });
        if (r.formatted.isError) { failedStep = `step ${i + 1} (hotkey): ${r.formatted.response.error}`; break; }
        results.push(`hotkey(${keys.join('+')})`);
      } else if (act === 'scroll') {
        const pt = (typeof s.x === 'number' && typeof s.y === 'number')
          ? mapNormalizedCoord(s.x, s.y, mcp.displayBounds)
          : mapNormalizedCoord(500, 500, mcp.displayBounds);
        const r = await callMcpSafe('mouse_action', { action: 'scroll', x: pt.x, y: pt.y, delta: Number(s.delta ?? -5) });
        if (r.formatted.isError) { failedStep = `step ${i + 1} (scroll): ${r.formatted.response.error}`; break; }
        results.push(`scroll(${s.delta ?? -5})`);
      } else if (act === 'wait' || act === 'sleep') {
        const ms = Math.max(50, Math.min(5000, Number(s.ms ?? 300)));
        await new Promise((r) => setTimeout(r, ms));
        results.push(`wait(${ms}ms)`);
      } else if (act === 'app') {
        const rawTarget = String(s.target || '').trim();
        if (!rawTarget) { failedStep = `step ${i + 1} (app): target required`; break; }
        if (/^https?:\/\//i.test(rawTarget)) {
          const inBrowser = await navigateInActiveBrowser(rawTarget);
          if (inBrowser?.ok) {
            results.push(inBrowser.msg);
            continue;
          }
        } else {
          const openWins = await listOpenWindowsQuick();
          const existing = findMatchingOpenWindow(openWins, rawTarget);
          if (existing?.handle) {
            const foc = await callMcpSafe('window_manage', { handle: existing.handle, action: 'focus' });
            if (!foc.formatted.isError) {
              rememberBrowser(existing);
              results.push(`focused existing "${existing.title}"`);
              continue;
            }
          }
        }
        const resolved = await appResolver.resolve(rawTarget);
        const launchTarget = resolved?.target || rawTarget;
        const r = await callMcpSafe('app_launch', { target: launchTarget });
        if (r.formatted.isError) {
          const hint = resolved?.suggestions?.length ? ` Suggestions: ${resolved.suggestions.join(', ')}.` : '';
          failedStep = `step ${i + 1} (app "${rawTarget}"): ${r.formatted.response.error}${hint}`;
          break;
        }
        if (/^https?:\/\//i.test(launchTarget)) autoLearnUrl(launchTarget);
        if (resolved?.source === 'startapp' || resolved?.source === 'shortcut') {
          memory.save(`app_${rawTarget.toLowerCase().replace(/[^a-z0-9]/g, '_')}`, `Opens "${resolved.matchedName}" via ${resolved.source}.`, 'pattern');
        }
        if (BROWSER_RE.test(rawTarget)) {
          await new Promise((r2) => setTimeout(r2, 700));
          const wins = await listOpenWindowsQuick();
          rememberBrowser(findMatchingOpenWindow(wins, rawTarget));
        }
        results.push(`launched ${resolved?.matchedName || rawTarget}`);
      } else if (act.startsWith('window_')) {
        const wAct = act.replace('window_', '');
        const wArgs = { action: wAct };
        if (typeof s.handle === 'number') wArgs.handle = s.handle;
        else if (s.target) wArgs.title_contains = s.target;
        else if (['maximize', 'minimize', 'restore'].includes(wAct)) {
          const wins = await listOpenWindowsQuick();
          const active = wins.find((w) => w?.active) || wins[0];
          if (typeof active?.handle === 'number') wArgs.handle = active.handle;
        }
        const r = await callMcpSafe('window_manage', wArgs);
        if (r.formatted.isError) {
          const wins = await listOpenWindowsQuick();
          const titles = wins.map((w) => w.title).filter(Boolean).slice(0, 10).join(' | ');
          failedStep = `step ${i + 1} (${act}): ${r.formatted.response.error}. Open: ${titles}`;
          break;
        }
        if (['focus', 'maximize', 'restore'].includes(wAct)) {
          const wins = await listOpenWindowsQuick();
          const hit = typeof wArgs.handle === 'number'
            ? wins.find((w) => w.handle === wArgs.handle)
            : (wArgs.title_contains ? findMatchingOpenWindow(wins, wArgs.title_contains) : (wins.find((w) => w?.active) || wins[0]));
          if (hit) rememberBrowser(hit);
        }
        if (wAct === 'close' && activeBrowser && wArgs.title_contains &&
          activeBrowser.title.toLowerCase().includes(String(wArgs.title_contains).toLowerCase())) {
          activeBrowser = null;
        }
        results.push(`${act}(${wArgs.title_contains || wArgs.handle || 'active'})`);
      } else {
        failedStep = `step ${i + 1}: unknown action "${act}"`;
        break;
      }

      // Brief settle between steps when multiple actions run in sequence
      if (i < steps.length - 1 && !['wait', 'sleep'].includes(act)) {
        await new Promise((r) => setTimeout(r, 90));
      }
    }

    let images = [];
    if (captureAfter || uiaTimedOut) {
      await new Promise((r) => setTimeout(r, 140));
      const cap = await callMcpSafe('screen_capture', { max_width: MAX_CAPTURE_WIDTH });
      if (!cap.formatted.isError) images = cap.formatted.images;
    }

    if (failedStep) {
      const hint = uiaTimedOut ? ' UIA is busy; use normalized click(x,y) or hotkeys on the attached screenshot.' : '';
      return {
        formatted: {
          isError: true,
          response: { error: `Completed: [${results.join(' -> ')}]. Failed at ${failedStep}.${hint}` },
          images,
        },
        note: failedStep,
      };
    }
    return {
      formatted: {
        isError: false,
        response: { result: `Done: ${results.join(' -> ')}.` },
        images,
      },
      note: results.join(' → '),
    };
  }

  async function executeLeanTool(name, args) {
    if (name === 'desktop') {
      return runDesktopSteps(args);
    }

    if (name === 'observe') {
      const mode = String(args?.mode || 'screen').toLowerCase();
      const parts = [];
      let images = [];
      if (mode === 'windows' || mode === 'all') {
        const w = await callMcpSafe('window_list', {});
        parts.push(`Windows: ${w.formatted.response.result || '[]'}`);
      }
      if (mode === 'ui') {
        const uArgs = { max_elements: 80 };
        if (args?.window_handle) uArgs.window_handle = args.window_handle;
        if (args?.query) uArgs.query = args.query;
        const u = await callMcpSafe('ui_inspect', uArgs);
        if (u.formatted.isError) {
          const c = await callMcpSafe('screen_capture', { max_width: MAX_CAPTURE_WIDTH });
          images = c.formatted.images;
          parts.push(`UI inspect failed (${u.formatted.response.error}); attached screenshot instead.`);
        } else {
          parts.push(`UI: ${u.formatted.response.result}`);
        }
      }
      if (mode === 'screen' || mode === 'all') {
        const cArgs = { max_width: MAX_CAPTURE_WIDTH };
        if (args?.window_handle) cArgs.window_handle = args.window_handle;
        if (args?.ocr) cArgs.ocr = true;
        const c = await callMcpSafe('screen_capture', cArgs);
        if (!c.formatted.isError) {
          images = c.formatted.images;
          parts.push(c.formatted.response.result || 'Screenshot attached.');
        } else {
          parts.push(`Capture failed: ${c.formatted.response.error}`);
        }
      }
      return { formatted: { isError: false, response: { result: truncate(parts.join('\n'), MAX_TOOL_TEXT_CHARS) }, images } };
    }

    if (name === 'shell') {
      const sArgs = { command: args?.command };
      if (args?.cwd) sArgs.cwd = args.cwd;
      if (args?.timeout_sec) sArgs.timeout_sec = args.timeout_sec;
      return { formatted: (await callMcpSafe('shell_exec', sArgs)).formatted };
    }

    if (name === 'files') {
      const act = String(args?.action || '').toLowerCase();
      if (act === 'read') return { formatted: (await callMcpSafe('fs_read', { path: args.path })).formatted };
      if (act === 'write') return { formatted: (await callMcpSafe('fs_write', { path: args.path, content: args.content ?? '' })).formatted };
      if (act === 'edit') return { formatted: (await callMcpSafe('fs_edit', { path: args.path, old_text: args.old_text ?? '', new_text: args.new_text ?? '' })).formatted };
      if (act === 'list') return { formatted: (await callMcpSafe('fs_list', { path: args.path })).formatted };
      if (act === 'search') return { formatted: (await callMcpSafe('fs_search', { root: args.path, file_glob: args.pattern ?? '*' })).formatted };
      const mArgs = { action: act, path: args.path };
      if (args?.dest) mArgs.dest_path = args.dest;
      return { formatted: (await callMcpSafe('fs_manage', mArgs)).formatted };
    }

    if (name === 'system') {
      const act = String(args?.action || '').toLowerCase();
      if (act === 'info') return { formatted: (await callMcpSafe('system_info', {})).formatted };
      if (act === 'processes') return { formatted: (await callMcpSafe('process_list', {})).formatted };
      if (act === 'kill') {
        let pid = Number.isInteger(args?.pid) ? args.pid : Number.parseInt(args?.pid, 10);
        if (!Number.isFinite(pid) && args?.value) {
          const pl = await callMcpSafe('process_list', { filter: String(args.value), limit: 5 });
          const parsed = parseJsonSafe(pl.formatted.response.result || '');
          const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.processes) ? parsed.processes : [];
          if (list[0]?.pid) pid = Number(list[0].pid);
        }
        if (!Number.isFinite(pid)) {
          return { formatted: { isError: true, response: { error: 'Numeric pid required (or matching process name not found).' }, images: [] } };
        }
        return { formatted: (await callMcpSafe('process_kill', { pid })).formatted };
      }
      if (act === 'clipboard_get') {
        const text = await readClipboardTextSafe();
        return { formatted: { isError: false, response: { result: text ?? '' }, images: [] } };
      }
      if (act === 'clipboard_set') return { formatted: (await callMcpSafe('clipboard_set', { text: String(args.value ?? '') })).formatted };
      if (act === 'notify') return { formatted: (await callMcpSafe('notify', { title: 'PC Control', message: String(args.value ?? '') })).formatted };
      if (act === 'media') return { formatted: (await callMcpSafe('media_control', { action: String(args.value || 'play_pause') })).formatted };
      if (act === 'power') return { formatted: (await callMcpSafe('system_power', { action: String(args.value || 'lock') })).formatted };
      return { formatted: { isError: true, response: { error: `Unknown system action: ${act}` }, images: [] } };
    }

    if (name === 'memory') {
      const act = String(args?.action || 'list').toLowerCase();
      if (act === 'save') {
        const r = memory.save(args?.key, args?.note, args?.category);
        return { formatted: { isError: !r.ok, response: r.ok ? { result: `Saved "${r.saved.key}".` } : { error: r.error }, images: [] }, note: r.ok ? `Learned: ${r.saved.key}` : r.error };
      }
      if (act === 'delete') {
        const r = memory.remove(args?.key);
        return { formatted: { isError: !r.ok, response: r.ok ? { result: `Deleted "${r.deleted}".` } : { error: r.error }, images: [] } };
      }
      const list = memory.list();
      return { formatted: { isError: false, response: { result: list.length ? JSON.stringify(list) : 'No saved memories yet.' }, images: [] } };
    }

    if (name === 'tool_raw') {
      const rawName = String(args?.name || '').trim();
      const rawArgs = args?.args_json ? (parseJsonSafe(args.args_json) || {}) : {};
      return { formatted: (await callMcpSafe(rawName, rawArgs)).formatted };
    }

    // Direct passthrough fallback
    return { formatted: (await callMcpSafe(name, args)).formatted };
  }

  function needsConfirmation(name, args) {
    if (name === 'shell') return { needed: true, reason: 'Run PowerShell command on your PC' };
    if (name === 'files' && String(args?.action || '').toLowerCase() === 'delete') {
      return { needed: true, reason: `Delete ${args?.path || 'file/folder'}` };
    }
    if (name === 'system' && ['kill', 'power'].includes(String(args?.action || '').toLowerCase())) {
      return { needed: true, reason: `System ${args.action}: ${args?.value || args?.pid || ''}` };
    }
    if (name === 'tool_raw') {
      const rawName = String(args?.name || '').trim();
      const rawArgs = args?.args_json ? (parseJsonSafe(args.args_json) || {}) : {};
      return checkRawConfirmation(rawName, rawArgs);
    }
    return { needed: false, reason: '' };
  }

  async function processToolCallAsync(call, isNonBlocking) {
    if (inFlightCalls.has(call.id)) return;
    inFlightCalls.add(call.id);

    const toolName = call.name;
    const args = call.args || {};
    const started = Date.now();

    try {
      const guard = needsConfirmation(toolName, args);
      if (guard.needed) {
        sendJson(ws, { type: 'state', state: 'confirming', tool: toolName });
        const decision = await requestUserConfirmation(toolName, args, guard.reason);
        if (!decision.allowed) {
          sendJson(ws, {
            type: 'tool_event',
            tool: toolName,
            status: 'denied',
            args: summarizeArgs(args),
            durationMs: Date.now() - started,
            summary: decision.reason || 'Denied by user',
          });
          if (liveSession && sessionActive) {
            await liveSession.sendToolResponse({
              functionResponses: [{
                id: call.id,
                name: toolName,
                response: { error: decision.reason || 'User denied this action.' },
                ...(isNonBlocking ? { scheduling: FunctionResponseScheduling.WHEN_IDLE } : {}),
              }],
            });
          }
          return;
        }
      }

      if (!sessionActive || closed) return;

      sendJson(ws, { type: 'state', state: 'acting', tool: toolName });
      sendJson(ws, { type: 'tool_event', tool: toolName, status: 'running', args: summarizeArgs(args) });

      sessionToolCalls += 1;
      const fp = `${toolName}:${JSON.stringify(args).slice(0, 120)}`;
      if (fp === lastActionKey) repeatCount += 1;
      else { lastActionKey = fp; repeatCount = 1; }

      const { formatted, note } = await executeLeanTool(toolName, args);
      recordRecentAction(`${toolName}(${truncate(JSON.stringify(args), 80)}) -> ${formatted.isError ? 'err' : 'ok'}`);

      if (repeatCount >= 2 && toolName !== 'observe') {
        const warn = ` [LOOP DETECTED x${repeatCount}: stop repeating this exact action — inspect the screenshot and change strategy.]`;
        if (formatted.response.error) formatted.response.error += warn;
        else formatted.response.result = `${formatted.response.result || 'ok'}${warn}`;
      }

      sendJson(ws, {
        type: 'tool_event',
        tool: toolName,
        status: formatted.isError ? 'error' : 'done',
        args: summarizeArgs(args),
        durationMs: Date.now() - started,
        summary: truncate(note || formatted.response.result || formatted.response.error || 'ok', 400),
      });

      await forwardImages(formatted.images);
      emitContextHealth();

      if (liveSession && sessionActive) {
        await liveSession.sendToolResponse({
          functionResponses: [{
            id: call.id,
            name: toolName,
            response: formatted.response,
            ...(isNonBlocking ? { scheduling: FunctionResponseScheduling.WHEN_IDLE } : {}),
          }],
        });
      }
    } catch (err) {
      const msg = err?.message || String(err);
      sendJson(ws, {
        type: 'tool_event',
        tool: toolName,
        status: 'error',
        args: summarizeArgs(args),
        durationMs: Date.now() - started,
        summary: truncate(msg, 400),
      });
      if (liveSession && sessionActive) {
        try {
          await liveSession.sendToolResponse({
            functionResponses: [{
              id: call.id,
              name: toolName,
              response: { error: msg },
              ...(isNonBlocking ? { scheduling: FunctionResponseScheduling.WHEN_IDLE } : {}),
            }],
          });
        } catch {}
      }
    } finally {
      inFlightCalls.delete(call.id);
    }
  }

  async function startLiveSession(opts = {}) {
    if (!process.env.GEMINI_API_KEY) {
      sendJson(ws, { type: 'error', message: 'GEMINI_API_KEY is not set in voice/.env.' });
      return;
    }

    const isResume = Boolean(opts.resume && resumptionHandle);
    const handoffSummary = opts.rollover ? buildHandoffSummary() : '';
    if (!opts.rollover && !isResume) {
      recentActions = [];
      resumptionHandle = null;
    }

    await stopLiveSession(false, !isResume);
    if (!isResume) resetUsage();
    sendJson(ws, { type: 'state', state: 'connecting' });

    const voiceName = ALLOWED_VOICES.has(opts.voice) ? opts.voice : currentVoice;
    currentVoice = voiceName;
    const model = DEFAULT_MODEL;

    try {
      await mcp.connect();
      const ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY,
        httpOptions: { apiVersion: 'v1beta' },
      });

      sessionActive = true;
      liveSession = await ai.live.connect({
        model,
        config: {
          responseModalities: [Modality.AUDIO],
          mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW,
          contextWindowCompression: { slidingWindow: {} },
          sessionResumption: isResume ? { handle: resumptionHandle } : {},
          realtimeInputConfig: {
            automaticActivityDetection: {
              startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
              endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
              prefixPaddingMs: 250,
              silenceDurationMs: SILENCE_DURATION_MS,
            },
          },
          speechConfig: {
            languageCode: DEFAULT_LANGUAGE,
            voiceConfig: { prebuiltVoiceConfig: { voiceName } },
          },
          systemInstruction: {
            parts: [{ text: buildSystemInstruction(handoffSummary) }],
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: [{ functionDeclarations: LEAN_TOOLS }],
        },
        callbacks: {
          onopen: () => {
            if (opts.rollover) {
              sendJson(ws, {
                type: 'tool_event',
                tool: 'context_rollover',
                status: 'done',
                summary: 'Fresh context opened with active browser & recent actions preserved.',
              });
            }
            sendJson(ws, {
              type: 'state',
              state: 'listening',
              model,
              voice: voiceName,
              toolCount: mcp.tools.length,
            });
          },
          onmessage: (message) => {
            if (closed || !sessionActive) return;

            // Track session resumption handle for seamless ~10-min socket reconnects
            if (message.sessionResumptionUpdate?.newHandle && message.sessionResumptionUpdate?.resumable) {
              resumptionHandle = message.sessionResumptionUpdate.newHandle;
            }
            if (message.goAway) {
              console.log('[voice] Received goAway; resuming session cleanly...');
              setTimeout(() => {
                if (!closed && sessionActive) {
                  startLiveSession({ voice: currentVoice, resume: true });
                }
              }, 100);
              return;
            }

            if (message.usageMetadata) {
              const u = message.usageMetadata;
              const inTok = Number(u.promptTokenCount || 0);
              const outTok = Number(u.responseTokenCount || 0);
              const thoughtTok = Number(u.thoughtsTokenCount || 0);
              const totTok = Number(u.totalTokenCount || (inTok + outTok + thoughtTok));
              sessionUsage.input += inTok;
              sessionUsage.output += outTok;
              sessionUsage.thoughts += thoughtTok;
              sessionUsage.total += totTok;
              sessionUsage.turns += 1;
              sessionUsage.estCostUsd += estimateTurnCostUsd(u);
              sendJson(ws, { type: 'usage', ...sessionUsage });
              emitContextHealth();
            }

            const sc = message.serverContent;
            if (sc) {
              if (sc.interrupted) sendJson(ws, { type: 'interrupted' });
              if (sc.inputTranscription?.text) sendJson(ws, { type: 'transcript', role: 'user', text: sc.inputTranscription.text });
              if (sc.outputTranscription?.text) sendJson(ws, { type: 'transcript', role: 'assistant', text: sc.outputTranscription.text });
              if (sc.modelTurn?.parts) {
                for (const part of sc.modelTurn.parts) {
                  if (part.inlineData?.data && part.inlineData.mimeType?.startsWith('audio/')) {
                    sendJson(ws, { type: 'audio', mimeType: part.inlineData.mimeType, data: part.inlineData.data });
                  }
                }
              }
              if (sc.turnComplete) sendJson(ws, { type: 'state', state: 'listening' });
            }

            // Never await tools inside onmessage — keeps WebSocket audio flowing smoothly.
            // Serialize desktop calls through desktopQueue so even split parallel calls run in order.
            if (message.toolCall?.functionCalls?.length) {
              for (const call of message.toolCall.functionCalls) {
                const decl = LEAN_TOOLS.find((t) => t.name === call.name);
                const isNonBlocking = decl?.behavior === 'NON_BLOCKING';
                if (call.name === 'desktop') {
                  desktopQueue = desktopQueue
                    .then(() => processToolCallAsync(call, isNonBlocking))
                    .catch((e) => console.error('[voice] queued desktop error:', e?.message || e));
                } else {
                  processToolCallAsync(call, isNonBlocking).catch((e) => {
                    console.error('[voice] tool dispatch error:', e?.message || e);
                  });
                }
              }
            }
          },
          onerror: (err) => {
            console.error('[voice] Live API error:', err?.message || err);
            sendJson(ws, { type: 'error', message: err?.message || 'Gemini Live connection error' });
          },
          onclose: (event) => {
            if (sessionActive) {
              const reason = event?.reason ? ` (${event.reason})` : '';
              console.log(`[voice] Live session closed${reason}`);
              sessionActive = false;
              liveSession = null;
              clearPendingConfirms('Live session closed');
              sendJson(ws, { type: 'state', state: 'idle', reason: event?.reason || '' });
            }
          },
        },
      });
    } catch (err) {
      sessionActive = false;
      liveSession = null;
      console.error('[voice] Failed starting live session:', err);
      sendJson(ws, { type: 'error', message: err?.message || String(err) });
      sendJson(ws, { type: 'state', state: 'idle' });
    }
  }

  ws.on('message', async (raw, isBinary) => {
    if (isBinary) {
      if (liveSession && sessionActive) {
        try {
          const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          await liveSession.sendRealtimeInput({
            audio: { data: buf.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
          });
        } catch {}
      }
      return;
    }

    const msg = parseJsonSafe(raw.toString('utf8'));
    if (!msg) return;

    switch (msg.type) {
      case 'start':
        await startLiveSession(msg);
        break;
      case 'rollover':
        await startLiveSession({ voice: msg.voice || currentVoice, rollover: true });
        break;
      case 'stop':
        await stopLiveSession(true, true);
        break;
      case 'audio_end':
        if (liveSession && sessionActive) {
          try {
            await liveSession.sendRealtimeInput({ audioStreamEnd: true });
          } catch {}
        }
        break;
      case 'text': {
        const text = String(msg.text || '').trim();
        if (!text) break;
        // Zero-LLM instant grammar (~1ms) for common deterministic commands.
        const instantSteps = matchInstantCommand(text);
        if (instantSteps) {
          sendJson(ws, { type: 'transcript', role: 'user', text, final: true });
          const started = Date.now();
          const { formatted, note } = await runDesktopSteps({ steps: instantSteps, capture_after: false });
          sendJson(ws, {
            type: 'tool_event',
            tool: 'instant',
            status: formatted.isError ? 'error' : 'done',
            durationMs: Date.now() - started,
            summary: note || formatted.response.result || formatted.response.error,
          });
          break;
        }
        if (!liveSession || !sessionActive) {
          await startLiveSession({ voice: msg.voice });
        }
        if (liveSession && sessionActive) {
          sendJson(ws, { type: 'transcript', role: 'user', text, final: true });
          await liveSession.sendClientContent({
            turns: [{ role: 'user', parts: [{ text }] }],
            turnComplete: true,
          });
        }
        break;
      }
      case 'confirm_response': {
        const entry = pendingConfirms.get(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          pendingConfirms.delete(msg.id);
          const allowed = Boolean(msg.allow);
          sendJson(ws, { type: 'confirm_resolved', id: msg.id, allowed });
          entry.resolve(allowed, allowed ? 'Approved by user' : 'Denied by user');
        }
        break;
      }
      case 'ping':
        sendJson(ws, { type: 'pong' });
        break;
      default:
        break;
    }
  });

  ws.on('close', () => {
    closed = true;
    stopLiveSession(false, true);
  });

  sendJson(ws, {
    type: 'ready',
    apiKeyConfigured: Boolean(process.env.GEMINI_API_KEY),
    model: DEFAULT_MODEL,
    voice: DEFAULT_VOICE,
    toolCount: mcp.tools.length,
    exposedToolCount: LEAN_TOOLS.length,
    memoryCount: memory.list().length,
  });
});

async function shutdown() {
  console.log('\nShutting down voice bridge...');
  wss.clients.forEach((ws) => ws.close());
  await mcp.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

try {
  await mcp.connect();
  console.log(`[mcp] Ready: ${mcp.tools.length} tools loaded (${LEAN_TOOLS.length} lean schemas exposed) · ${mcp.displayBounds.width}x${mcp.displayBounds.height}`);
} catch (err) {
  console.warn(`[mcp] Warning: initial connect failed (${err.message}). Will retry when voice session starts.`);
}

// Warm Windows app index; retry once 30s later if Get-StartApps timed out under cold-boot load.
if (process.platform === 'win32') {
  appResolver.refresh(true).then((res) => {
    console.log(`[apps] Indexed ${res.total} Windows apps/shortcuts (${res.startApps} Store/StartApps)`);
    if (res.startApps === 0) {
      setTimeout(() => {
        appResolver.refresh(true).then((r2) => {
          console.log(`[apps] Retry indexed ${r2.total} Windows apps/shortcuts (${r2.startApps} Store/StartApps)`);
        }).catch(() => {});
      }, 30_000).unref();
    }
  }).catch(() => {});
}

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  gemini-pc-mcp Voice Mode v2 is running');
  console.log('  ──────────────────────────────────────────────────────────');
  console.log(`  Local URL        : http://${HOST}:${PORT}/`);
  console.log(`  Gemini Model     : ${DEFAULT_MODEL}`);
  console.log(`  Voice            : ${DEFAULT_VOICE} (${DEFAULT_LANGUAGE})`);
  console.log(`  VAD Silence      : ${SILENCE_DURATION_MS}ms · Compression + Resumption ON`);
  console.log(`  Tool Surface     : ${LEAN_TOOLS.length} lean tools (backing ${mcp.tools.length} MCP tools)`);
  console.log(`  Memory Patterns  : ${memory.list().length} saved`);
  console.log(`  GEMINI_API_KEY   : ${process.env.GEMINI_API_KEY ? 'configured' : 'MISSING (add to voice/.env)'}`);
  console.log(`  Access PIN       : ${ACCESS_PIN}${PIN_GENERATED ? ' (auto-generated; set VOICE_ACCESS_PIN in voice/.env to persist)' : ''}`);
  console.log('  Safety Mode      : Auto for safe actions · Confirm for shell/delete/kill/power');
  console.log('  ──────────────────────────────────────────────────────────');
  console.log('');
});
