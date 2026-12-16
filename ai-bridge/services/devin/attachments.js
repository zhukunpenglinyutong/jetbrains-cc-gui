// Shared by the composer (before clearing a draft) and the bridge (before
// starting ACP). Keep this module free of Node and DOM dependencies.
const MAX_BYTES = 10 * 1024 * 1024;
const signatures = {
  'image/png': bytes => bytes.startsWith('\x89PNG\r\n\x1a\n'),
  'image/jpeg': bytes => bytes.startsWith('\xff\xd8\xff'),
  'image/gif': bytes => bytes.startsWith('GIF87a') || bytes.startsWith('GIF89a'),
  'image/webp': bytes => bytes.startsWith('RIFF') && bytes.slice(8, 12) === 'WEBP',
};

/** @returns {{type: 'image', mimeType: string, data: string} | null} */
export function devinImageBlock(attachment) {
  const { mediaType, data } = attachment ?? {};
  if (typeof data !== 'string' || typeof mediaType !== 'string') return null;
  const mimeType = mediaType.toLowerCase().replace(/^image\/jpg$/, 'image/jpeg');
  if (!Object.hasOwn(signatures, mimeType)) return null;
  const prefix = `data:${mediaType};base64,`;
  const base64 = data.startsWith(prefix) ? data.slice(prefix.length) : data;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  if (base64.length % 4 !== 0 || base64.length * 3 / 4 - padding > MAX_BYTES
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  if (!signatures[mimeType](atob(base64.slice(0, 16)))) return null;
  return { type: 'image', mimeType, data: base64 };
}

/** @param {Array<{fileName: string}>} attachments */
export function rejectedDevinAttachments(attachments) {
  return attachments.filter(item => !devinImageBlock(item)).map(item => item?.fileName || 'attachment').join(', ');
}
