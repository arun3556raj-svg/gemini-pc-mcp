import { Behavior } from '@google/genai';

/**
 * Lean 7-tool schema surface inspired by opensky (1 batched desktop tool) and freefall (6 tools).
 * Cuts per-turn schema token overhead ~4x, eliminates out-of-order parallel click/type/enter calls,
 * and uses normalized 0-1000 coordinates so resolution scaling bugs (e.g. clicking x=1785 on 1280px)
 * cannot happen. All 30 underlying gemini-pc-mcp tools remain reachable via tool_raw.
 */
export const LEAN_TOOLS = [
  {
    name: 'desktop',
    description:
      'Execute an ordered sequence of PC desktop actions atomically in ONE call. Always use this for click -> type -> enter, window switching, opening apps/URLs, scrolling, or shortcuts so steps never run out of order. Coordinates x and y are NORMALIZED 0..1000 (0,0 = top-left, 1000,1000 = bottom-right, 500,500 = center).',
    parameters: {
      type: 'OBJECT',
      properties: {
        steps: {
          type: 'ARRAY',
          description: 'Ordered list of actions (max 15). Runs strictly sequentially.',
          items: {
            type: 'OBJECT',
            properties: {
              action: {
                type: 'STRING',
                enum: [
                  'click',
                  'double_click',
                  'right_click',
                  'ui_click',
                  'type',
                  'key',
                  'hotkey',
                  'scroll',
                  'wait',
                  'app',
                  'window_focus',
                  'window_maximize',
                  'window_minimize',
                  'window_close',
                ],
              },
              x: { type: 'NUMBER', description: 'Normalized X (0..1000)' },
              y: { type: 'NUMBER', description: 'Normalized Y (0..1000)' },
              target: { type: 'STRING', description: 'Element name (for ui_click), app name/URL (for app), or window title substring (for window_*)' },
              text: { type: 'STRING', description: 'Text to type (for action="type")' },
              key: { type: 'STRING', description: 'Single key name, e.g. enter, tab, escape, backspace, up, down' },
              keys: { type: 'ARRAY', items: { type: 'STRING' }, description: 'Hotkey list, e.g. ["ctrl","l"] or ["ctrl","t"]' },
              delta: { type: 'NUMBER', description: 'Scroll amount (negative = down, positive = up)' },
              ms: { type: 'NUMBER', description: 'Wait duration in milliseconds' },
              handle: { type: 'NUMBER', description: 'Optional exact window_handle' },
            },
            required: ['action'],
          },
        },
        capture_after: {
          type: 'BOOLEAN',
          description: 'Attach a fresh screenshot after running steps (default true)',
        },
      },
      required: ['steps'],
    },
  },
  {
    name: 'observe',
    description:
      'Inspect the PC without changing anything. Use "screen" to see the display, "windows" for open window handles/titles, "ui" for accessibility elements, or "all" for windows + screen.',
    parameters: {
      type: 'OBJECT',
      properties: {
        mode: { type: 'STRING', enum: ['screen', 'windows', 'ui', 'all'] },
        window_handle: { type: 'NUMBER', description: 'Optional window handle to inspect or capture' },
        query: { type: 'STRING', description: 'Optional filter for mode="ui"' },
        ocr: { type: 'BOOLEAN', description: 'Include OCR text with screen capture' },
      },
      required: ['mode'],
    },
  },
  {
    name: 'shell',
    behavior: Behavior.NON_BLOCKING,
    description: 'Run a PowerShell command on Windows (automatically prompts user for confirmation).',
    parameters: {
      type: 'OBJECT',
      properties: {
        command: { type: 'STRING', description: 'PowerShell command to execute' },
        cwd: { type: 'STRING', description: 'Optional working directory' },
        timeout_sec: { type: 'NUMBER', description: 'Optional timeout in seconds' },
      },
      required: ['command'],
    },
  },
  {
    name: 'files',
    behavior: Behavior.NON_BLOCKING,
    description: 'Read, write, edit, list, search, or manage files (deletes require user confirmation).',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: { type: 'STRING', enum: ['read', 'write', 'edit', 'list', 'search', 'delete', 'move', 'copy', 'mkdir'] },
        path: { type: 'STRING', description: 'File or folder path' },
        content: { type: 'STRING', description: 'Content for write' },
        old_text: { type: 'STRING', description: 'Exact text to replace for edit' },
        new_text: { type: 'STRING', description: 'Replacement text for edit' },
        pattern: { type: 'STRING', description: 'Glob/regex pattern for search' },
        dest: { type: 'STRING', description: 'Destination path for move/copy' },
      },
      required: ['action', 'path'],
    },
  },
  {
    name: 'system',
    behavior: Behavior.NON_BLOCKING,
    description:
      'System info, process list/kill (kill requires confirmation), clipboard, desktop notification, media/volume, or power (power requires confirmation).',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          enum: ['info', 'processes', 'kill', 'clipboard_get', 'clipboard_set', 'notify', 'media', 'power'],
        },
        value: { type: 'STRING', description: 'Text for clipboard_set/notify, command for media/power, or process name for kill' },
        pid: { type: 'NUMBER', description: 'Process ID for kill' },
      },
      required: ['action'],
    },
  },
  {
    name: 'memory',
    behavior: Behavior.NON_BLOCKING,
    description:
      'Save, list, or delete reusable workflow patterns, preferred browsers, web app URLs, or shortcuts in long-term memory (memory.json). Never save passwords, API keys, or private messages.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: { type: 'STRING', enum: ['save', 'list', 'delete'] },
        key: { type: 'STRING', description: 'Short snake_case key' },
        note: { type: 'STRING', description: 'Short reusable rule or fact (max 240 chars)' },
        category: { type: 'STRING', enum: ['preference', 'browser', 'shortcut', 'url', 'pattern'] },
      },
      required: ['action'],
    },
  },
  {
    name: 'tool_raw',
    behavior: Behavior.NON_BLOCKING,
    description: 'Advanced escape hatch to call any underlying gemini-pc-mcp tool directly by exact name.',
    parameters: {
      type: 'OBJECT',
      properties: {
        name: { type: 'STRING', description: 'Exact MCP tool name' },
        args_json: { type: 'STRING', description: 'JSON string of arguments for that tool' },
      },
      required: ['name'],
    },
  },
];

