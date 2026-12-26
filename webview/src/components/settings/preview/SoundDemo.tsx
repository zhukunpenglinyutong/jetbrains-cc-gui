import ListboxSelect from '../shared/ListboxSelect';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from './MockWindow';
import defaultSound from '../../../../../src/main/resources/sounds/task-complete.wav?inline';
import chime from '../../../../../src/main/resources/sounds/chime.wav?inline';
import bell from '../../../../../src/main/resources/sounds/bell.wav?inline';
import ding from '../../../../../src/main/resources/sounds/ding.wav?inline';
import success from '../../../../../src/main/resources/sounds/success.wav?inline';

const samples = { Default: defaultSound, Chime: chime, Bell: bell, Ding: ding, Success: success };

export default function SoundDemo() {
  const { t } = useTranslation();
  const audio = useRef<HTMLAudioElement | null>(null);
  const [sample, setSample] = useState<keyof typeof samples>('Default');
  const [failed, setFailed] = useState(false);
  useEffect(() => () => { audio.current?.pause(); audio.current = null; }, [sample]);

  function listen() {
    audio.current?.pause();
    const player = new Audio(samples[sample]);
    audio.current = player;
    player.volume = 0.42;
    setFailed(false);
    void player.play().catch(() => {
      if (audio.current === player) setFailed(true);
    });
  }

  return <div className="sp-sound">
    <ListboxSelect ariaLabel={t('settings.basic.soundNotification.selectSound')} value={sample} placement="up"
      options={Object.keys(samples).map(value => ({ value, label: t('settings.basic.soundNotification.sound' + value) }))}
      onChange={value => { setSample(value as keyof typeof samples); setFailed(false); }} />
    <button type="button" className="sp-outline" onClick={listen}><Icon name="volume-2" />{t('preview.listen')}</button>
    {failed && <small role="alert">{t('preview.soundError')}</small>}
  </div>;
}
