import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isSendKey } from '../../ChatInputBox/utils/enterKeyGuard';
import { DEFAULT_HISTORY_LOAD_TIMEOUT_SECONDS, MIN_HISTORY_LOAD_TIMEOUT_SECONDS, MAX_HISTORY_LOAD_TIMEOUT_SECONDS } from '../../../utils/historyLoadTimeout';
import { DEFAULT_PERMISSION_DIALOG_TIMEOUT_SECONDS, MIN_PERMISSION_DIALOG_TIMEOUT_SECONDS, MAX_PERMISSION_DIALOG_TIMEOUT_SECONDS } from '../../../utils/permissionDialogTimeout';
import type { PreviewRequest } from './catalog';
import { ShortcutChoice } from './SettingRow';
import { Icon, Line, MockWindow } from './MockWindow';

// Reserve enough space for all possible outcomes at the current text size.
function FieldStatus({ active, options }: { active: string; options: string[] }) {
  const { t } = useTranslation();
  return <div className="sp-comparison">
    {options.map(key => <div key={key} role={active === key ? 'status' : undefined} inert={key !== active} aria-hidden={key !== active}>
      {t('preview.' + key)}
    </div>)}
  </div>;
}

export function ShortcutDemo({ id, modified = false }: PreviewRequest) {
  const { t } = useTranslation();
  const [modifier, setModifier] = useState(modified);
  const [result, setResult] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const review = id === 'reviewKey';
  const help = review ? (modifier ? 'tryReviewMod' : 'tryReview') : (modifier ? 'tryMod' : 'tryEnter');

  return <>
    <ShortcutChoice modified={modifier} label={t('preview.' + id + '.name')} onChange={value => {
      setModifier(value);
      setResult('');
      input.current?.focus({ preventScroll: true });
    }} />
    <textarea ref={input} className="sp-input" aria-label={t('preview.sample')}
      defaultValue={t(review ? 'preview.comment' : 'preview.sampleText')}
      onKeyDown={event => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
        const modifiedKey = event.metaKey || event.ctrlKey;
        const submit = review
          ? !event.altKey && !event.shiftKey && modifiedKey === modifier
          : isSendKey(modifier ? 'cmdEnter' : 'enter', event);
        if (submit || event.repeat) event.preventDefault();
        if (event.repeat) return;
        if (!submit && (modifiedKey || event.altKey)) {
          event.preventDefault();
          event.currentTarget.setRangeText('\n', event.currentTarget.selectionStart, event.currentTarget.selectionEnd, 'end');
        }
        setResult(submit ? (review ? 'saved' : 'sent') : 'break');
      }} />
    <FieldStatus active={result || help} options={review
      ? ['tryReview', 'tryReviewMod', 'saved', 'break'] : ['tryEnter', 'tryMod', 'sent', 'break']} />
    <p className="sp-note">{t('preview.' + id + '.note')}</p>
  </>;
}

export function TimeoutDemo({ id, seconds }: PreviewRequest) {
  const { t } = useTranslation();
  const [expired, setExpired] = useState(false);
  const history = id === 'history';
  const count = seconds ?? (history ? DEFAULT_HISTORY_LOAD_TIMEOUT_SECONDS : DEFAULT_PERMISSION_DIALOG_TIMEOUT_SECONDS);
  const message = history ? (expired ? 'failed' : 'loading') : (expired ? 'expired' : 'asking');
  return <>
    <div className="sp-time"><Icon name="timer" /><strong>{t('preview.seconds', { count: expired ? 0 : count })}</strong>
      <button type="button" className="sp-outline" onClick={() => setExpired(!expired)}>
        {t(expired ? 'preview.retry' : 'preview.timeout')}
      </button>
    </div>
    <FieldStatus active={message} options={history ? ['failed', 'loading'] : ['expired', 'asking']} />
    <p className="sp-note">{t('preview.' + id + '.note', {
      min: history ? MIN_HISTORY_LOAD_TIMEOUT_SECONDS : MIN_PERMISSION_DIALOG_TIMEOUT_SECONDS,
      max: history ? MAX_HISTORY_LOAD_TIMEOUT_SECONDS : MAX_PERMISSION_DIALOG_TIMEOUT_SECONDS,
    })}</p>
  </>;
}

export function ScopeDemo() {
  const { t } = useTranslation();
  const [level, setLevel] = useState(0);
  return <>
    <div className="sp-tabs" role="group" aria-label={t('preview.scope.name')}>
      {['access', 'workspace', 'all'].map((key, index) => <button key={key}
        aria-pressed={index === level} onClick={() => setLevel(index)}>{t('preview.' + key)}</button>)}
    </div>
    <div className="sp-scene" key={level}>
      <MockWindow icon="shield-check" title="Codex" variant="sp-inset">
        {['./src/auth.ts', '../other/auth.ts'].map((file, index) =>
          <Line key={file} icon="file-code" highlight={level > index}
            detail={t(level > index ? 'preview.allow' : 'preview.deny')}>{file}</Line>)}
      </MockWindow>
    </div>
    <FieldStatus active={['readOnly', 'write', 'full'][level]} options={['readOnly', 'write', 'full']} />
  </>;
}
