const els = {
  loginScreen: document.getElementById('loginScreen'),
  loginCard: document.getElementById('loginCard'),
  loginForm: document.getElementById('loginForm'),
  pinInput: document.getElementById('pinInput'),
  loginError: document.getElementById('loginError'),
  appScreen: document.getElementById('appScreen'),
  statusBadge: document.getElementById('statusBadge'),
  freshBtn: document.getElementById('freshBtn'),
  clearTranscriptBtn: document.getElementById('clearTranscriptBtn'),
  themeBtn: document.getElementById('themeBtn'),
  themeIcon: document.getElementById('themeIcon'),
  voiceSelect: document.getElementById('voiceSelect'),
  logoutBtn: document.getElementById('logoutBtn'),
  muteBtn: document.getElementById('muteBtn'),
  muteIcon: document.getElementById('muteIcon'),
  muteLabel: document.getElementById('muteLabel'),
  orbBtn: document.getElementById('orbBtn'),
  micKeyIcon: document.getElementById('micKeyIcon'),
  stopBtn: document.getElementById('stopBtn'),
  stateText: document.getElementById('stateText'),
  metaModel: document.getElementById('metaModel'),
  ledGrid: document.getElementById('ledGrid'),
  sessionTimer: document.getElementById('sessionTimer'),
  usageTokens: document.getElementById('usageTokens'),
  usageTokensCell: document.getElementById('usageTokensCell'),
  usageCost: document.getElementById('usageCost'),
  usageCostCell: document.getElementById('usageCostCell'),
  toolCountLabel: document.getElementById('toolCountLabel'),
  keyBanner: document.getElementById('keyBanner'),
  chatScroll: document.getElementById('chatScroll'),
  welcomeState: document.getElementById('welcomeState'),
  chatStream: document.getElementById('chatStream'),
  confirmCard: document.getElementById('confirmCard'),
  confirmTool: document.getElementById('confirmTool'),
  confirmReason: document.getElementById('confirmReason'),
  confirmArgs: document.getElementById('confirmArgs'),
  allowBtn: document.getElementById('allowBtn'),
  denyBtn: document.getElementById('denyBtn'),
  textForm: document.getElementById('textForm'),
  textInput: document.getElementById('textInput'),
  lightbox: document.getElementById('lightbox'),
  lightboxImg: document.getElementById('lightboxImg'),
  closeLightboxBtn: document.getElementById('closeLightboxBtn'),
};

const MIC_SVG = `
  <rect x="9" y="3.5" width="6" height="10.5" rx="3" stroke="currentColor" stroke-width="2.1" />
  <path d="M6 11a6 6 0 0 0 12 0M12 17v3.5M8.5 20.5h7" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" />`;
const STOP_SVG = `<rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" />`;
const MUTE_MIC_SVG = `
  <rect x="9" y="3.5" width="6" height="10.5" rx="3" stroke="currentColor" stroke-width="2" />
  <path d="M6 11a6 6 0 0 0 12 0M12 17v3.5M9 20.5h6" stroke="currentColor" stroke-width="2" stroke-linecap="round" />`;
const MUTE_OFF_SVG = `
  <path d="M4 4l16 16" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
  <path d="M9 9v2a3 3 0 0 0 5.1 2.1M15 9.5V6.5a3 3 0 0 0-5.8-1" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
  <path d="M6 11a6 6 0 0 0 9.6 4.8M12 17v3.5M9 20.5h6" stroke="currentColor" stroke-width="2" stroke-linecap="round" />`;
const MOON_SVG = `<path d="M15.8 12.6A6.5 6.5 0 0 1 7.4 4.2a6.5 6.5 0 1 0 8.4 8.4Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" />`;
const SUN_SVG = `
  <circle cx="10" cy="10" r="3.4" stroke="currentColor" stroke-width="1.8" />
  <path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M15.3 4.7l-1.4 1.4M6.1 13.9l-1.4 1.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />`;

function applyTheme(theme) {
  const dark = theme === 'dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', dark ? '#000000' : '#E6E2D9');
  if (els.themeIcon) els.themeIcon.innerHTML = dark ? SUN_SVG : MOON_SVG;
  if (els.themeBtn) els.themeBtn.title = dark ? 'Switch to light theme' : 'Switch to dark theme';
  try { localStorage.setItem('gpc_voice_theme', dark ? 'dark' : 'light'); } catch {}
}

