import type { Attachment } from '../types';

/** Check before clearing the draft and again for restored queue rows. */
export function unsupportedCodexAttachment(files?: Attachment[]): Attachment | undefined {
  return files?.find(file => !file.mediaType?.startsWith('image/') || !file.data?.trim());
}
