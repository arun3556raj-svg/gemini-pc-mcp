import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const IGNORE_NAME_RX = /\b(uninstall|unins\d*|updater|update|repair|setup|installer|crash\s*handler|helper)\b/i;
const IGNORE_FILE_RX = /^(unins\d*|uninstall|old_|update|updater|squirrel|crashpad)/i;

// Common aliases and web apps (used for synonym matching or fallback when no desktop app matches).
const APP_ALIASES = new Map([
  ['vscode', ['visual studio code', 'code']],
  ['vs code', ['visual studio code', 'code']],
  ['code', ['visual studio code']],
  ['chrome', ['google chrome']],
  ['edge', ['microsoft edge']],
  ['browser', ['google chrome', 'microsoft edge']],
  ['tg', ['telegram']],
  ['telegram desktop', ['telegram']],
  ['explorer', ['file explorer', 'explorer.exe']],
  ['files', ['file explorer', 'explorer.exe']],
  ['terminal', ['windows terminal', 'powershell']],
  ['cmd', ['command prompt', 'cmd.exe']],
  ['settings', ['ms-settings:']],
  ['calc', ['calculator', 'calc.exe']],
]);

const WEB_FALLBACKS = new Map([
  ['x', 'https://x.com'],
  ['twitter', 'https://x.com'],
  ['youtube', 'https://youtube.com'],
  ['yt', 'https://youtube.com'],
  ['gmail', 'https://mail.google.com'],
  ['github', 'https://github.com'],
  ['reddit', 'https://reddit.com'],
  ['gemini', 'https://gemini.google.com'],
  ['chatgpt', 'https://chatgpt.com'],
  ['whatsapp web', 'https://web.whatsapp.com'],
]);

function normalize(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/\.exe$/i, '')
    .replace(/\.lnk$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isUrlOrProtocol(target) {
  return /^(https?:|mailto:|ms-[a-z0-9-]+:|shell:|file:)/i.test(String(target || '').trim());
}

function isDirectExistingPath(target) {
  const cleaned = String(target || '').trim().replace(/^"(.*)"$/, '$1');
  if (!cleaned) return false;
  if (!path.isAbsolute(cleaned) && !cleaned.includes('\\') && !cleaned.includes('/')) return false;
  try {
    return fs.existsSync(cleaned);
  } catch {
    return false;
  }
}

function walkShortcutsAndExes(rootDir, maxDepth, extSet, out, depth = 0) {
  if (!rootDir || depth > maxDepth) return;
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      walkShortcutsAndExes(full, maxDepth, extSet, out, depth + 1);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!extSet.has(ext)) continue;
    const base = path.basename(entry.name, ext);
    if (IGNORE_NAME_RX.test(base) || IGNORE_FILE_RX.test(base)) continue;
    out.push({
      name: base,
      norm: normalize(base),
      target: full,
      source: ext === '.lnk' ? 'shortcut' : 'exe',
    });
  }
}

async function loadStartApps() {
  if (process.platform !== 'win32') return [];
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress',
      ],
      { timeout: 45_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
    );
    const trimmed = String(stdout || '').trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const items = [];
    for (const item of list) {
      const name = String(item?.Name || '').trim();
      const appId = String(item?.AppID || '').trim();
      if (!name || !appId) continue;
      if (IGNORE_NAME_RX.test(name) || IGNORE_FILE_RX.test(path.basename(appId))) continue;
      // Avoid launching uninstallers or raw URLs accidentally indexed as StartApps
      if (/unins\d*\.exe/i.test(appId)) continue;
      items.push({
        name,
        norm: normalize(name),
        target: appId.includes('\\') && fs.existsSync(appId) ? appId : `shell:AppsFolder\\${appId}`,
        source: 'startapp',
      });
    }
    return items;
  } catch (err) {
    console.warn('[apps] Get-StartApps failed:', err?.message || err);
    return [];
  }
}

function scoreEntry(entry, queryNorm) {
  if (!entry.norm || !queryNorm) return 0;
  const sourceBonus = entry.source === 'shortcut' ? 8 : entry.source === 'startapp' ? 5 : 2;
  const eCompact = entry.norm.replace(/\s+/g, '');
  const qCompact = queryNorm.replace(/\s+/g, '');
  if (entry.norm === queryNorm || (qCompact.length >= 2 && eCompact === qCompact)) return 100 + sourceBonus;
  // For 1-character app names (like "X"), only allow exact match so we don't match "x64 ...".
  if (queryNorm.length < 2) return 0;
  if (entry.norm.startsWith(queryNorm + ' ')) return 86 + sourceBonus;
  if (entry.norm.startsWith(queryNorm) || (qCompact.length >= 3 && eCompact.startsWith(qCompact))) return 76 + sourceBonus;
  const words = entry.norm.split(' ');
  if (words.includes(queryNorm)) return 68 + sourceBonus;
  if (queryNorm.length >= 3 && (entry.norm.includes(queryNorm) || eCompact.includes(qCompact))) return 52 + sourceBonus;
  if (entry.norm.length >= 4 && (queryNorm.includes(entry.norm) || qCompact.includes(eCompact))) return 40 + sourceBonus;
  return 0;
}