let savedTheme = 'light';
try { savedTheme = localStorage.getItem('gpc_voice_theme') || 'light'; } catch {}
applyTheme(savedTheme);
els.themeBtn.addEventListener('click', () => {
  applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
});

// Compact 24 x 5 segmented LED meter
const LED_COLS = 24;
const LED_ROWS = 5;
const ledCols = [];
const colHeights = new Array(LED_COLS).fill(0);
for (let c = 0; c < LED_COLS; c++) {
  const col = document.createElement('div');
  col.className = 'led-col';
  const segs = [];
  for (let r = 0; r < LED_ROWS; r++) {
    const sp = document.createElement('span');
    col.appendChild(sp);
    segs.push(sp);
  }
  els.ledGrid.appendChild(col);
  ledCols.push(segs);
}

let ws = null;
let liveActive = false;
let currentState = 'idle';
let muted = false;
let currentConfirmId = null;
let currentRms = 0;

let timerStart = 0;
let timerInterval = null;

let captureCtx = null;
let captureStream = null;
let captureWorklet = null;
let playbackCtx = null;
let nextPlayTime = 0;
let activeSources = [];

// Chat stream trackers
let lastTranscriptRole = null;
let lastBubbleEl = null;
let runningToolPills = new Map(); // toolName -> array of pill elements waiting for completion

function scrollToBottom() {
  els.chatScroll.scrollTop = els.chatScroll.scrollHeight;
}

function hideWelcome() {
  els.welcomeState.classList.add('hidden');
}

// LED animation loop
let animPhase = 0;
setInterval(() => {
  animPhase += 0.35;
  for (let c = 0; c < LED_COLS; c++) {
    const env = Math.sin((c / (LED_COLS - 1)) * Math.PI);
    let target = 0;
    if (currentState === 'listening' && !muted) {
      const energy = Math.min(1, currentRms * 4.5);
      const wave = 0.25 + 0.75 * Math.abs(Math.sin(animPhase * 1.1 + c * 0.42));
      target = Math.round((0.15 + energy * wave * 1.15) * (0.45 + 0.55 * env) * LED_ROWS);
    } else if (currentState === 'acting') {
      const sweep = Math.abs(Math.sin(animPhase * 0.75 + c * 0.35));
      target = Math.round((0.2 + sweep * 0.75) * (0.4 + 0.6 * env) * LED_ROWS);
    } else if (currentState === 'connecting') {
      target = Math.abs(((animPhase * 2) % LED_COLS) - c) < 2.2 ? 4 : 1;
    } else if (currentState === 'confirming') {
      target = (Math.floor(animPhase) % 2 === 0 && c % 2 === 0) ? 4 : 1;
    } else {
      target = (c % 4 === 0) ? 1 : 0;
    }
    target = Math.max(0, Math.min(LED_ROWS, target));
    colHeights[c] = target > colHeights[c] ? target : Math.max(target, colHeights[c] - 1);
    const h = colHeights[c];
    const segs = ledCols[c];
    for (let r = 0; r < LED_ROWS; r++) {
      segs[r].classList.toggle('on', r < h && r < LED_ROWS - 1);
      segs[r].classList.toggle('hot', r < h && r === LED_ROWS - 1);
    }
  }
  currentRms *= 0.82;
}, 80);

function startTimer() {
  if (timerInterval) return;
  timerStart = Date.now();
  timerInterval = setInterval(() => {
    const elapsed = (Date.now() - timerStart) / 1000;
    const mins = String(Math.floor(elapsed / 60)).padStart(2, '0');
    const secs = String(Math.floor(elapsed % 60)).padStart(2, '0');
    const tenths = Math.floor((elapsed % 1) * 10);
    els.sessionTimer.textContent = `${mins}:${secs}.${tenths}`;
  }, 100);
}

function stopTimer() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
}

