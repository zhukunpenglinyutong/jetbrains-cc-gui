import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Chat, Editor, Icon, Line, MockWindow } from './MockWindow';
import type { PreviewId } from './catalog';

export interface SceneProps {
  id: PreviewId;
  on: boolean;
}

function Reply({ on }: { on: boolean }) {
  const { t } = useTranslation();
  const text = t('preview.answer');
  return <Chat>
    <div className="sp-msg">{t('preview.question')}</div>
    <div className="sp-change">
      <span className={on ? 'sp-wait' : 'sp-wait sp-slow'} aria-hidden>{t('preview.generating')}</span>
      {on ? <span aria-label={text}>{Array.from(text).map((letter, index) => (
        <span aria-hidden key={index} className="sp-letter"
          style={{ '--start': 240 + 1600 * index / text.length + 'ms' } as React.CSSProperties}>{letter}</span>
      ))}</span> : <span className="sp-arrive sp-slow">{text}</span>}
    </div>
  </Chat>;
}

function Suggestion({ on }: { on: boolean }) {
  const { t } = useTranslation();
  const prefix = t('preview.prefix');
  const [value, setValue] = useState(prefix);
  const show = on && value === prefix;
  return <Chat>
    <label>{t('preview.input')}
      <span className="sp-suggest">
        <input value={value} style={{ width: Math.max(2, Array.from(value).length) + 'em' }}
          onChange={event => setValue(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Tab' && !event.shiftKey && show) {
              event.preventDefault();
              setValue(prefix + t('preview.suffix'));
            }
          }} />
        {show && <span className="sp-arrive">{t('preview.suffix')} <kbd>Tab</kbd></span>}
      </span>
    </label>
  </Chat>;
}

export function CommitDemo({ on, draft, change, generated }: {
  on: boolean; draft: string; change: (text: string) => void; generated: () => void;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLTextAreaElement>(null);
  return <MockWindow icon="git-commit" title={<>{t('preview.changes')}
    <small><Icon name="git-branch" size={13} />feature/login</small></>} variant="sp-commit">
    <Line icon="file-code" detail={t('preview.modified')}>SessionManager.kt</Line>
    <div className="sp-draft">
      <textarea aria-label={t('preview.message')} ref={input} rows={2} spellCheck={false}
        value={draft} onChange={event => change(event.target.value)} placeholder={t('preview.placeholder')} />
      {on && <button type="button" className="sp-generate sp-arrive" onClick={() => {
        const message = 'fix(auth): check session expiry';
        change(message);
        generated();
        input.current?.focus({ preventScroll: true });
        input.current?.setSelectionRange(message.length, message.length);
      }}><Icon name="sparkles" size={14} />{t('preview.commit.name')}</button>}
    </div>
  </MockWindow>;
}

export function ChatDemo({ id, on }: SceneProps) {
  const { t } = useTranslation('translation', { keyPrefix: 'preview' });
  switch (id) {
    case 'stream': return <Reply on={on} />;
    case 'suggest': return <Suggestion on={on} />;
    case 'title': return <>
      <div className="sp-msg">{t('intro')}</div>
      <div className="sp-tick"><Icon name="circle-check" />{t('first')}</div>
      <MockWindow title={t('past')} icon="history" variant="sp-inset">
        <Line icon={on ? 'sparkles' : 'message-square'} highlight detail={t('now')}>
          {on ? <span className="sp-change"><span className="sp-old" aria-hidden>{t('intro')}</span>
            <span className="sp-new">{t('shortTitle')}</span></span> : t('intro')}
        </Line>
      </MockWindow>
    </>;
    case 'restore': return <MockWindow icon="history" title={t('shortTitle')}>
      {on ? <><div className="sp-msg">{t('intro')}</div><p className="sp-arrive">{t('reply')}</p></> : <small>{t('missing')}</small>}
    </MockWindow>;
    case 'repo': return <>
      <Line icon="git-branch" detail={t('remote')}>demo / shop</Line>
      <MockWindow title={t('past')} icon="history" variant="sp-inset">
        <Line icon="message-square" detail="shop">{t('orders')}</Line>
        {on && <Line icon="message-square" detail="shop-dev" highlight>{t('shortTitle')}</Line>}
      </MockWindow>
      <small>{t(on ? 'both' : 'one')}</small>
    </>;
    case 'files': return <MockWindow icon="send" title={t('toAI')}>
      <div className="sp-msg">{t('explain')}</div>
      {on ? <div className="sp-code sp-arrive"><b>src/auth.ts:8</b><br />return session.user</div> : <small>{t('noFiles')}</small>}
    </MockWindow>;
    case 'usage': return <Chat><p>{t('testDone')}</p>
      <div className="sp-border">{t('tokens')}{on && <b className="sp-arrive">{t('cache')}</b>} / {t('output')}
        {on && <b className="sp-arrive"> · $0.012</b>}</div>
    </Chat>;
    case 'status': return <MockWindow icon="file-code" title="auth.ts"><Editor />
      <div className="sp-border sp-flex"><Icon name="git-branch" />main
        <b className="sp-arrive">{on && 'GUI [Opus] {' + t('auto') + '}'}</b>UTF-8</div>
    </MockWindow>;
    case 'wall': return <MockWindow title="CC GUI" icon="messages-square" variant={on ? 'sp-wall' : ''}>
      <div className="sp-msg">{t('ready')}</div><p>{t('yes')}</p>
    </MockWindow>;
    case 'enhance': return <Chat><div className="sp-msg">{t('sampleText')}</div>
      {on && <textarea className="sp-input sp-arrive" aria-label={t('sample')} defaultValue={t('better')} />}
    </Chat>;
  }
}
