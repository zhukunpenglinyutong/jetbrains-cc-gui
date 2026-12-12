import { useTranslation } from 'react-i18next';
import type { ToolResultImage } from '../../utils/toolResultImages';
import { ImageBlock } from '../MessageItem/blocks/ImageBlock';

export function ToolResultThumbnail({ image }: { image: ToolResultImage }) {
  const { t } = useTranslation();
  return (
    <ImageBlock
      block={{ type: 'image', src: image.src, alt: image.mediaType ?? 'image' }}
      messageType="assistant"
      t={t}
    />
  );
}