export class WindowsAppResolver {
  constructor() {
    this.entries = [];
    this.hasStartApps = false;
    this.lastIndexedAt = 0;
    this.refreshPromise = null;
  }

  scanFilesystemFast() {
    if (process.platform !== 'win32') return [];
    const out = [];
    const appData = process.env.APPDATA || '';
    const programData = process.env.ProgramData || '';
    const localAppData = process.env.LOCALAPPDATA || '';

    if (appData) {
      walkShortcutsAndExes(
        path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
        3,
        new Set(['.lnk']),
        out,
      );
    }
    if (programData) {
      walkShortcutsAndExes(
        path.join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
        3,
        new Set(['.lnk']),
        out,
      );
    }
    if (localAppData) {
      walkShortcutsAndExes(path.join(localAppData, 'Programs'), 2, new Set(['.exe']), out);
    }
    return out;
  }

  async refresh(includeStartApps = true) {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = (async () => {
      const fast = this.scanFilesystemFast();
      const startApps = includeStartApps ? await loadStartApps() : [];
      const seen = new Set();
      const merged = [];
      for (const e of [...fast, ...startApps]) {
        const key = `${e.source}:${e.norm}:${e.target.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(e);
      }
      this.entries = merged;
      this.hasStartApps = startApps.length > 0;
      this.lastIndexedAt = Date.now();
      return { total: merged.length, startApps: startApps.length };
    })();
    try {
      return await this.refreshPromise;
    } finally {
      this.refreshPromise = null;
    }
  }

  async ensureIndexed() {
    if (this.entries.length === 0) {
      await this.refresh(true);
    }
  }

  async resolve(rawTarget, { forceRefresh = false } = {}) {
    const trimmed = String(rawTarget || '').trim();
    if (!trimmed) return null;

    if (isUrlOrProtocol(trimmed)) {
      return { target: trimmed, matchedName: trimmed, source: 'url', score: 100 };
    }
    if (isDirectExistingPath(trimmed)) {
      return { target: trimmed.replace(/^"(.*)"$/, '$1'), matchedName: path.basename(trimmed), source: 'path', score: 100 };
    }

    if (forceRefresh || this.entries.length === 0 || (process.platform === 'win32' && !this.hasStartApps)) {
      await this.refresh(true);
    }

    const qNorm = normalize(trimmed);
    const candidates = [qNorm];
    const aliases = APP_ALIASES.get(qNorm);
    if (aliases) {
      for (const a of aliases) {
        if (isUrlOrProtocol(a)) {
          return { target: a, matchedName: trimmed, source: 'alias-protocol', score: 95 };
        }
        candidates.push(normalize(a));
      }
    }

    let best = null;
    let bestScore = 0;
    const suggestions = [];

    for (const entry of this.entries) {
      let s = 0;
      for (const c of candidates) {
        const cs = scoreEntry(entry, c);
        if (cs > s) s = cs;
      }
      if (s > 0) {
        suggestions.push({ name: entry.name, source: entry.source, score: s });
      }
      if (s > bestScore) {
        bestScore = s;
        best = entry;
      }
    }

    // Require strong match to avoid accidentally launching random unrelated apps.
    if (best && bestScore >= 60) {
      return {
        target: best.target,
        matchedName: best.name,
        source: best.source,
        score: bestScore,
      };
    }

    const web = WEB_FALLBACKS.get(qNorm);
    if (web) {
      return {
        target: web,
        matchedName: trimmed,
        source: 'web-fallback',
        score: 70,
      };
    }

    suggestions.sort((a, b) => b.score - a.score);
    const uniqueSuggestions = [...new Set(suggestions.map((s) => s.name))].slice(0, 5);
    return {
      target: null,
      suggestions: uniqueSuggestions,
      score: bestScore,
    };
  }
}

export function findMatchingOpenWindow(windows, rawQuery) {
  if (!Array.isArray(windows) || !rawQuery) return null;
  const qNorm = normalize(rawQuery);
  if (qNorm.length < 2) return null;

  const queries = [qNorm, ...(APP_ALIASES.get(qNorm) || []).map(normalize)];
  for (const win of windows) {
    const titleNorm = normalize(win?.title || '');
    const procNorm = normalize(win?.process_name || win?.process || '');
    for (const q of queries) {
      if (!q) continue;
      const qCompact = q.replace(/\s+/g, '');
      const titleCompact = titleNorm.replace(/\s+/g, '');
      if (procNorm && (procNorm === q || procNorm.startsWith(q) || (procNorm.length >= 4 && qCompact.length >= 4 && qCompact.includes(procNorm)))) {
        return win;
      }
      if (q.length >= 3 && titleNorm && (titleNorm === q || titleNorm.includes(q) || titleCompact.includes(qCompact))) {
        return win;
      }
    }
  }
  return null;
}
