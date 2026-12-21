const els = {
  loginScreen: document.getElementById('loginScreen'),
  loginCard: document.getElementById('loginCard'),
  loginForm: document.getElementById('loginForm'),
  pinInput: document.getElementById('pinInput'),
  loginError: document.getElementById('loginError'),
  appScreen: document.getElementById('appScreen'),
  statusBadge: document.getElementById('statusBadge'),
  usagePill: document.getElementById('usagePill'),
  voiceSelect: document.getElementById('voiceSelect'),
  logoutBtn: document.getElementById('logoutBtn'),
  keyBanner: document.getElementById('keyBanner'),
  orbBtn: document.getElementById('orbBtn'),
  orbHalo: document.getElementById('orbHalo'),
  orbRing: document.getElementById('orbRing'),
  stateText: document.getElementById('stateText'),
  liveCaption: document.getElementById('liveCaption'),
  confirmCard: document.getElementById('confirmCard'),
  confirmTool: document.getElementById('confirmTool'),
  confirmReason: document.getElementById('confirmReason'),
  confirmArgs: document.getElementById('confirmArgs'),
  allowBtn: document.getElementById('allowBtn'),
  denyBtn: document.getElementById('denyBtn'),
  tabButtons: Array.from(document.querySelectorAll('.seg-btn')),
  tabTranscript: document.getElementById('tabTranscript'),
  tabActions: document.getElementById('tabActions'),
  tabScreen: document.getElementById('tabScreen'),
  screenDot: document.getElementById('screenDot'),
  transcriptEmpty: document.getElementById('transcriptEmpty'),
  transcriptLog: document.getElementById('transcriptLog'),
  clearTranscriptBtn: document.getElementById('clearTranscriptBtn'),
  toolEmpty: document.getElementById('toolEmpty'),
  toolLog: document.getElementById('toolLog'),
  toolCountLabel: document.getElementById('toolCountLabel'),
  screenEmpty: document.getElementById('screenEmpty'),
  previewWrap: document.getElementById('previewWrap'),
  previewImg: document.getElementById('previewImg'),
  expandPreviewBtn: document.getElementById('expandPreviewBtn'),
  hidePreviewBtn: document.getElementById('hidePreviewBtn'),
  lightbox: document.getElementById('lightbox'),
  lightboxImg: document.getElementById('lightboxImg'),
  closeLightboxBtn: document.getElementById('closeLightboxBtn'),
  textForm: document.getElementById('textForm'),
  textInput: document.getElementById('textInput'),
  muteBtn: document.getElementById('muteBtn'),
  muteIcon: document.getElementById('muteIcon'),
  toggleBtn: document.getElementById('toggleBtn'),
  stopBtn: document.getElementById('stopBtn'),
};

const MIC_SVG = `
  <rect x="7.5" y="2.8" width="5" height="8.7" rx="2.5" stroke="currentColor" stroke-width="1.6" />
  <path d="M5 9.5a5 5 0 0 0 10 0M10 14.5v2.7M7.5 17.2h5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />`;
const MIC_OFF_SVG = `
  <path d="M3.5 3.5l13 13" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
  <path d="M7.5 7.5V5.3a2.5 2.5 0 0 1 5 0v4.2M12.5 11.5a2.5 2.5 0 0 1-4.2 1.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
  <path d="M5 9.5a5 5 0 0 0 8.5 3.5M15 9.5a5 5 0 0 1-.4 2M10 14.5v2.7M7.5 17.2h5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />`;

let ws = null;
let liveActive = false;
let muted = false;
let currentConfirmId = null;
let activeTab = 'transcript';

// Audio capture & playback state
let captureCtx = null;
let captureStream = null;
let captureWorklet = null;
let playbackCtx = null;
let nextPlayTime = 0;
let activeSources = [];

// Live transcript accumulator
let lastTranscriptRole = null;
let lastTranscriptEl = null;

