import { useTranslation } from 'react-i18next';
import logo from '../../../../../src/main/resources/icons/logo-16@2x.png?inline';
import type { SceneProps } from './ChatDemo';
import { Chat, Icon, Line, MockWindow } from './MockWindow';

const bars = [7, 13, 23, 18, 9, 16, 24, 15, 6, 10, 15, 8, 5];

export function AlertDemo({ id, on }: SceneProps) {
  const { t } = useTranslation('translation', { keyPrefix: 'preview' });
  const ask = id === 'ask' || id === 'askSound';
  const event = t(ask ? 'asked' : 'finished');
  if (id === 'focus' || id === 'quiet') {
    const action = t(id === 'focus' ? 'popup' : 'play');
    return <MockWindow title={t('done.event')} icon="laptop" variant="sp-inset">
      <Line icon="square-terminal" detail={on ? t('none') : action}>{t('inside')}</Line>
      <Line icon="panels-top-left" detail={action} highlight>{t('outside')}</Line>
    </MockWindow>;
  }
  if (id === 'askSound' || id === 'doneSound') {
    return <MockWindow title={event} icon={ask ? 'message-circle-question' : 'circle-check'}>
      <div className="sp-flex">
        <Icon name={on ? 'volume-2' : 'volume-x'} />
        <div className="sp-wave">{bars.map((height, i) => (
          <i key={i} style={{ height: on ? height : 3, '--start': i * 27 + 'ms',
            animationPlayState: on ? 'running' : 'paused' } as React.CSSProperties} />
        ))}</div>
        <small>{t(on ? 'play' : 'silent')}</small>
      </div>
    </MockWindow>;
  }
  return <>
    <Chat>{t(ask ? 'testAsk' : 'testDone')}</Chat>
    {on ? <div className="sp-window sp-inside sp-arrive sp-delay">
      <div className="sp-flex"><img src={logo} alt="" width={24} height={24} />
        <strong>CC GUI</strong><small>{t('now')}</small></div>
      <p>{event}</p>
    </div> : <Line icon="bell">{t('noAlerts')}</Line>}
  </>;
}