function setVisualState(state, detail = '') {
  currentState = state;
  document.body.dataset.state = state;

  const map = {
    idle: ['READY', 'TAP MIC TO START'],
    connecting: ['CONNECTING', 'OPENING LIVE SESSION…'],
    listening: [muted ? 'MUTED' : 'LISTENING', muted ? 'MIC MUTED' : 'LISTENING · INTERRUPT ANYTIME'],
    acting: ['WORKING', detail ? `RUNNING ${String(detail).toUpperCase()}` : 'EXECUTING ACTION…'],
    confirming: ['CONFIRM', `APPROVAL · ${String(detail || 'ACTION').toUpperCase()}`],
  };
  const [badge, msg] = map[state] || map.idle;
  els.statusBadge.textContent = badge;
  els.stateText.textContent = msg;

  const running = state !== 'idle';
  liveActive = running;
  els.muteBtn.disabled = !running;
  els.stopBtn.disabled = !running;
  els.micKeyIcon.innerHTML = running ? STOP_SVG : MIC_SVG;
  els.orbBtn.setAttribute('aria-label', running ? 'Stop live voice' : 'Start live voice');

  if (running) startTimer();
  else stopTimer();
}

function formatTokens(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}K`;
  return String(num);
}

function updateUsage(u) {
  const total = Number(u?.total || 0);
  const cost = Number(u?.estCostUsd || 0);
  els.usageTokens.textContent = formatTokens(total);
  els.usageCost.textContent = total === 0 ? '$0.00' : (cost >= 0.01 ? `$${cost.toFixed(2)}` : '<$0.01');
  const detail =
    `In: ${Number(u?.input || 0).toLocaleString()} · ` +
    `Out: ${Number(u?.output || 0).toLocaleString()} · ` +
    `Think: ${Number(u?.thoughts || 0).toLocaleString()} · ` +
    `Turns: ${u?.turns || 0} · Paid est: $${cost.toFixed(4)}`;
  els.usageTokensCell.title = detail;
  els.usageCostCell.title = detail;
}

function appendTranscript(role, text, forceNew = false) {
  if (!text) return;
  hideWelcome();
  if (!forceNew && lastTranscriptRole === role && lastBubbleEl) {
    lastBubbleEl.textContent += text;
  } else {
    const row = document.createElement('div');
    row.className = `chat-row ${role}`;

    const label = document.createElement('div');
    label.className = 'chat-role';
    label.textContent = role === 'user' ? 'YOU' : 'PC CONTROL';

    const bubble = document.createElement('div');
    bubble.className = `bubble ${role}`;
    bubble.textContent = text;

    row.append(label, bubble);
    els.chatStream.appendChild(row);
    lastTranscriptRole = role;
    lastBubbleEl = bubble;
  }
  scrollToBottom();
}

function breakTranscriptChain() {
  lastTranscriptRole = null;
  lastBubbleEl = null;
}

function appendToolEvent(ev) {
  hideWelcome();
  breakTranscriptChain();

  // Update existing running pill for this tool if present.
  if (ev.status !== 'running') {
    const queue = runningToolPills.get(ev.tool);
    if (queue && queue.length > 0) {
      const existing = queue.shift();
      const dot = existing.querySelector('.tool-dot');
      const meta = existing.querySelector('.tool-pill-meta');
      const body = existing.querySelector('.tool-pill-body');
      dot.className = `tool-dot ${ev.status}`;
      const statusLabel = ev.status === 'done' ? 'OK' : ev.status.toUpperCase();
      meta.textContent = ev.durationMs != null ? `${ev.durationMs}ms · ${statusLabel}` : statusLabel;
      if (ev.summary) body.textContent = ev.summary;
      scrollToBottom();
      return;
    }
  }

  const pill = document.createElement('div');
  pill.className = 'tool-pill';

  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'tool-pill-head';

  const dot = document.createElement('span');
  dot.className = `tool-dot ${ev.status}`;

  const name = document.createElement('span');
  name.className = 'tool-pill-name';
  name.textContent = ev.tool;

  const meta = document.createElement('span');
  meta.className = 'tool-pill-meta';
  if (ev.status === 'running') {
    meta.textContent = 'RUNNING…';
  } else {
    const statusLabel = ev.status === 'done' ? 'OK' : ev.status.toUpperCase();
    meta.textContent = ev.durationMs != null ? `${ev.durationMs}ms · ${statusLabel}` : statusLabel;
  }

  const body = document.createElement('div');
  body.className = 'tool-pill-body';
  body.textContent = ev.summary || ev.args || 'No additional output.';

  head.append(dot, name, meta);
  head.addEventListener('click', () => pill.classList.toggle('open'));

  pill.append(head, body);
  els.chatStream.appendChild(pill);

  if (ev.status === 'running') {
    const q = runningToolPills.get(ev.tool) || [];
    q.push(pill);
    runningToolPills.set(ev.tool, q);
  }

  scrollToBottom();
}

function appendScreenCard(mimeType, data) {
  hideWelcome();
  breakTranscriptChain();

  const src = `data:${mimeType};base64,${data}`;
  const card = document.createElement('div');
  card.className = 'shot-card';

  const meta = document.createElement('div');
  meta.className = 'shot-meta';
  meta.innerHTML = '<span>SCREEN CAPTURE</span><span>CLICK TO EXPAND</span>';

  const img = document.createElement('img');
  img.src = src;
  img.alt = 'PC screen capture';
  img.addEventListener('click', () => {
    els.lightboxImg.src = src;
    els.lightbox.classList.remove('hidden');
  });

  card.append(meta, img);
  els.chatStream.appendChild(card);
  scrollToBottom();
}

function showConfirm(msg) {
  hideWelcome();
  currentConfirmId = msg.id;
  els.confirmTool.textContent = msg.tool;
  els.confirmReason.textContent = msg.reason || 'Allow this action on your PC?';
  els.confirmArgs.textContent = msg.argsPretty || '';
  els.confirmCard.classList.remove('hidden');
  setVisualState('confirming', msg.tool);
  scrollToBottom();
}

function hideConfirm() {
  currentConfirmId = null;
  els.confirmCard.classList.add('hidden');
}

function base64ToInt16(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer);
}

function parseSampleRate(mimeType, fallback = 24000) {
  const m = String(mimeType || '').match(/rate=(\d+)/i);
  if (!m) return fallback;
  const r = Number.parseInt(m[1], 10);
  return Number.isFinite(r) && r >= 8000 && r <= 48000 ? r : fallback;
}

function ensurePlaybackCtx() {
  if (!playbackCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    playbackCtx = new AudioCtx();
    nextPlayTime = playbackCtx.currentTime;
  }
  if (playbackCtx.state === 'suspended') {
    playbackCtx.resume().catch(() => {});
  }
  return playbackCtx;
}

function playPcmChunk(base64Data, mimeType) {
  const ctx = ensurePlaybackCtx();
  const int16 = base64ToInt16(base64Data);
  if (int16.length === 0) return;

  const rate = parseSampleRate(mimeType, 24000);
  const buffer = ctx.createBuffer(1, int16.length, rate);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < int16.length; i++) {
    channel[i] = int16[i] / 0x8000;
  }

  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(ctx.destination);

  const now = ctx.currentTime;
  if (nextPlayTime < now + 0.01) {
    nextPlayTime = now + 0.03;
  }
  src.start(nextPlayTime);
  nextPlayTime += buffer.duration;

  activeSources.push(src);
  src.onended = () => {
    activeSources = activeSources.filter((s) => s !== src);
  };
}

function clearPlayback() {
  for (const s of activeSources) {
    try { s.stop(); } catch {}
  }
  activeSources = [];
  if (playbackCtx) {
    nextPlayTime = playbackCtx.currentTime;
  }
}

async function startMicCapture() {
  captureStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  captureCtx = new AudioCtx();
  await captureCtx.audioWorklet.addModule('./pcm-worklet.js');

  const source = captureCtx.createMediaStreamSource(captureStream);
  captureWorklet = new AudioWorkletNode(captureCtx, 'pcm-capture-processor');

  captureWorklet.port.onmessage = (event) => {
    const { pcm, rms, streamEnd } = event.data || {};
    if (typeof rms === 'number' && !muted) {
      currentRms = Math.max(currentRms, rms);
    }
    if (pcm && !muted && ws && ws.readyState === WebSocket.OPEN && liveActive) {
      ws.send(pcm);
    } else if (streamEnd && !muted && ws && ws.readyState === WebSocket.OPEN && liveActive) {
      ws.send(JSON.stringify({ type: 'audio_end' }));
    }
  };

  source.connect(captureWorklet);
}

function stopMicCapture() {
  if (captureWorklet) {
    try { captureWorklet.disconnect(); } catch {}
    captureWorklet = null;
  }
  if (captureCtx) {
    captureCtx.close().catch(() => {});
    captureCtx = null;
  }
  if (captureStream) {
    captureStream.getTracks().forEach((t) => t.stop());
    captureStream = null;
  }
  currentRms = 0;
}

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const basePath = location.pathname.endsWith('/') ? location.pathname : `${location.pathname}/`;
  return `${proto}//${location.host}${basePath}ws`;
}

