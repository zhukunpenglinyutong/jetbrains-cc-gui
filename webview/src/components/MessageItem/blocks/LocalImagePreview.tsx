import { useEffect, useState } from 'react';
import type { TFunction } from 'i18next';
import { requestLocalImage } from '../../../utils/requestLocalImage';
import { ImageBlock } from './ImageBlock';

export function LocalImagePreview({ path, title, t }: { path: string; title: string; t: TFunction }) {
  const [src, setSrc] = useState<string | null>();

  useEffect(() => requestLocalImage(path, setSrc), [path]);

  if (src === undefined) return <div role="status">{t('common.loading')}</div>;
  if (!src) return <div role="status">{t('tools.activity.imageUnavailable')}</div>;
  return <ImageBlock block={{ type: 'image', src, alt: title }} messageType="assistant" t={t}
    onError={() => setSrc(null)} />;
}
