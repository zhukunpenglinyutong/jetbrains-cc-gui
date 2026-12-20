import type { ClaudeMessage } from '../types';

/** Immutable rows let us check a tail revision without reading historical content. */
export function hasSameMessagePrefix(previous: ClaudeMessage[], next: ClaudeMessage[]): boolean {
  if (!next.length || previous.length !== next.length) return false;
  const last = next.length - 1;
  for (let i = 0; i < last; i++) {
    // Transcript projections can index replacements by message identity.
    if (previous[i] !== next[i] || next[i] === next[last]) return false;
  }
  return true;
}
