import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import dotenv from 'dotenv';
import express from 'express';
import { WebSocketServer } from 'ws';
import { GoogleGenAI, Modality } from '@google/genai';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WindowsAppResolver, findMatchingOpenWindow } from './app-resolver.js';
import { AgentMemory, MEMORY_TOOL_DECLARATIONS } from './memory.js';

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
const MAX_TOOL_TEXT_CHARS = 16_000;

const ALLOWED_VOICES = new Set(['Aoede', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Zephyr']);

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
  const pin = String(crypto.randomInt(100000, 1000000));
  return { pin, generated: true };
}

const { pin: ACCESS_PIN, generated: PIN_GENERATED } = getOrCreateAccessPin();
const sessions = new Map(); // token -> expiryMs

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
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    out[key] = decodeURIComponent(val);
  }
  return out;
}

function createSessionToken() {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + 1000 * 60 * 60 * 24 * 30; // 30 days
  sessions.set(token, expiresAt);
  return token;
}

function isRequestAuthenticated(req) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const raw = authHeader.slice(7).trim();
    if (verifyPin(raw)) return true;
  }
  const cookies = parseCookies(req.headers.cookie);
  const tok = cookies[SESSION_COOKIE];
  if (!tok) return false;
  const exp = sessions.get(tok);
  if (!exp) return false;
  if (Date.now() > exp) {
    sessions.delete(tok);
    return false;
  }
  return true;
}

function isHttpsRequest(req) {
  if (req.socket && req.socket.encrypted) return true;
  const proto = (req.headers['x-forwarded-proto'] || '').toLowerCase();
  return proto.includes('https');
}

function sanitizeSchema(node) {
  if (!node || typeof node !== 'object') {
    return { type: 'STRING' };
  }

  // Handle anyOf / oneOf by picking first non-null branch.
  const union = Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : null;
  if (union && union.length > 0) {
    const nonNull = union.find((branch) => branch && branch.type !== 'null');
    const hasNull = union.some((branch) => branch && branch.type === 'null');
    const merged = sanitizeSchema(nonNull || union[0]);
    if (hasNull) merged.nullable = true;
    if (node.description && !merged.description) merged.description = String(node.description);
    return merged;
  }

  let rawType = node.type;
  let nullable = Boolean(node.nullable);
  if (Array.isArray(rawType)) {
    nullable = nullable || rawType.includes('null');
    rawType = rawType.find((t) => t !== 'null') || 'string';
  }
  if (!rawType) {
    if (node.properties) rawType = 'object';
    else if (node.items) rawType = 'array';
    else if (node.enum) rawType = 'string';
    else rawType = 'string';
  }

  const typeMap = {
    object: 'OBJECT',
    array: 'ARRAY',
    string: 'STRING',
    integer: 'INTEGER',
    number: 'NUMBER',
    boolean: 'BOOLEAN',
  };
  const mappedType = typeMap[String(rawType).toLowerCase()] || 'STRING';

  const out = { type: mappedType };
  if (node.description) out.description = String(node.description).slice(0, 512);
  if (nullable) out.nullable = true;

  if (Array.isArray(node.enum) && node.enum.length > 0 && mappedType === 'STRING') {
    out.enum = node.enum.map((v) => String(v));
  }

  if (mappedType === 'ARRAY') {
    out.items = node.items ? sanitizeSchema(node.items) : { type: 'STRING' };
  }

  if (mappedType === 'OBJECT') {
    const props = {};
    const srcProps = node.properties && typeof node.properties === 'object' ? node.properties : {};
    for (const [k, v] of Object.entries(srcProps)) {
      props[k] = sanitizeSchema(v);
    }
    out.properties = props;
    if (Array.isArray(node.required)) {
      const req = node.required.filter((r) => typeof r === 'string' && Object.hasOwn(props, r));
      if (req.length > 0) out.required = req;
    }
  }

  return out;
}

const GUARDED_DIRECT_TOOLS = new Set([
  'shell_exec',
  'shell_session_start',
  'shell_session_send',
  'process_kill',
  'system_power',
]);

function checkRequiresConfirmation(toolName, args) {
  const name = String(toolName || '').toLowerCase();
  if (GUARDED_DIRECT_TOOLS.has(name)) {
    return { needed: true, reason: getGuardReason(name, args) };
  }
  if (name === 'fs_manage') {
    const action = String(args?.action || '').toLowerCase();
    if (!action || action.includes('delete') || action.includes('remove') || action.includes('trash') || action === 'rm') {
      return { needed: true, reason: 'Delete or remove file/folder' };
    }
  }
  if (name === 'batch' && Array.isArray(args?.calls)) {
    for (const call of args.calls) {
      const subName = call?.tool || call?.name;
      const subArgs = call?.args || call?.arguments || {};
      const check = checkRequiresConfirmation(subName, subArgs);
      if (check.needed) {
        return { needed: true, reason: `Batch includes ${subName}: ${check.reason}` };
      }
    }
  }
  return { needed: false, reason: '' };
}

function getGuardReason(name, args) {
  switch (name) {
    case 'shell_exec':
      return 'Run a shell command on your PC';
    case 'shell_session_start':
      return 'Open a persistent terminal session';
    case 'shell_session_send':
      return 'Send input to an interactive terminal';
    case 'process_kill':
      return `Terminate process ${args?.pid ?? args?.name ?? ''}`.trim();
    case 'system_power':
      return `System power action: ${args?.action || 'lock/sleep'}`;
    default:
      return 'Sensitive PC action';
  }
}

function truncate(str, maxLen) {
  if (typeof str !== 'string') return '';
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen) + `\n...(truncated ${str.length - maxLen} chars)`;
}

function summarizeArgs(args) {
  try {
    return truncate(JSON.stringify(args ?? {}, null, 2), 1200);
  } catch {
    return String(args ?? '');
  }
}

