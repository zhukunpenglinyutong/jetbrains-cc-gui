import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { channelPairs, warnings, type PreviewRequest, type PreviewId } from './catalog';
import { Icon } from './MockWindow';
import { titles } from './icons';
import { ScopeDemo, ShortcutDemo, TimeoutDemo } from './FieldDemo';
import { Comparison } from './Comparison';
import './dialog.less';

export default function PreviewDialog({ request, close }: { request: PreviewRequest; close: () => void }) {
  const { t } = useTranslation('translation', { keyPrefix: 'preview' });
  const [id, setId] = useState<PreviewId>(request.id);
  const ref = useRef<HTMLDialogElement>(null);
  const pair = channelPairs.find(([notification, audio]) => id === notification || id === audio);
  const TitleIcon = titles[id];
  const shortcut = id === 'shortcut' || id === 'reviewKey';
  const timeout = id === 'history' || id === 'permission';
  const warning = warnings.has(id);

  useLayoutEffect(() => {
    const dialog = ref.current!;
    const trigger = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  return <dialog ref={ref} className="sp-dialog" aria-labelledby="sp-title" data-sample={id}
    onCancel={e => { e.preventDefault(); close(); }}
    onMouseDown={event => event.stopPropagation()}
    onClick={e => { if (e.target === ref.current) close(); }}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing) return;
      if (event.key === 'Tab') {
        const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('.sp-modal > header button, .sp-modal > footer button');
        const [first, last] = buttons;
        if (event.shiftKey && event.target === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && event.target === last) {
          event.preventDefault();
          first.focus();
        }
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      } else if (event.key.toLowerCase() === 'r' && !event.ctrlKey && !event.metaKey && !event.altKey &&
        !(event.target as HTMLElement).closest('textarea,input,select,[role=listbox]')) {
        ref.current?.querySelector<HTMLButtonElement>('[data-replay]')?.click();
      }
    }}>
    <div className="sp-modal">
      <header>
        <TitleIcon size={18} trigger="none" />
        <h2 id="sp-title">{t(pair ? pair[0] + '.event' : id + '.name')}</h2>
        <button type="button" onClick={close} aria-label={t('close')}><Icon name="x" size={18} /></button>
      </header>
      <div className="sp-body">
        {pair && <div className="sp-channels" role="group" aria-label={t('select')}>
          {pair.map((key, i) => <button type="button" key={key} onClick={() => setId(key)} aria-pressed={key === id}>
            <Icon name={i ? 'volume-2' : 'bell'} />{t(i ? 'audio' : 'notification')}
          </button>)}
        </div>}
        {shortcut ? <ShortcutDemo {...request} /> : timeout ? <TimeoutDemo {...request} /> : <>
          {id === 'scope' ? <ScopeDemo /> : <Comparison key={id} id={id} />}
          <div className="sp-note">
            {warning && <Icon name={id === 'title' ? 'coin' : 'triangle-alert'} size={14} />}
            <span>{warning && <strong>{t(id + '.warning')}</strong>}{t(id + '.note')}</span>
          </div>
        </>}
      </div>
      <footer>
        <Icon name="shield-check" size={14} /><span>{t('safe')}</span>
        <button className="sp-outline" type="button" onClick={close}>{t('ok')}</button>
      </footer>
    </div>
  </dialog>;
}
