import { normalizeAbsoluteFilePath } from '../components/ChatInputBox/utils/fileReferences';
import { expandQuoteTokens } from '../components/ChatInputBox/utils/quoteRegistry';
import { encodeReviewMessage, parseReviewMessage } from './markdownReviewMessage';

// Older queue entries may carry only a display-name map. Leave ambiguous text untouched.
export function messageText(content: string, references?: Record<string, string>): string {
  const review = parseReviewMessage(content);
  let input = review ? review.userText : content;
  if (references && input.includes('@')) {
    const paths = Object.keys(references).sort((a, b) => b.length - a.length);
    const parts: string[] = [];
    let cursor = 0;
    for (let at = input.indexOf('@'); at !== -1; at = input.indexOf('@', at + 1)) {
      if (at > 0 && !/\s/.test(input[at - 1])) continue;
      const matches = paths.filter(path => path && input.startsWith(path, at + 1)
        && (at + 1 + path.length === input.length || /\s/.test(input[at + 1 + path.length])));
      if (matches.length !== 1) continue;
      const display = matches[0];
      const absolute = normalizeAbsoluteFilePath(references[display]);
      if (absolute && !normalizeAbsoluteFilePath(display)) {
        const lines = display.match(/#L\d+(?:-L?\d+)?$/)?.[0] ?? '';
        parts.push(input.slice(cursor, at + 1), absolute);
        if (lines && !absolute.endsWith(lines)) parts.push(lines);
        cursor = at + 1 + display.length;
      }
      at += display.length;
    }
    if (cursor) input = parts.join('') + input.slice(cursor);
  }
  const expanded = expandQuoteTokens(input);
  return review ? encodeReviewMessage(review.batches, expanded) : expanded.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
}
