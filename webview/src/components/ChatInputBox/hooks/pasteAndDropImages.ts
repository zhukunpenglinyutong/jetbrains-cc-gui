import type { Attachment } from '../types.js';
import { generateId } from '../utils/generateId.js';
import type { ImagePasteSource } from '../utils/imagePasteDedupe.js';

export type QueuePastedImage = (
  prepare: () => Promise<Attachment | null>,
  source: ImagePasteSource | null,
  gestureId?: string,
) => void;

function imageExtension(mediaType: string, name: string): string {
  if (mediaType && mediaType.includes('/')) {
    return mediaType.split('/')[1];
  }
  const match = name.match(/\.([a-zA-Z0-9]+)$/);
  return match ? match[1] : 'png';
}

/** Clipboard images get generated names. A drop keeps its original file name when available. */
function readImageAttachment(file: File, clipboardItem?: DataTransferItem): Promise<Attachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('Image read failed'));
    reader.onabort = () => reject(new Error('Image read aborted'));
    reader.onload = () => {
      const base64 = (reader.result as string).split(',')[1];
      const mediaType = file.type || clipboardItem?.type || 'image/png';
      const ext = imageExtension(clipboardItem ? mediaType : file.type, file.name || '');
      resolve({
        id: generateId(),
        fileName: clipboardItem
          ? `pasted-image-${Date.now()}.${ext}`
          : file.name || `dropped-image-${Date.now()}.${ext}`,
        mediaType,
        data: base64,
      });
    };
    reader.readAsDataURL(file);
  });
}

export function firstClipboardImage(items: DataTransferItemList): DataTransferItem | undefined {
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    // Only process real image types (type starts with image/)
    if (item.type.startsWith('image/')) return item;
  }
}

export function queueClipboardImage(
  item: DataTransferItem | undefined,
  queuePastedImage: QueuePastedImage,
  requestNativeImage: () => void,
) {
  const file = item?.getAsFile();
  if (file) {
    queuePastedImage(() => readImageAttachment(file, item), 'dom-paste');
    return;
  }

  // JCEF may intercept the entire event or expose an image item without a
  // readable file. Let the native side materialize it instead of swallowing
  // the paste. Java settles the request itself when nothing is there.
  requestNativeImage();
}

export function queueDroppedImages(files: FileList, queuePastedImage: QueuePastedImage): boolean {
  let hasImageFile = false;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (!file.type.startsWith('image/')) continue;
    hasImageFile = true;
    // Deliberate drops share lifecycle protection, but never clipboard replay suppression.
    queuePastedImage(() => readImageAttachment(file), null);
  }
  return hasImageFile;
}
