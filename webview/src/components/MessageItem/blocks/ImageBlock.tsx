import type { TFunction } from 'i18next';
import type { ClaudeContentBlock } from '../../../types';
import { useEffect, useRef, useState } from 'react';
import { ImagePreviewOverlay } from '../../ImagePreviewOverlay';

interface ImageBlockProps {
  block: Extract<ClaudeContentBlock, { type: 'image' }>;
  messageType: string;
  t: TFunction;
  onError?: () => void;
}

export function ImageBlock({ block, messageType, t, onError }: ImageBlockProps) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!block.src?.trim()) setPreviewOpen(false);
  }, [block.src]);

  if (!block.src?.trim()) return null;

  return (
    <>
      <button
        ref={button}
        type="button"
        className={`message-image-block ${messageType === 'user' ? 'user-image' : ''}`}
        onClick={() => setPreviewOpen(true)}
        aria-label={t('chat.clickToPreview')}
        title={t('chat.clickToPreview')}
      >
        <img src={block.src} alt={block.alt || t('chat.userUploadedImage')} loading="lazy" onError={onError} />
      </button>
      {previewOpen && (
        <ImagePreviewOverlay
          src={block.src}
          alt={block.alt || t('chat.imagePreview')}
          dialogTitle={t('chat.imagePreview')}
          closeTitle={t('common.close')}
          triggerRef={button}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </>
  );
}
