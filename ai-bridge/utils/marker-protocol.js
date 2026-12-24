import { randomUUID } from 'node:crypto';

/**
 * Shared bridge marker protocol used by CLI providers (Grok / Kimi / OpenCode).
 * Java MarkerCliBridge parses these lines into MessageCallback events.
 */

export function emitJsonStringMarker(tag, text) {
  process.stdout.write(`${tag} ${JSON.stringify(text)}\n`);
}

export function emitSendError(message, label = 'CLI') {
  console.log(`[SEND_ERROR] ${JSON.stringify({ error: String(message || `Unknown ${label} error`) })}`);
}

export function emitSessionId(sessionId) {
  if (isNonEmptySessionId(sessionId)) {
    console.log(`[SESSION_ID] ${sessionId.trim()}`);
  }
}

export function emitUsage(usage) {
  if (usage && typeof usage === 'object') {
    console.log(`[USAGE] ${JSON.stringify(usage)}`);
  }
}

export function emitMessageMarker(messageObject) {
  console.log(`[MESSAGE] ${JSON.stringify(messageObject)}`);
}

export function beginStream() {
  console.log('[MESSAGE_START]');
  console.log('[STREAM_START]');
}

export function endStream() {
  console.log('[STREAM_END]');
  console.log('[MESSAGE_END]');
}

export function anonymousToolId() {
  return 'tool-' + randomUUID();
}

// Keep missing IDs local to one stream. Never guess between parallel calls.
export function createToolIds() {
  const pending = new Map();
  return {
    start(id, name) {
      if (typeof id === 'string' && id.trim()) return id;
      const generated = anonymousToolId();
      pending.set(generated, name);
      return generated;
    },
    finish(id, name) {
      if (typeof id === 'string' && id.trim()) return id;
      const matches = [...pending].filter(([, tool]) => !name || !tool || tool === name);
      if (matches.length !== 1) return undefined;
      pending.delete(matches[0][0]);
      return matches[0][0];
    },
  };
}

/**
 * Emit Claude-compatible tool_use / tool_result MESSAGE markers.
 */
export function emitToolUseMessage({ id, name, input }) {
  emitMessageMarker({
    type: 'assistant',
    // A repeated ID updates this tool's input without replaying the surrounding prose.
    partial: true,
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: id || anonymousToolId(),
          name: name || 'tool',
          input: input && typeof input === 'object' ? input : {},
        },
      ],
    },
  });
}

export function emitToolResultMessage({ toolUseId, content, isError = false }) {
  const text = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  emitMessageMarker({
    type: 'user',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolUseId || 'unmatched-' + randomUUID(),
          is_error: Boolean(isError),
          content: text,
        },
      ],
    },
  });
}

// Leading "@" is guarded the same way as leading "-": pi/omp (parseArgs in
// cli/args.ts) classify ANY argv token starting with "@" as a file argument
// (fileArgs -> processFileArguments -> "Error: File not found" + exit 1).
// A leading space keeps the token in `messages` while the mention still
// parses (omp's mention regex allows whitespace before "@").
export function safePromptArg(text) {
  if (typeof text === 'string' && (text.startsWith('-') || text.startsWith('@'))) {
    return ` ${text}`;
  }
  return text ?? '';
}

export function isNonEmptySessionId(value) {
  if (typeof value !== 'string' || /[\r\n]/.test(value)) return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.' || trimmed.includes('..')) return false;
  if (trimmed.includes('/') || trimmed.includes('\\')) return false;
  return true;
}