function formatMcpResultForGemini(result) {
  const parts = Array.isArray(result?.content) ? result.content : [];
  const texts = [];
  const images = [];

  for (const part of parts) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      texts.push(part.text);
    } else if (part?.type === 'image' && typeof part.data === 'string') {
      images.push({
        mimeType: part.mimeType || 'image/jpeg',
        data: part.data,
      });
    }
  }

  let textBody = texts.join('\n').trim();
  if (!textBody && images.length > 0) {
    textBody = `Captured ${images.length} image(s) from the PC screen. Inspect the attached image(s) directly.`;
  }
  textBody = truncate(textBody || 'ok', MAX_TOOL_TEXT_CHARS);

  return {
    isError: Boolean(result?.isError),
    response: result?.isError ? { error: textBody } : { result: textBody },
    images,
  };
}

class McpBridge {
  constructor() {
    this.client = null;
    this.transport = null;
    this.tools = [];
    this.functionDeclarations = [];
    this.command = resolveMcpCommand();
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
    this.client = new Client({
      name: 'gemini-pc-mcp-voice',
      version: '0.1.0',
    });
    await this.client.connect(this.transport);
    const listed = await this.client.listTools();
    this.tools = listed.tools || [];
    this.functionDeclarations = this.tools.map((t) => ({
      name: t.name,
      description: truncate(t.description || t.title || t.name, 1024),
      parameters: sanitizeSchema(t.inputSchema),
    }));
  }

  async callTool(name, args) {
    if (!this.client) {
      await this.connect();
    }
    return this.client.callTool({
      name,
      arguments: args && typeof args === 'object' ? args : {},
    });
  }

  async close() {
    if (this.client) {
      try {
        await this.client.close();
      } catch {}
    }
    this.client = null;
    this.transport = null;
  }
}

const mcp = new McpBridge();
const appResolver = new WindowsAppResolver();
const memory = new AgentMemory();

const MAX_CAPTURE_WIDTH = 1280;
const ROLLOVER_SCREENSHOT_THRESHOLD = 10;
const ROLLOVER_TOKEN_THRESHOLD = 35_000;
const BROWSER_RE = /\b(chrome|google chrome|brave|microsoft edge|msedge|edge|firefox|mozilla firefox|opera|vivaldi|arc)\b/i;

function isBrowserLike(win) {
  const s = `${win?.title || ''} ${win?.process_name || win?.process || ''}`;
  return BROWSER_RE.test(s);
}

function parseWindowListResult(str) {
  try {
    const parsed = JSON.parse(str);
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.windows)) return parsed.windows;
    return [];
  } catch {
    return [];
  }
}

function getAllToolDeclarations() {
  return [...mcp.functionDeclarations, ...MEMORY_TOOL_DECLARATIONS];
}

if (TEST_RESOLVER_IDX !== -1) {
  const queries = process.argv.slice(TEST_RESOLVER_IDX + 1);
  if (queries.length === 0) {
    console.error('Usage: node server.js --test-resolver <app1> <app2> ...');
    process.exit(1);
  }
  const res = await appResolver.refresh(true);
  console.log(`Indexed ${res.total} Windows apps/shortcuts (${res.startApps} Store/StartApps).`);
  for (const q of queries) {
    const res = await appResolver.resolve(q);
    console.log(`  "${q}" ->`, JSON.stringify(res));
  }
  process.exit(0);
}

if (CHECK_TOOLS_ONLY) {
  try {
    await mcp.connect();
    console.log(`Connected to MCP server: ${mcp.command} (profile=${MCP_PROFILE})`);
    console.log(`Discovered ${mcp.functionDeclarations.length} tools:`);
    for (const fn of mcp.functionDeclarations) {
      const guarded = checkRequiresConfirmation(fn.name, {});
      const tag = guarded.needed ? ' [CONFIRM]' : ' [AUTO]';
      const propCount = Object.keys(fn.parameters?.properties || {}).length;
      console.log(`  - ${fn.name}${tag} (${propCount} params)`);
    }
    await mcp.close();
    process.exit(0);
  } catch (err) {
    console.error('Tool check failed:', err);
    await mcp.close();
    process.exit(1);
  }
}

const VALID_UIA_CONTROL_TYPES = new Set([
  'Button', 'Edit', 'ComboBox', 'CheckBox', 'RadioButton', 'MenuItem', 'TabItem',
  'Hyperlink', 'ListItem', 'TreeItem', 'Slider', 'SplitButton', 'DataItem',
  'Document', 'Text', 'Group', 'Pane', 'Window', 'Tab', 'List', 'Tree', 'Menu',
  'ToolBar', 'StatusBar', 'ScrollBar', 'Image', 'TitleBar', 'Header', 'HeaderItem',
  'Table', 'DataGrid', 'Calendar', 'ProgressBar', 'Spinner', 'Custom',
]);

// Order parallel GUI tool calls sent in the same model batch:
// focus/click -> type -> press enter/hotkey -> inspect/capture.
function guiCallOrderRank(call) {
  const name = String(call?.name || '').toLowerCase();
  const action = String(call?.args?.action || '').toLowerCase();
  if (name === 'window_manage' && action === 'focus') return 1;
  if (name === 'ui_click') return 2;
  if (name === 'mouse_action' && (action === 'click' || action === 'double_click' || action === 'right_click' || action === 'move')) return 2;
  if (name === 'keyboard_action' && action === 'type_text') return 3;
  if (name === 'keyboard_action' && (action === 'key_press' || action === 'hotkey')) return 4;
  if (name === 'screen_capture' || name === 'ui_inspect') return 5;
  return 3;
}

function orderToolCallsSafely(calls) {
  if (!Array.isArray(calls) || calls.length <= 1) return calls || [];
  // Only reorder if the batch actually mixes click + keyboard input.
  const hasClick = calls.some((c) => guiCallOrderRank(c) === 2);
  const hasKey = calls.some((c) => guiCallOrderRank(c) === 3 || guiCallOrderRank(c) === 4);
  if (!hasClick || !hasKey) return calls;
  return calls
    .map((call, idx) => ({ call, idx, rank: guiCallOrderRank(call) }))
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx))
    .map((item) => item.call);
}

