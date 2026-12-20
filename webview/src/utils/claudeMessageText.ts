import { resolveFileTarget } from '../components/ChatInputBox/utils/fileReferences';
import { expandQuoteTokens } from '../components/ChatInputBox/utils/quoteRegistry';
import { encodeReviewMessage, parseReviewMessage, REVIEW_OPEN } from './markdownReviewMessage';
import { REVIEW_MESSAGE_MAX_CHARS } from './markdownReviewLimits';

/** Older rows have no chip positions. Ignore unverified targets, prose and expanded quotes. */
export function resolveLegacyFiles(input: string, references: Record<string, string>): string {
  const paths = Object.keys(references);
  if (!paths.length || !input.includes('@')) return input;
  const parts: string[] = [];
  let cursor = 0;
  // Inline quotes may begin midway through a line. Their remaining lines also start with "> ".
  for (const { index: at, 0: token } of input.matchAll(/>[ \t][^\r\n]*|@/g)) {
    if (token !== '@' || at < cursor || (at > 0 && !/\s/.test(input[at - 1]))) continue;
    const matches = paths.filter(path => path && input.startsWith(path, at + 1)
      && (at + 1 + path.length === input.length || /\s/.test(input[at + 1 + path.length])));
    if (matches.length !== 1) continue;
    const display = matches[0];
    parts.push(input.slice(cursor, at + 1), resolveFileTarget(display, references[display]));
    cursor = at + 1 + display.length;
  }
  return cursor ? parts.join('') + input.slice(cursor) : input;
}

export function messageText(content: string, references?: Record<string, string>): string {
  const review = parseReviewMessage(content);
  const input = review ? review.userText : content;
  const expanded = expandQuoteTokens(references ? resolveLegacyFiles(input, references) : input);
  return review ? encodeReviewMessage(review.batches, expanded.trim()) : expanded.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
}

export function isOversizedReview(text: string): boolean {
  return text.length > REVIEW_MESSAGE_MAX_CHARS && text.startsWith(REVIEW_OPEN);
}