function connectWebSocket() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return ws;
  }
  ws = new WebSocket(wsUrl());
  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    switch (msg.type) {
      case 'ready':
        els.keyBanner.classList.toggle('hidden', msg.apiKeyConfigured);
        if (typeof msg.toolCount === 'number') {
          els.toolCountLabel.textContent = String(msg.toolCount);
        }
        if (msg.model) {
          els.metaModel.textContent = `${String(msg.model).replace('gemini-', 'G').toUpperCase()} · EN-IN`;
        }
        break;
      case 'state':
        if (msg.state === 'idle') {
          hideConfirm();
          clearPlayback();
          stopMicCapture();
        }
        setVisualState(msg.state, msg.tool || '');
        break;
      case 'audio':
        playPcmChunk(msg.data, msg.mimeType);
        break;
      case 'interrupted':
        clearPlayback();
        break;
      case 'transcript':
        appendTranscript(msg.role, msg.text, Boolean(msg.final));
        break;
      case 'tool_event':
        appendToolEvent(msg);
        break;
      case 'screen_preview':
        appendScreenCard(msg.mimeType, msg.data);
        break;
      case 'confirm_request':
        showConfirm(msg);
        break;
      case 'confirm_resolved':
        if (currentConfirmId === msg.id) hideConfirm();
        break;
      case 'error':
        els.stateText.textContent = String(msg.message || 'ERROR').toUpperCase();
        appendToolEvent({ tool: 'system', status: 'error', summary: msg.message });
        break;
      case 'usage':
        updateUsage(msg);
        break;
      case 'context_health': {
        if (!els.freshBtn) break;
        const show = liveActive && (msg.screenshots >= 5 || msg.tokens >= 18000 || msg.needsRollover);
        els.freshBtn.classList.toggle('hidden', !show);
        els.freshBtn.classList.toggle('warn', Boolean(msg.needsRollover));
        els.freshBtn.title = `Context: ${msg.screenshots} screenshots · ${formatTokens(msg.tokens)} tokens. Click to roll over to fresh context keeping continuity.`;
        break;
      }
      default:
        break;
    }
  };
  ws.onclose = () => {
    ws = null;
    if (liveActive) {
      stopMicCapture();
      clearPlayback();
      hideConfirm();
      setVisualState('idle');
    }
  };
  return ws;
}