function setActiveTab(name) {
  activeTab = name;
  for (const btn of els.tabButtons) {
    const isMatch = btn.dataset.tab === name;
    btn.classList.toggle('active', isMatch);
    btn.setAttribute('aria-selected', String(isMatch));
  }
  els.tabTranscript.classList.toggle('active', name === 'transcript');
  els.tabActions.classList.toggle('active', name === 'actions');
  els.tabScreen.classList.toggle('active', name === 'screen');
  if (name === 'screen') {
    els.screenDot.classList.add('hidden');
  }
  els.clearTranscriptBtn.classList.toggle('hidden', name !== 'transcript');
}

for (const btn of els.tabButtons) {
  btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
}

function setVisualState(state, detail = '') {
  document.body.dataset.state = state;
  els.orbBtn.className = `orb ${state}`;
  els.statusBadge.className = `status-pill ${state}`;

  const labels = {
    idle: ['Ready', 'Tap the orb to begin'],
    connecting: ['Connecting', 'Connecting to Gemini Live…'],
    listening: [muted ? 'Muted' : 'Listening', muted ? 'Microphone muted' : 'Listening — interrupt anytime'],
    acting: ['Working', detail ? `Running ${detail}` : 'Controlling your PC…'],
    confirming: ['Confirm', `Approval needed for ${detail || 'this action'}`],
  };
  const [badge, msg] = labels[state] || labels.idle;
  els.statusBadge.textContent = badge;
  els.stateText.textContent = msg;

  const running = state !== 'idle';
  liveActive = running;
  els.toggleBtn.textContent = running ? 'Live Voice Active' : 'Start Live Voice';
  els.toggleBtn.disabled = running;
  els.muteBtn.disabled = !running;
  els.stopBtn.disabled = !running;
}

function formatTokens(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
  return String(num);
}

function updateUsagePill(u) {
  if (!els.usagePill) return;
  const total = Number(u?.total || 0);
  if (total <= 0) {
    els.usagePill.classList.add('hidden');
    return;
  }
  const cost = Number(u?.estCostUsd || 0);
  const costText = cost >= 0.01 ? `$${cost.toFixed(2)}` : '<$0.01';
  els.usagePill.textContent = `${formatTokens(total)} · ~${costText}`;
  els.usagePill.title =
    `In: ${Number(u.input || 0).toLocaleString()} · ` +
    `Out: ${Number(u.output || 0).toLocaleString()} · ` +
    `Think: ${Number(u.thoughts || 0).toLocaleString()} · ` +
    `Turns: ${u.turns || 0} · Est. paid cost: $${cost.toFixed(4)}`;
  els.usagePill.classList.remove('hidden');
}

function updateLiveCaption(text) {
  const clean = String(text || '').trim();
  if (!clean) {
    els.liveCaption.classList.add('hidden');
    els.liveCaption.textContent = '';
    return;
  }
  const snippet = clean.length > 140 ? `…${clean.slice(-140)}` : clean;
  els.liveCaption.textContent = snippet;
  els.liveCaption.classList.remove('hidden');
}

function appendTranscript(role, text, forceNew = false) {
  if (!text) return;
  els.transcriptEmpty.classList.add('hidden');
  if (!forceNew && lastTranscriptRole === role && lastTranscriptEl) {
    lastTranscriptEl.textContent += text;
  } else {
    const div = document.createElement('div');
    div.className = `msg ${role}`;
    div.textContent = text;
    els.transcriptLog.appendChild(div);
    lastTranscriptRole = role;
    lastTranscriptEl = div;
  }
  updateLiveCaption(lastTranscriptEl.textContent);
  els.tabTranscript.scrollTop = els.tabTranscript.scrollHeight;
}

function appendToolEvent(ev) {
  els.toolEmpty.classList.add('hidden');
  const item = document.createElement('div');
  item.className = 'tool-item';

  const top = document.createElement('div');
  top.className = 'tool-top';

  const name = document.createElement('span');
  name.className = 'tool-name';
  name.textContent = ev.tool;

  const status = document.createElement('span');
  status.className = `tool-status ${ev.status}`;
  status.textContent = ev.durationMs != null ? `${ev.status} · ${ev.durationMs}ms` : ev.status;

  top.append(name, status);
  item.appendChild(top);

  if (ev.summary) {
    const sum = document.createElement('div');
    sum.className = 'tool-sum';
    sum.textContent = ev.summary;
    item.appendChild(sum);
  }
  els.toolLog.prepend(item);
}