/**
 * Convert normalized 0..1000 coordinates to actual desktop screen pixels.
 * If model mistakenly sends raw pixels (>1000), clamp safely within display bounds.
 */
export function mapNormalizedCoord(x, y, displayBounds) {
  const originX = Number(displayBounds?.x ?? 0);
  const originY = Number(displayBounds?.y ?? 0);
  const width = Math.max(1, Number(displayBounds?.width ?? 1920));
  const height = Math.max(1, Number(displayBounds?.height ?? 1080));

  const nx = Number(x);
  const ny = Number(y);
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null;

  let px;
  let py;
  if (nx >= 0 && nx <= 1000 && ny >= 0 && ny <= 1000) {
    px = Math.round(originX + (nx / 1000) * width);
    py = Math.round(originY + (ny / 1000) * height);
  } else {
    // Fallback if model accidentally emitted raw pixels (>1000)
    px = Math.round(Math.max(originX, Math.min(originX + width - 1, nx)));
    py = Math.round(Math.max(originY, Math.min(originY + height - 1, ny)));
  }
  return { x: px, y: py };
}

/**
 * Zero-LLM instant commands (~1ms) for common deterministic voice/text actions.
 * Returns a desktop step list if matched, otherwise null.
 */
export function matchInstantCommand(text) {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[.!?,]+$/g, '')
    .trim();
  const map = {
    'scroll down': [{ action: 'scroll', x: 500, y: 500, delta: -6 }],
    'scroll up': [{ action: 'scroll', x: 500, y: 500, delta: 6 }],
    'page down': [{ action: 'key', key: 'pagedown' }],
    'page up': [{ action: 'key', key: 'pageup' }],
    'go back': [{ action: 'hotkey', keys: ['alt', 'left'] }],
    'go forward': [{ action: 'hotkey', keys: ['alt', 'right'] }],
    'new tab': [{ action: 'hotkey', keys: ['ctrl', 't'] }],
    'close tab': [{ action: 'hotkey', keys: ['ctrl', 'w'] }],
    'refresh page': [{ action: 'hotkey', keys: ['ctrl', 'r'] }],
    'reload': [{ action: 'hotkey', keys: ['ctrl', 'r'] }],
    'show desktop': [{ action: 'hotkey', keys: ['win', 'd'] }],
  };
  return map[clean] || null;
}