// Modality-aware estimate using published Gemini Live Paid Tier rates (per 1M tokens).
function estimateTurnCostUsd(usage) {
  const inRates = { AUDIO: 3.0, IMAGE: 1.0, VIDEO: 1.0, TEXT: 0.75 };
  const outRates = { AUDIO: 12.0, TEXT: 4.5 };

  let cost = 0;
  const inDetails = Array.isArray(usage.promptTokensDetails) ? usage.promptTokensDetails : [];
  if (inDetails.length > 0) {
    let detailedIn = 0;
    for (const d of inDetails) {
      const mod = String(d?.modality || 'AUDIO').toUpperCase();
      const count = Number(d?.tokenCount || 0);
      detailedIn += count;
      cost += (count / 1_000_000) * (inRates[mod] ?? 3.0);
    }
    const remainderIn = Math.max(0, Number(usage.promptTokenCount || 0) - detailedIn);
    cost += (remainderIn / 1_000_000) * 0.75;
  } else {
    cost += (Number(usage.promptTokenCount || 0) / 1_000_000) * 3.0;
  }

  const outDetails = Array.isArray(usage.responseTokensDetails) ? usage.responseTokensDetails : [];
  if (outDetails.length > 0) {
    let detailedOut = 0;
    for (const d of outDetails) {
      const mod = String(d?.modality || 'AUDIO').toUpperCase();
      const count = Number(d?.tokenCount || 0);
      detailedOut += count;
      cost += (count / 1_000_000) * (outRates[mod] ?? 12.0);
    }
    const remainderOut = Math.max(0, Number(usage.responseTokenCount || 0) - detailedOut);
    cost += (remainderOut / 1_000_000) * 4.5;
  } else {
    cost += (Number(usage.responseTokenCount || 0) / 1_000_000) * 12.0;
  }

  // Thinking tokens are billed at output rate.
  cost += (Number(usage.thoughtsTokenCount || 0) / 1_000_000) * 12.0;
  return cost;
}