async function waitForWsOpen(sock) {
  if (sock.readyState === WebSocket.OPEN) return;
  await new Promise((resolve, reject) => {
    const onOpen = () => {
      sock.removeEventListener('error', onErr);
      resolve();
    };
    const onErr = () => {
      sock.removeEventListener('open', onOpen);
      reject(new Error('WebSocket failed to connect'));
    };
    sock.addEventListener('open', onOpen, { once: true });
    sock.addEventListener('error', onErr, { once: true });
  });
}

function setMutedUI(next) {
  muted = next;
  els.muteBtn.classList.toggle('is-muted', muted);
  els.muteIcon.innerHTML = muted ? MUTE_OFF_SVG : MUTE_MIC_SVG;
  els.muteLabel.textContent = muted ? 'MUTED' : 'MUTE';
  els.muteBtn.setAttribute('aria-label', muted ? 'Unmute microphone' : 'Mute microphone');
}

async function startVoice() {
  try {
    setMutedUI(false);
    breakTranscriptChain();
    els.sessionTimer.textContent = '00:00.0';
    ensurePlaybackCtx();
    setVisualState('connecting');
    const sock = connectWebSocket();
    await waitForWsOpen(sock);
    await startMicCapture();
    sock.send(JSON.stringify({ type: 'start', voice: els.voiceSelect.value }));
  } catch (err) {
    stopMicCapture();
    setVisualState('idle');
    els.stateText.textContent = String(err?.message || 'MIC OR CONNECTION FAILED').toUpperCase();
  }
}

