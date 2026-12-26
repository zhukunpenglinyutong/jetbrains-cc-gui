import type { ClaudeMessage, ClaudeRawMessage } from '../types';

/**
 * Normalize a raw message that may arrive as an object or as a JSON string.
 * Returns null when it is neither, or when the string does not parse to an object.
 */
export const parseRawMessage = (value: unknown): Record<string, unknown> | null => {
  if (!value || (typeof value !== 'object' && typeof value !== 'string')) return null;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }
  return value as Record<string, unknown>;
};

/**
 * Some history snapshots serialize the assistant envelope twice. Decode only
 * a recognized message shape so a literal text reply stays literal.
 */
export function assistantRaw(raw: ClaudeMessage['raw']): ClaudeMessage['raw'] {
  if (typeof raw !== 'string' || !raw.trimStart().startsWith('{')) return raw;
  const parsed = parseRawMessage(raw) as ClaudeRawMessage | null;
  if (!parsed) return raw;
  const content = parsed.message?.content ?? parsed.content;
  if (Array.isArray(content)) return parsed;
  if (typeof content === 'string' && (parsed.message || parsed.type === 'assistant')) return parsed;
  return raw;
}

interface UserIdentity {
  clientMessageId?: unknown;
  uuid?: unknown;
}

export function userIdentityPair(raw: UserIdentity | null): string | undefined {
  const { clientMessageId, uuid } = raw ?? {};
  return typeof clientMessageId === 'string' && clientMessageId && typeof uuid === 'string' && uuid
    ? JSON.stringify([clientMessageId, uuid]) : undefined;
}

/** A missing identity allows text fallback. A conflicting one rules it out. */
export const sameUserIdentity = (
  a: UserIdentity | null,
  b: UserIdentity | null,
): boolean | undefined => {
  let matches: boolean | undefined;
  for (const key of ['clientMessageId', 'uuid'] as const) {
    const left = a?.[key];
    const right = b?.[key];
    if (typeof left !== 'string' || !left || typeof right !== 'string' || !right) continue;
    if (left !== right) return false;
    matches = true;
  }
  return matches;
};