function buildSystemInstruction(handoffSummary = '') {
  const base = `You are a concise, intelligent, natural voice agent controlling the user's Windows PC through the attached tools.

Style & voice:
- ALWAYS listen, think, transcribe, and reply strictly in English (Latin script). Never switch to Hindi, Devanagari, or any other language unless the user explicitly asks.
- Speak naturally and briefly — 1 to 2 short sentences suited for live voice, no markdown, no long lists unless asked.
- Never claim an action succeeded unless the tool returned success.

Core agent workflow (Observe -> Plan -> Act -> Verify):
1. Window & browser continuity (critical):
   - When asked to return to an app or browser (e.g. "come back to Chrome"), call window_list and focus the EXISTING window with window_manage — never launch a fresh copy if one is already open.
   - When you are already working in a browser, navigate URLs INSIDE that same active browser window (focus -> Ctrl+L -> type URL -> Enter) instead of calling app_launch on a URL (which Windows sends to the OS default browser and breaks continuity). The bridge also enforces this automatically when it knows your active browser.
   - To open an app by name, call app_launch once with the plain app name. NEVER pass a person's name or chat title to app_launch — open the messaging app first, then search inside it.
   - If app_launch cannot find an app, do NOT retry spelling variants. Decide if it is a web service you know and open its URL inside the current browser (or ask briefly).
2. Closed-loop visual verification:
   - Never click a sub-menu item (like "Switch account" or a dropdown option) before opening its parent menu and observing the fresh screenshot.
   - Always treat pixel coordinates as matching the latest screen_capture (coord_space "screenshot").
   - After clicking/typing via gui_batch, inspect the returned post-action screenshot before deciding the next step. If the screen did not change, DO NOT repeat the exact same click or re-type the same text — diagnose focus, window, or switch to keyboard navigation (Ctrl+F, Tab, Enter, Ctrl+L) or ui_inspect.
   - Prefer ui_inspect / ui_click with SHORT labels (omit control_type unless you are sure it is a standard Windows UIA type like Button, Edit, ListItem, TabItem, Hyperlink, MenuItem).
3. Multi-step efficiency:
   - Use gui_batch for click -> type -> enter inside the current window/tab.
   - Combine independent read-only checks with batch_read.
   - For sensitive actions (shell commands, deleting files/folders, killing processes, sleep/lock/power), call the tool normally — the app asks the user for confirmation. If denied, acknowledge briefly and move on.
4. Learning patterns across sessions:
   - When you discover a reusable user preference, browser habit, app URL, or shortcut that works reliably, call memory_save concisely so future sessions remember it automatically. Never store passwords, API keys, tokens, or private message contents.`;

  const memBlock = memory.formatForPrompt();
  const handoffBlock = handoffSummary ? `\n\nActive session continuity handoff:\n${handoffSummary}` : '';
  return `${base}${memBlock}${handoffBlock}`;
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

// Public login endpoint (PIN-gated with 500ms failure delay)
app.post('/api/login', async (req, res) => {
  const provided = req.body?.pin ?? '';
  if (!verifyPin(provided)) {
    await new Promise((r) => setTimeout(r, 500));
    res.status(401).json({ ok: false, error: 'Incorrect PIN' });
    return;
  }
  const token = createSessionToken();
  const cookieParts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${60 * 60 * 24 * 30}`,
  ];
  if (isHttpsRequest(req)) cookieParts.push('Secure');
  res.setHeader('Set-Cookie', cookieParts.join('; '));
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const tok = cookies[SESSION_COOKIE];
  if (tok) sessions.delete(tok);
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
});

app.get('/api/status', (req, res) => {
  const authed = isRequestAuthenticated(req);
  if (!authed) {
    res.json({
      authenticated: false,
      apiKeyConfigured: Boolean(process.env.GEMINI_API_KEY),
    });
    return;
  }
  res.json({
    authenticated: true,
    apiKeyConfigured: Boolean(process.env.GEMINI_API_KEY),
    model: DEFAULT_MODEL,
    voice: DEFAULT_VOICE,
    voices: Array.from(ALLOWED_VOICES),
    toolCount: getAllToolDeclarations().length,
    memoryCount: memory.list().length,
    profile: MCP_PROFILE,
  });
});

app.get('/healthz', (_req, res) => {
  res.json({ ok: true, tools: mcp.functionDeclarations.length, apiKeyConfigured: Boolean(process.env.GEMINI_API_KEY) });
});

app.use(express.static(path.join(__dirname, 'public')));

// Express 5 fallback for SPA root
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
  const reqPath = (req.url || '').split('?')[0];
  if (reqPath !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }
  if (!isRequestAuthenticated(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

function sendJson(ws, payload) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

wss.on('connection', (ws) => {
  let liveSession = null;
  let closed = false;
  let sessionActive = false;
  let currentVoice = DEFAULT_VOICE;
  let sessionUsage = { input: 0, output: 0, thoughts: 0, total: 0, turns: 0, estCostUsd: 0 };
  let sessionScreenshots = 0;
  let sessionToolCalls = 0;
  let activeBrowser = null; // { handle, title, process }
  let lastCaptureTs = 0;
  let recentActions = []; // rolling concise summary for rollover handoff
  let lastActionKey = '';
  let repeatCount = 0;
  const pendingConfirms = new Map(); // confirmId -> { resolve, timer, tool }

  function emitContextHealth() {
    const needsRollover =
      sessionScreenshots >= ROLLOVER_SCREENSHOT_THRESHOLD ||
      sessionUsage.total >= ROLLOVER_TOKEN_THRESHOLD;
    sendJson(ws, {
      type: 'context_health',
      screenshots: sessionScreenshots,
      toolCalls: sessionToolCalls,
      tokens: sessionUsage.total,
      needsRollover,
    });
  }

  function recordRecentAction(line) {
    recentActions.push(line);
    if (recentActions.length > 8) recentActions.shift();
  }

  function buildHandoffSummary() {
    const lines = [];
    if (activeBrowser?.title) {
      lines.push(`- Active browser window: "${activeBrowser.title}" (handle ${activeBrowser.handle}). Stay inside this browser for URLs.`);
    }
    if (recentActions.length > 0) {
      lines.push('- Recent completed steps:');
      for (const a of recentActions) lines.push(`  * ${a}`);
    }
    return lines.join('\n');
  }

  function actionFingerprint(toolName, args) {
    if (toolName === 'mouse_action') {
      return `mouse:${args?.action}:${args?.x},${args?.y}`;
    }
    if (toolName === 'gui_batch' && Array.isArray(args?.actions) && args.actions.length > 0) {
      const first = args.actions[0];
      return `batch:${first?.type}:${first?.x ?? ''},${first?.y ?? ''}:${String(first?.name || first?.text || '').slice(0, 40)}`;
    }
    if (toolName === 'ui_click') {
      return `uiclick:${args?.name || ''}`;
    }
    if (toolName === 'app_launch') {
      return `launch:${String(args?.target || '').toLowerCase()}`;
    }
    return `${toolName}:${JSON.stringify(args || {}).slice(0, 80)}`;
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

  async function stopLiveSession(notify = true) {
    sessionActive = false;
    clearPendingConfirms('Session stopped');
    const prev = liveSession;
    liveSession = null;
    if (prev) {
      try {
        prev.close();
      } catch {}
    }
    if (notify) {
      sendJson(ws, { type: 'state', state: 'idle' });
    }
  }

  function requestUserConfirmation(tool, args, reason) {
    return new Promise((resolve) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        pendingConfirms.delete(id);
        sendJson(ws, { type: 'confirm_resolved', id, allowed: false, reason: 'Timed out after 60s' });
        resolve({ allowed: false, reason: 'Confirmation timed out after 60 seconds' });
      }, CONFIRM_TIMEOUT_MS);

      pendingConfirms.set(id, {
        tool,
        timer,
        resolve: (allowed, note) => resolve({ allowed, reason: note }),
      });

      sendJson(ws, {
        type: 'confirm_request',
        id,
        tool,
        reason,
        args: args ?? {},
        argsPretty: summarizeArgs(args),
      });
    });
  }

  async function callMcpSafe(name, args) {
    const rawResult = await mcp.callTool(name, args);
    return { rawResult, formatted: formatMcpResultForGemini(rawResult) };
  }

  function parseJsonSafe(str) {
    try {
      return JSON.parse(str);
    } catch {
      return null;
    }
  }

  async function listOpenWindowsQuick() {
    try {
      const { formatted } = await callMcpSafe('window_list', { visible_only: true });
      const parsed = parseJsonSafe(formatted.response.result || '');
      if (Array.isArray(parsed)) return parsed;
      if (Array.isArray(parsed?.windows)) return parsed.windows;
      return [];
    } catch {
      return [];
    }
  }

  function rememberBrowserIfMatches(win) {
    if (win && win.handle && isBrowserLike(win)) {
      activeBrowser = {
        handle: win.handle,
        title: String(win.title || ''),
        process: String(win.process_name || win.process || ''),
      };
    }
  }

  async function readClipboardTextSafe() {
    try {
      const clipRead = await callMcpSafe('clipboard_get', {});
      if (clipRead.formatted.isError) return null;
      const raw = clipRead.formatted.response.result;
      if (typeof raw !== 'string') return null;
      // clipboard_get returns JSON like {"text":"..."}; unwrap it so restoring never double-wraps JSON.
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && typeof parsed.text === 'string') {
          return parsed.text;
        }
      } catch {
        return raw;
      }
      return null;
    } catch {
      return null;
    }
  }

  async function forwardImages(images) {
    for (const img of images || []) {
      sessionScreenshots += 1;
      lastCaptureTs = Date.now();
      sendJson(ws, {
        type: 'screen_preview',
        mimeType: img.mimeType,
        data: img.data,
      });
      emitContextHealth();
      if (liveSession && sessionActive) {
        try {
          await liveSession.sendRealtimeInput({
            video: {
              mimeType: img.mimeType,
              data: img.data,
            },
          });
        } catch {
          try {
            await liveSession.sendRealtimeInput({
              media: {
                mimeType: img.mimeType,
                data: img.data,
              },
            });
          } catch (imgErr) {
            console.error('[voice] Failed sending image to Live API:', imgErr?.message || imgErr);
          }
        }
      }
    }
  }

  async function executeWithSmartPipeline(toolName, args) {
    // 0. Local self-learning memory tools (no MCP roundtrip).
    if (toolName === 'memory_save') {
      const saved = memory.save(args?.key, args?.note, args?.category);
      return {
        formatted: {
          isError: !saved.ok,
          response: saved.ok ? { result: `Saved pattern "${saved.saved.key}".` } : { error: saved.error },
          images: [],
        },
        note: saved.ok ? `Learned: ${saved.saved.key}` : saved.error,
      };
    }
    if (toolName === 'memory_delete') {
      const res = memory.remove(args?.key);
      return {
        formatted: {
          isError: !res.ok,
          response: res.ok ? { result: `Deleted memory "${res.deleted}".` } : { error: res.error },
          images: [],
        },
      };
    }
    if (toolName === 'memory_list') {
      const items = memory.list();
      return {
        formatted: {
          isError: false,
          response: { result: items.length ? JSON.stringify(items) : 'No saved patterns yet.' },
          images: [],
        },
      };
    }

    // 1. Cap screen_capture resolution universally to reduce token bloat & context drift.
    if (toolName === 'screen_capture') {
      const capArgs = { ...(args || {}) };
      if (!capArgs.max_width || capArgs.max_width > MAX_CAPTURE_WIDTH) {
        capArgs.max_width = MAX_CAPTURE_WIDTH;
      }
      const attempt = await callMcpSafe('screen_capture', capArgs);
      return { formatted: attempt.formatted };
    }

    // 2. Smart app_launch pipeline:
    //    (a) If target is an http(s) URL and the user already has an active browser, navigate INSIDE it via Ctrl+L.
    //    (b) Otherwise focus an already-open window before launching.
    //    (c) Otherwise resolve Start Menu / Store / web fallback.
    if (toolName === 'app_launch' && process.platform === 'win32') {
      const rawTarget = String(args?.target || '').trim();
      const hasExtraArgs = Boolean(args?.args || args?.cwd);

      // (a) Keep URL navigation inside the user's active browser session instead of hijacking to OS default.
      if (/^https?:\/\//i.test(rawTarget) && activeBrowser?.handle) {
        const openWindows = await listOpenWindowsQuick();
        const stillOpen = openWindows.find((w) => w.handle === activeBrowser.handle) ||
          openWindows.find((w) => isBrowserLike(w) && activeBrowser.process &&
            String(w.process_name || w.process || '').toLowerCase() === activeBrowser.process.toLowerCase());

        if (stillOpen) {
          rememberBrowserIfMatches(stillOpen);
          const prevClip = await readClipboardTextSafe();
          await callMcpSafe('clipboard_set', { text: rawTarget });
          const nav = await callMcpSafe('gui_batch', {
            actions: [
              { type: 'key_combo', keys: ['ctrl', 'l'] },
              { type: 'sleep', ms: 80 },
              { type: 'key_combo', keys: ['ctrl', 'v'] },
              { type: 'key_press', key: 'enter' },
            ],
            window_handle: stillOpen.handle,
            capture_after: true,
          });
          if (prevClip !== null) {
            callMcpSafe('clipboard_set', { text: prevClip }).catch(() => {});
          }
          if (!nav.formatted.isError) {
            return {
              formatted: {
                isError: false,
                response: {
                  result: `Navigated to ${rawTarget} inside existing browser window "${stillOpen.title}" (kept your browser session instead of switching to OS default). Inspect the attached screenshot.`,
                },
                images: nav.formatted.images,
              },
              note: `Kept URL inside ${stillOpen.process_name || 'active browser'}`,
            };
          }
        } else {
          activeBrowser = null;
        }
      }

      // (b) Focus existing window if already open
      if (rawTarget && !hasExtraArgs && !/^https?:/i.test(rawTarget)) {
        const openWindows = await listOpenWindowsQuick();
        const existingWin = findMatchingOpenWindow(openWindows, rawTarget);
        if (existingWin && existingWin.handle) {
          const focused = await callMcpSafe('window_manage', {
            window_handle: existingWin.handle,
            action: 'focus',
          });
          if (!focused.formatted.isError) {
            rememberBrowserIfMatches(existingWin);
            return {
              formatted: {
                isError: false,
                response: {
                  result: `Already open — focused existing window "${existingWin.title}".`,
                },
                images: [],
              },
              note: `Focused open window: ${existingWin.title}`,
            };
          }
        }
      }

      // (c) Resolve Start Menu / Store / web fallback
      let launchArgs = { ...args };
      let resolvedInfo = null;
      if (rawTarget) {
        resolvedInfo = await appResolver.resolve(rawTarget);
        if (resolvedInfo?.target) {
          launchArgs.target = resolvedInfo.target;
        }
      }

      let attempt = await callMcpSafe('app_launch', launchArgs);

      const errText = String(attempt.formatted.response.error || '');
      if (attempt.formatted.isError && /code 2|cannot find the file/i.test(errText) && rawTarget) {
        const refreshed = await appResolver.resolve(rawTarget, { forceRefresh: true });
        if (refreshed?.target && refreshed.target !== launchArgs.target) {
          resolvedInfo = refreshed;
          attempt = await callMcpSafe('app_launch', { ...args, target: refreshed.target });
        } else if (!refreshed?.target) {
          const hint = refreshed?.suggestions?.length
            ? ` Closest installed apps: ${refreshed.suggestions.join(', ')}.`
            : ' No matching installed app found. If this is a web service, open its URL directly (or remember it with memory_save once it opens).';
          return {
            formatted: {
              isError: true,
              response: { error: `Could not find app "${rawTarget}".${hint}` },
              images: [],
            },
          };
        }
      }

      if (!attempt.formatted.isError) {
        // Track newly focused browser if we launched one.
        if (/chrome|brave|edge|firefox|opera|vivaldi|arc/i.test(rawTarget)) {
          setTimeout(async () => {
            const wins = await listOpenWindowsQuick();
            const match = findMatchingOpenWindow(wins, rawTarget);
            rememberBrowserIfMatches(match);
          }, 900);
        }
        if (resolvedInfo && resolvedInfo.target !== rawTarget) {
          return {
            formatted: {
              isError: false,
              response: {
                result: `Launched "${resolvedInfo.matchedName}" via ${resolvedInfo.source} (${resolvedInfo.target}).`,
              },
              images: [],
            },
            note: `Resolved "${rawTarget}" → ${resolvedInfo.matchedName} (${resolvedInfo.source})`,
          };
        }
      }

      return { formatted: attempt.formatted };
    }

    // 3. Universal coordinate integrity for mouse_action clicks.
    if (toolName === 'mouse_action') {
      const mArgs = { ...(args || {}) };
      if (!mArgs.coord_space && typeof mArgs.x === 'number' && typeof mArgs.y === 'number' && lastCaptureTs > 0) {
        mArgs.coord_space = 'screenshot';
      }
      const attempt = await callMcpSafe('mouse_action', mArgs);
      return { formatted: attempt.formatted };
    }

    // 4. Universal gui_batch enhancements:
    //    - drop empty type_text steps
    //    - paste long text (>28 chars) via clipboard Ctrl+V (restoring prior clipboard)
    //    - default coord_space: "screenshot" when a recent screenshot exists
    //    - auto-enable capture_after: true on click/type batches for closed-loop vision
    if (toolName === 'gui_batch' && Array.isArray(args?.actions)) {
      const cleaned = [];
      let prevClip = null;
      let usedPaste = false;
      let hasStateAction = false;

      for (const rawStep of args.actions) {
        const step = { ...(rawStep || {}) };
        const stype = String(step.type || '').toLowerCase();

        if (stype === 'type_text') {
          const txt = String(step.text ?? '');
          if (!txt) continue; // drop empty type_text bug
          hasStateAction = true;
          if (txt.length > 28 && !txt.includes('\r')) {
            if (prevClip === null) {
              prevClip = await readClipboardTextSafe();
            }
            const setRes = await callMcpSafe('clipboard_set', { text: txt });
            if (!setRes.formatted.isError) {
              usedPaste = true;
              cleaned.push({ type: 'key_combo', keys: ['ctrl', 'v'] });
              continue;
            }
          }
          cleaned.push(step);
          continue;
        }

        if (stype === 'click' || stype === 'double_click' || stype === 'right_click' || stype === 'ui_click') {
          hasStateAction = true;
          if (step.control_type) {
            const matchCt = [...VALID_UIA_CONTROL_TYPES].find(
              (v) => v.toLowerCase() === String(step.control_type).toLowerCase(),
            );
            if (matchCt) step.control_type = matchCt;
            else delete step.control_type;
          }
        }
        if (stype === 'key_press' || stype === 'key_combo') hasStateAction = true;
        cleaned.push(step);
      }

      if (cleaned.length === 0) {
        return {
          formatted: { isError: true, response: { error: 'All gui_batch actions were empty.' }, images: [] },
        };
      }

      const bArgs = {
        ...args,
        actions: cleaned,
      };
      if (!bArgs.coord_space && lastCaptureTs > 0 && cleaned.some((s) => typeof s.x === 'number' && typeof s.y === 'number')) {
        bArgs.coord_space = 'screenshot';
      }
      if (bArgs.capture_after === undefined && hasStateAction) {
        bArgs.capture_after = true;
      }

      const attempt = await callMcpSafe('gui_batch', bArgs);
      if (usedPaste && prevClip !== null) {
        const restore = prevClip;
        setTimeout(() => {
          callMcpSafe('clipboard_set', { text: restore }).catch(() => {});
        }, 250);
      }
      const batchErr = String(attempt.formatted.response.error || '');
      if (attempt.formatted.isError && /timed out starting UIA worker|UIA inspect timed out/i.test(batchErr)) {
        const cap = await callMcpSafe('screen_capture', { max_width: MAX_CAPTURE_WIDTH });
        if (!cap.formatted.isError && cap.formatted.images.length > 0) {
          return {
            formatted: {
              isError: true,
              response: {
                error: `${batchErr}. Automatically captured a screenshot instead — use mouse_action with coord_space "screenshot" or keyboard shortcuts instead of ui_click while UIA is busy.`,
              },
              images: cap.formatted.images,
            },
            note: 'UIA timeout → attached screenshot fallback',
          };
        }
      }
      return {
        formatted: attempt.formatted,
        note: usedPaste ? 'Fast clipboard paste + closed-loop verify' : undefined,
      };
    }

    // 5. Smart ui_inspect auto-recovery: if Windows UIA emits malformed JSON, capture a screenshot automatically.
    if (toolName === 'ui_inspect') {
      const attempt = await callMcpSafe(toolName, args);
      const errText = String(attempt.formatted.response.error || '');
      if (attempt.formatted.isError && /parse UIA JSON/i.test(errText)) {
        const capArgs = { max_width: MAX_CAPTURE_WIDTH };
        if (args?.window_handle) capArgs.window_handle = args.window_handle;
        const cap = await callMcpSafe('screen_capture', capArgs);
        if (!cap.formatted.isError && cap.formatted.images.length > 0) {
          return {
            formatted: {
              isError: false,
              response: {
                result: 'ui_inspect hit a Windows UIA JSON parsing bug on this window, so I automatically captured a screenshot instead. Inspect the attached image directly and use mouse_action with coord_space "screenshot" to click — do not retry ui_inspect on this window.',
              },
              images: cap.formatted.images,
            },
            note: 'Auto-fallback: ui_inspect JSON error → screen_capture',
          };
        }
      }
      return { formatted: attempt.formatted };
    }

    // 6. Smart window_manage:
    //    - track active browser window when focusing/maximizing
    //    - default missing handle/title on maximize/minimize/restore to foreground window (first visible window)
    //    - include open window titles when no window matches
    if (toolName === 'window_manage') {
      const wArgs = { ...(args || {}) };
      if (!wArgs.window_handle && !wArgs.handle && !wArgs.title_contains &&
        ['maximize', 'minimize', 'restore'].includes(String(wArgs.action || '').toLowerCase())) {
        const wins = await listOpenWindowsQuick();
        if (wins[0]?.handle) {
          wArgs.window_handle = wins[0].handle;
        }
      }
      const attempt = await callMcpSafe('window_manage', wArgs);
      if (!attempt.formatted.isError && ['focus', 'maximize', 'restore'].includes(String(wArgs.action || '').toLowerCase())) {
        const wins = await listOpenWindowsQuick();
        const target = wArgs.window_handle
          ? wins.find((w) => w.handle === wArgs.window_handle)
          : (wArgs.title_contains ? findMatchingOpenWindow(wins, wArgs.title_contains) : wins[0]);
        if (target) rememberBrowserIfMatches(target);
      }
      if (!attempt.formatted.isError && String(wArgs.action || '').toLowerCase() === 'close' &&
        activeBrowser && wArgs.title_contains &&
        activeBrowser.title.toLowerCase().includes(String(wArgs.title_contains).toLowerCase())) {
        activeBrowser = null;
      }
      const errText = String(attempt.formatted.response.error || '');
      if (attempt.formatted.isError && /no window found/i.test(errText)) {
        const openWindows = await listOpenWindowsQuick();
        const titles = openWindows
          .map((w) => String(w?.title || '').trim())
          .filter(Boolean)
          .slice(0, 12);
        if (titles.length > 0) {
          return {
            formatted: {
              isError: true,
              response: {
                error: `${errText}. Currently open windows: ${titles.join(' | ')}`,
              },
              images: [],
            },
          };
        }
      }
      return { formatted: attempt.formatted };
    }

    // 7. Sanitize hallucinated UIA control_type values (e.g. "StandardIconButton") and fall back to screenshot on UIA timeout.
    if (toolName === 'ui_click') {
      const cleanedArgs = { ...(args || {}) };
      let unknownCt = '';
      if (cleanedArgs.control_type) {
        const ct = String(cleanedArgs.control_type).trim();
        const matched = [...VALID_UIA_CONTROL_TYPES].find((v) => v.toLowerCase() === ct.toLowerCase());
        if (matched) cleanedArgs.control_type = matched;
        else {
          delete cleanedArgs.control_type;
          unknownCt = ct;
        }
      }
      const attempt = await callMcpSafe(toolName, cleanedArgs);
      const clickErr = String(attempt.formatted.response.error || '');
      if (attempt.formatted.isError && /timed out starting UIA worker|UIA inspect timed out/i.test(clickErr)) {
        const cap = await callMcpSafe('screen_capture', { max_width: MAX_CAPTURE_WIDTH });
        if (!cap.formatted.isError && cap.formatted.images.length > 0) {
          return {
            formatted: {
              isError: true,
              response: {
                error: `${clickErr}. Automatically captured a screenshot instead — use mouse_action with coord_space "screenshot" or keyboard shortcuts while UIA is busy.`,
              },
              images: cap.formatted.images,
            },
            note: 'UIA timeout → attached screenshot fallback',
          };
        }
      }
      return {
        formatted: attempt.formatted,
        note: unknownCt ? `Ignored unknown control_type "${unknownCt}"` : undefined,
      };
    }

    const attempt = await callMcpSafe(toolName, args);
    return { formatted: attempt.formatted };
  }

  async function handleToolCall(call) {
    const toolName = call.name;
    const args = call.args || {};
    const started = Date.now();

    const guard = checkRequiresConfirmation(toolName, args);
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
        return {
          id: call.id,
          name: toolName,
          response: { error: decision.reason || 'User denied this action.' },
        };
      }
    }

    if (!sessionActive || closed) {
      return {
        id: call.id,
        name: toolName,
        response: { error: 'Voice session was stopped.' },
      };
    }

    sendJson(ws, { type: 'state', state: 'acting', tool: toolName });
    sendJson(ws, {
      type: 'tool_event',
      tool: toolName,
      status: 'running',
      args: summarizeArgs(args),
    });

    try {
      sessionToolCalls += 1;
      const fp = actionFingerprint(toolName, args);
      if (fp === lastActionKey) repeatCount += 1;
      else { lastActionKey = fp; repeatCount = 1; }

      const { formatted, note } = await executeWithSmartPipeline(toolName, args);
      recordRecentAction(`${toolName}(${truncate(JSON.stringify(args || {}), 80)}) -> ${formatted.isError ? 'err' : 'ok'}`);

      // Inject loop-breaker coaching if the agent repeats the exact same call twice in a row.
      if (repeatCount >= 2 && toolName !== 'screen_capture' && toolName !== 'window_list') {
        const warning = ` [LOOP DETECTED x${repeatCount}: stop repeating this exact action — inspect the latest screenshot, check which window/tab is focused, or switch strategy (keyboard shortcut / Ctrl+F / Tab / ui_inspect).]`;
        if (formatted.response.error) formatted.response.error += warning;
        else formatted.response.result = `${formatted.response.result || 'ok'}${warning}`;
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

      return {
        id: call.id,
        name: toolName,
        response: formatted.response,
      };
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
      return {
        id: call.id,
        name: toolName,
        response: { error: msg },
      };
    }
  }

  async function startLiveSession(opts = {}) {
    if (!process.env.GEMINI_API_KEY) {
      sendJson(ws, {
        type: 'error',
        message: 'GEMINI_API_KEY is not set in voice/.env. Add your Google AI Studio key and restart the voice server.',
      });
      return;
    }

    const handoffSummary = opts.rollover ? buildHandoffSummary() : '';
    if (!opts.rollover) {
      recentActions = [];
    }

    await stopLiveSession(false);
    resetUsage();
    sendJson(ws, { type: 'state', state: 'connecting' });

    const voiceName = ALLOWED_VOICES.has(opts.voice) ? opts.voice : currentVoice;
    currentVoice = voiceName;
    const model = DEFAULT_MODEL;
    const allTools = getAllToolDeclarations();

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
          speechConfig: {
            languageCode: DEFAULT_LANGUAGE,
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName,
              },
            },
          },
          systemInstruction: {
            parts: [{ text: buildSystemInstruction(handoffSummary) }],
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: allTools.length > 0
            ? [{ functionDeclarations: allTools }]
            : undefined,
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
            sendJson(ws, { type: 'state', state: 'listening', model, voice: voiceName, toolCount: allTools.length });
          },
          onmessage: async (message) => {
            if (closed || !sessionActive) return;

            const sc = message.serverContent;
            if (sc) {
              if (sc.interrupted) {
                sendJson(ws, { type: 'interrupted' });
              }
              if (sc.inputTranscription?.text) {
                sendJson(ws, { type: 'transcript', role: 'user', text: sc.inputTranscription.text });
              }
              if (sc.outputTranscription?.text) {
                sendJson(ws, { type: 'transcript', role: 'assistant', text: sc.outputTranscription.text });
              }
              if (sc.modelTurn?.parts) {
                for (const part of sc.modelTurn.parts) {
                  if (part.inlineData?.data && part.inlineData.mimeType?.startsWith('audio/')) {
                    sendJson(ws, {
                      type: 'audio',
                      mimeType: part.inlineData.mimeType,
                      data: part.inlineData.data,
                    });
                  }
                }
              }
              if (sc.turnComplete) {
                sendJson(ws, { type: 'state', state: 'listening' });
              }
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

            if (message.toolCall?.functionCalls?.length) {
              const ordered = orderToolCallsSafely(message.toolCall.functionCalls);
              const reordered = ordered.some((c, i) => c !== message.toolCall.functionCalls[i]);
              if (reordered) {
                console.log('[voice] Reordered parallel GUI calls:', ordered.map((c) => c.name).join(' -> '));
              }
              const responses = [];
              let prevRank = 0;
              for (const call of ordered) {
                const rank = guiCallOrderRank(call);
                // Small settle pause between clicking a field and typing into it.
                if (prevRank === 2 && (rank === 3 || rank === 4)) {
                  await new Promise((r) => setTimeout(r, 120));
                }
                const resp = await handleToolCall(call);
                responses.push(resp);
                prevRank = rank;
              }
              if (liveSession && sessionActive) {
                try {
                  await liveSession.sendToolResponse({ functionResponses: responses });
                } catch (err) {
                  console.error('[voice] sendToolResponse error:', err?.message || err);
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
            audio: {
              data: buf.toString('base64'),
              mimeType: 'audio/pcm;rate=16000',
            },
          });
        } catch {}
      }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }

    switch (msg.type) {
      case 'start':
        await startLiveSession(msg);
        break;
      case 'rollover':
        await startLiveSession({ voice: msg.voice || currentVoice, rollover: true });
        break;
      case 'stop':
        await stopLiveSession(true);
        break;
      case 'text': {
        const text = String(msg.text || '').trim();
        if (!text) break;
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
    stopLiveSession(false);
  });

  sendJson(ws, {
    type: 'ready',
    apiKeyConfigured: Boolean(process.env.GEMINI_API_KEY),
    model: DEFAULT_MODEL,
    voice: DEFAULT_VOICE,
    toolCount: getAllToolDeclarations().length,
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
  console.log(`[mcp] Ready: ${mcp.functionDeclarations.length} tools loaded from ${mcp.command} (profile=${MCP_PROFILE})`);
} catch (err) {
  console.warn(`[mcp] Warning: initial connect failed (${err.message}). Will retry when voice session starts.`);
}

// Warm the Windows app index in the background so the very first voice app_launch is instant.
// If Get-StartApps timed out under cold-boot CPU load, retry once 30s later.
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
  console.log('  gemini-pc-mcp Voice Mode is running');
  console.log('  ──────────────────────────────────────────────────────────');
  console.log(`  Local URL        : http://${HOST}:${PORT}/`);
  console.log(`  Gemini Model     : ${DEFAULT_MODEL}`);
  console.log(`  Voice            : ${DEFAULT_VOICE} (${DEFAULT_LANGUAGE})`);
  console.log(`  GEMINI_API_KEY   : ${process.env.GEMINI_API_KEY ? 'configured' : 'MISSING (add to voice/.env)'}`);
  console.log(`  Access PIN       : ${ACCESS_PIN}${PIN_GENERATED ? ' (auto-generated; set VOICE_ACCESS_PIN in voice/.env to persist)' : ''}`);
  console.log('  Safety Mode      : Auto for safe actions · Confirm for shell/delete/kill/power');
  console.log('  ──────────────────────────────────────────────────────────');
  console.log('');
});