function stopVoice() {
  stopMicCapture();
  clearPlayback();
  hideConfirm();
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'stop' }));
  }
  setVisualState('idle');
}

async function sendTextCommand(text) {
  const clean = String(text || '').trim();
  if (!clean) return;
  hideWelcome();
  ensurePlaybackCtx();
  const sock = connectWebSocket();
  await waitForWsOpen(sock);
  sock.send(JSON.stringify({ type: 'text', text: clean, voice: els.voiceSelect.value }));
}

// Quick-action starter chips
document.querySelectorAll('.quick-chip').forEach((chip) => {
  chip.addEventListener('click', () => sendTextCommand(chip.dataset.prompt));
});

els.orbBtn.addEventListener('click', () => {
  if (liveActive) stopVoice();
  else startVoice();
});

if (els.freshBtn) {
  els.freshBtn.addEventListener('click', () => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    els.freshBtn.classList.add('hidden');
    ws.send(JSON.stringify({ type: 'rollover', voice: els.voiceSelect.value }));
  });
}

els.stopBtn.addEventListener('click', stopVoice);

els.muteBtn.addEventListener('click', () => {
  setMutedUI(!muted);
  if (liveActive) setVisualState('listening');
});

els.allowBtn.addEventListener('click', () => {
  if (!currentConfirmId || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: 'confirm_response', id: currentConfirmId, allow: true }));
  hideConfirm();
});

els.denyBtn.addEventListener('click', () => {
  if (!currentConfirmId || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: 'confirm_response', id: currentConfirmId, allow: false }));
  hideConfirm();
});

els.textForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = els.textInput.value.trim();
  if (!text) return;
  els.textInput.value = '';
  await sendTextCommand(text);
});

els.clearTranscriptBtn.addEventListener('click', () => {
  els.chatStream.innerHTML = '';
  runningToolPills.clear();
  breakTranscriptChain();
  els.welcomeState.classList.remove('hidden');
});

els.closeLightboxBtn.addEventListener('click', () => els.lightbox.classList.add('hidden'));
els.lightbox.addEventListener('click', (e) => {
  if (e.target === els.lightbox) els.lightbox.classList.add('hidden');
});

els.logoutBtn.addEventListener('click', async () => {
  stopVoice();
  await fetch('./api/logout', { method: 'POST' });
  els.appScreen.classList.add('hidden');
  els.loginScreen.classList.remove('hidden');
});

els.loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.loginError.classList.add('hidden');
  els.loginCard.classList.remove('shake');
  const res = await fetch('./api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: els.pinInput.value }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    els.loginError.textContent = data.error || 'Incorrect PIN';
    els.loginError.classList.remove('hidden');
    void els.loginCard.offsetWidth;
    els.loginCard.classList.add('shake');
    return;
  }
  els.pinInput.value = '';
  await boot();
});

async function boot() {
  const res = await fetch('./api/status');
  const data = await res.json();
  if (!data.authenticated) {
    els.appScreen.classList.add('hidden');
    els.loginScreen.classList.remove('hidden');
    return;
  }
  els.loginScreen.classList.add('hidden');
  els.appScreen.classList.remove('hidden');
  els.keyBanner.classList.toggle('hidden', data.apiKeyConfigured);
  if (data.voice && els.voiceSelect.querySelector(`option[value="${data.voice}"]`)) {
    els.voiceSelect.value = data.voice;
  }
  if (typeof data.toolCount === 'number') {
    els.toolCountLabel.textContent = String(data.toolCount);
  }
  if (data.model) {
    els.metaModel.textContent = `${String(data.model).replace('gemini-', 'G').toUpperCase()} · EN-IN`;
  }
  connectWebSocket();
}

boot();