function showConfirm(msg) {
  currentConfirmId = msg.id;
  els.confirmTool.textContent = msg.tool;
  els.confirmReason.textContent = msg.reason || 'Allow this action on your PC?';
  els.confirmArgs.textContent = msg.argsPretty || '';
  els.confirmCard.classList.remove('hidden');
  setVisualState('confirming', msg.tool);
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
    const { pcm, rms } = event.data || {};
    if (typeof rms === 'number') {
      const energy = muted ? 0 : Math.min(1, rms * 3.8);
      els.orbRing.style.transform = `scale(${(1 + energy * 0.28).toFixed(3)})`;
      els.orbHalo.style.transform = `scale(${(1 + energy * 0.36).toFixed(3)})`;
    }
    if (pcm && !muted && ws && ws.readyState === WebSocket.OPEN && liveActive) {
      ws.send(pcm);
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
  els.orbRing.style.transform = 'scale(1)';
  els.orbHalo.style.transform = 'scale(1)';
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
      case 'screen_preview': {
        const src = `data:${msg.mimeType};base64,${msg.data}`;
        els.previewImg.src = src;
        els.lightboxImg.src = src;
        els.screenEmpty.classList.add('hidden');
        els.previewWrap.classList.remove('hidden');
        if (activeTab !== 'screen') {
          els.screenDot.classList.remove('hidden');
        }
        break;
      }
      case 'confirm_request':
        showConfirm(msg);
        break;
      case 'confirm_resolved':
        if (currentConfirmId === msg.id) hideConfirm();
        break;
      case 'error':
        els.stateText.textContent = msg.message;
        appendToolEvent({ tool: 'system', status: 'error', summary: msg.message });
        break;
      case 'usage':
        updateUsagePill(msg);
        break;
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
  els.muteBtn.title = muted ? 'Unmute' : 'Mute';
  els.muteBtn.setAttribute('aria-label', muted ? 'Unmute microphone' : 'Mute microphone');
  els.muteIcon.innerHTML = muted ? MIC_OFF_SVG : MIC_SVG;
}

async function startVoice() {
  try {
    setMutedUI(false);
    lastTranscriptRole = null;
    lastTranscriptEl = null;
    updateLiveCaption('');
    ensurePlaybackCtx();
    setVisualState('connecting');
    const sock = connectWebSocket();
    await waitForWsOpen(sock);
    await startMicCapture();
    sock.send(JSON.stringify({ type: 'start', voice: els.voiceSelect.value }));
  } catch (err) {
    stopMicCapture();
    setVisualState('idle');
    els.stateText.textContent = err?.message || 'Microphone or connection failed.';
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

els.orbBtn.addEventListener('click', () => {
  if (liveActive) stopVoice();
  else startVoice();
});

els.toggleBtn.addEventListener('click', startVoice);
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
  ensurePlaybackCtx();
  const sock = connectWebSocket();
  await waitForWsOpen(sock);
  sock.send(JSON.stringify({ type: 'text', text, voice: els.voiceSelect.value }));
});

els.clearTranscriptBtn.addEventListener('click', () => {
  els.transcriptLog.innerHTML = '';
  els.transcriptEmpty.classList.remove('hidden');
  lastTranscriptRole = null;
  lastTranscriptEl = null;
  updateLiveCaption('');
});

els.hidePreviewBtn.addEventListener('click', () => {
  els.previewWrap.classList.add('hidden');
  els.screenEmpty.classList.remove('hidden');
});

function openLightbox() {
  if (!els.previewImg.src) return;
  els.lightbox.classList.remove('hidden');
}
els.previewImg.addEventListener('click', openLightbox);
els.expandPreviewBtn.addEventListener('click', openLightbox);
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
  connectWebSocket();
}

boot();
