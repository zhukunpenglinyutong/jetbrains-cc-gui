const MAX_TOOL_RESULT_CONTENT_CHARS = 20000;
const ERROR_CONTENT_PREFIXES = ['API Error', 'API error', 'Error:', 'Error '];

export { MAX_TOOL_RESULT_CONTENT_CHARS, ERROR_CONTENT_PREFIXES };

export function truncateString(str, maxLen = 1000) {
  if (!str || str.length <= maxLen) return str;
  return str.substring(0, maxLen) + `... [truncated, total ${str.length} chars]`;
}

export const MAX_SEND_ERROR_LENGTH = 2500;
const STDERR_TRUNCATED_MARKER = '[earlier stderr truncated]\n';

/**
 * Puts the CLI's stderr in front of an error message. Diagnostic cards match on
 * the message, so when both do not fit in MAX_SEND_ERROR_LENGTH only the stderr
 * gives way, keeping its most recent output. Callers keep the full stderr in
 * details.sdkError.
 */
export function prependSdkStderr(message, stderrText) {
  const format = (text) => `SDK-STDERR:\n\`\`\`\n${text}\n\`\`\`\n\n${message}`;
  const overflow = format(stderrText).length - MAX_SEND_ERROR_LENGTH;
  if (overflow <= 0) return format(stderrText);
  const keep = stderrText.length - overflow - STDERR_TRUNCATED_MARKER.length;
  return keep > 0 ? format(STDERR_TRUNCATED_MARKER + stderrText.slice(-keep)) : message;
}

// Patterns covering common credential shapes that can leak through SDK
// stderr / stack traces. Each entry pairs a regex with its replacement string.
// Patterns that need to preserve a leading label (Bearer, Authorization:, etc.)
// use a $1 capture-group reference; bare token patterns substitute the entire
// match. NOTE: ordering matters — longest-prefix variants (sk-ant-, sk-proj-)
// come before the generic sk-/pk-/rk- catch-all so the label is preserved.
const SECRET_PATTERNS = [
  // Anthropic / OpenAI / similar
  { re: /\bsk-ant-[A-Za-z0-9_-]{16,}/g, replacement: 'sk-ant-***REDACTED***' },
  { re: /\bsk-proj-[A-Za-z0-9_-]{16,}/g, replacement: 'sk-proj-***REDACTED***' },
  { re: /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, replacement: '***REDACTED***' },
  // GitHub tokens
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, replacement: '***REDACTED***' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, replacement: 'github_pat_***REDACTED***' },
  // Authorization / Bearer / x-api-key / api_key headers (preserve the label)
  { re: /(Bearer\s+)[A-Za-z0-9._\-+/=]{16,}/gi, replacement: '$1***REDACTED***' },
  { re: /(Authorization\s*[:=]\s*)[^\s"'\n,;]{16,}/gi, replacement: '$1***REDACTED***' },
  { re: /(x-api-key\s*[:=]\s*)[^\s"'\n,;]{16,}/gi, replacement: '$1***REDACTED***' },
  { re: /(api[_-]?key\s*[:=]\s*["']?)[^"'\s\n,;]{16,}/gi, replacement: '$1***REDACTED***' },
];

export function redactSecrets(value) {
  if (value == null) return value;
  let text = typeof value === 'string' ? value : String(value);
  for (const { re, replacement } of SECRET_PATTERNS) {
    text = text.replace(re, replacement);
  }
  return text;
}

export function truncateErrorContent(content, maxLen = 1000) {
  if (!content || content.length <= maxLen) return content;
  const isError = ERROR_CONTENT_PREFIXES.some(prefix => content.startsWith(prefix));
  if (!isError) return content;
  return content.substring(0, maxLen) + `... [truncated, total ${content.length} chars]`;
}

// Match MessageJsonConverter.truncateString so history restores the same text.
function truncateToolText(text) {
  const marker = '\n...\n(truncated, original length: ' + text.length + ' chars)\n...\n';
  const available = MAX_TOOL_RESULT_CONTENT_CHARS - marker.length;
  const head = Math.floor(available * 2 / 3);
  return text.slice(0, head) + marker + text.slice(head - available);
}

export function truncateToolResultBlock(block) {
  const content = block?.content;
  if (typeof content === 'string' && content.length > MAX_TOOL_RESULT_CONTENT_CHARS) {
    return { ...block, content: truncateToolText(content) };
  }
  if (Array.isArray(content)) {
    let changed = false;
    const truncated = content.map(item => {
      if (item?.type === 'text' && typeof item.text === 'string' && item.text.length > MAX_TOOL_RESULT_CONTENT_CHARS) {
        changed = true;
        return { ...item, text: truncateToolText(item.text) };
      }
      return item;
    });
    if (changed) return { ...block, content: truncated };
  }
  return block;
}

/** Keep the sole tool-result delivery in [MESSAGE] so Java retains metadata without appending duplicate rows. */
export function truncateToolResultMessage(msg) {
  if (msg.type !== 'user') return msg;
  const content = msg.message?.content ?? msg.content;
  if (!Array.isArray(content)) return msg;
  const truncated = content.map(block => block?.type === 'tool_result' ? truncateToolResultBlock(block) : block);
  if (truncated.every((block, index) => block === content[index])) return msg;
  return Array.isArray(msg.message?.content)
    ? { ...msg, message: { ...msg.message, content: truncated } }
    : { ...msg, content: truncated };
}
