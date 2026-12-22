import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_MEMORY_PATH = path.join(__dirname, 'memory.json');

const MAX_ENTRIES = 60;
const MAX_NOTE_LEN = 240;

export class AgentMemory {
  constructor(filePath = DEFAULT_MEMORY_PATH) {
    this.filePath = filePath;
    this.entries = {};
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.entries = {};
        return;
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this.entries = parsed;
      } else {
        this.entries = {};
      }
    } catch {
      this.entries = {};
    }
  }

  persist() {
    try {
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.entries, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      console.error('[memory] Failed persisting memory.json:', err?.message || err);
    }
  }

  normalizeKey(key) {
    return String(key || '')
      .toLowerCase()
      .replace(/[^a-z0-9._\-\s]/g, '')
      .replace(/\s+/g, '_')
      .slice(0, 64)
      .trim();
  }

  save(key, note, category = 'pattern') {
    const normKey = this.normalizeKey(key);
    const cleanNote = String(note || '').trim().slice(0, MAX_NOTE_LEN);
    if (!normKey || !cleanNote) {
      return { ok: false, error: 'Both key and note are required.' };
    }
    const cleanCat = ['preference', 'browser', 'shortcut', 'url', 'pattern'].includes(category)
      ? category
      : 'pattern';

    // Evict oldest entry if at capacity
    const keys = Object.keys(this.entries);
    if (!Object.hasOwn(this.entries, normKey) && keys.length >= MAX_ENTRIES) {
      keys.sort((a, b) => (this.entries[a].updatedAt || '').localeCompare(this.entries[b].updatedAt || ''));
      delete this.entries[keys[0]];
    }

    this.entries[normKey] = {
      key: normKey,
      note: cleanNote,
      category: cleanCat,
      updatedAt: new Date().toISOString(),
    };
    this.persist();
    return { ok: true, saved: this.entries[normKey] };
  }

  remove(key) {
    const normKey = this.normalizeKey(key);
    if (!normKey || !Object.hasOwn(this.entries, normKey)) {
      return { ok: false, error: `No memory found for key "${normKey || key}".` };
    }
    delete this.entries[normKey];
    this.persist();
    return { ok: true, deleted: normKey };
  }

  list() {
    return Object.values(this.entries).sort((a, b) =>
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')),
    );
  }

  formatForPrompt(maxItems = 25) {
    const items = this.list().slice(0, maxItems);
    if (items.length === 0) return '';
    const lines = items.map((item) => `- [${item.category}] ${item.key}: ${item.note}`);
    return `\n\nLearned user patterns & preferences (from previous sessions):\n${lines.join('\n')}`;
  }
}

export const MEMORY_TOOL_DECLARATIONS = [
  {
    name: 'memory_save',
    description:
      'Persist a concise reusable workflow pattern, user preference, app URL, or shortcut discovered during this session so future sessions remember it automatically (e.g. which browser to keep using, a web app URL, or a keyboard shortcut that worked). Never store passwords, API keys, tokens, or private message contents.',
    parameters: {
      type: 'OBJECT',
      properties: {
        key: { type: 'STRING', description: 'Short snake_case identifier, e.g. active_browser_pref or app_url_example' },
        note: { type: 'STRING', description: 'Short, reusable rule or fact (max 240 chars)' },
        category: {
          type: 'STRING',
          description: 'Category of the pattern',
          enum: ['preference', 'browser', 'shortcut', 'url', 'pattern'],
        },
      },
      required: ['key', 'note'],
    },
  },
  {
    name: 'memory_delete',
    description: 'Delete an outdated or incorrect saved pattern from long-term memory.',
    parameters: {
      type: 'OBJECT',
      properties: {
        key: { type: 'STRING', description: 'The key of the memory entry to remove' },
      },
      required: ['key'],
    },
  },
  {
    name: 'memory_list',
    description: 'List all saved workflow patterns and user preferences in long-term memory.',
    parameters: {
      type: 'OBJECT',
      properties: {},
    },
  },
];
