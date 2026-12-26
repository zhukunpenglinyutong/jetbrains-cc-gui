import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SettingsGroup, ToggleSetting } from '../preview/SettingRow';
import { SendShortcutSection } from './SendShortcutSection';
import FileText from 'kubai-icons-react/line/icons/file-text';
import styles from './style.module.less';

interface ReviewConfig { enabled: boolean; autoAddToChat: boolean; autoDeleteAffected: boolean; persist: boolean; submitShortcut: 'enter' | 'ctrlEnter' }
const defaults: ReviewConfig = { enabled: false, autoAddToChat: false, autoDeleteAffected: false, persist: false, submitShortcut: 'enter' };

export function MarkdownReviewSettings() {
  const { t } = useTranslation();
  const [config, setConfig] = useState(defaults);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const [versionSupported, setVersionSupported] = useState(true);

  useEffect(() => {
    const receive = (raw: string) => {
      try {
        const data = JSON.parse(raw);
        if (['enabled', 'autoAddToChat', 'autoDeleteAffected', 'persist'].some(key => typeof data[key] !== 'boolean')) return;
        const submitShortcut = data.submitShortcut ?? 'enter';
        if (submitShortcut !== 'enter' && submitShortcut !== 'ctrlEnter') return;
        setConfig({ enabled: data.enabled, autoAddToChat: data.autoAddToChat, autoDeleteAffected: data.autoDeleteAffected, persist: data.persist, submitShortcut });
        setVersionSupported(data.versionSupported !== false);
        setError(Boolean(data.error));
        setPending(false);
      } catch { setError(true); setPending(false); }
    };
    window.setMarkdownReviewConfig = receive;
    window.sendToJava?.('get_markdown_review_config:');
    return () => {
      if (window.setMarkdownReviewConfig === receive) delete window.setMarkdownReviewConfig;
    };
  }, []);

  const change = (key: keyof ReviewConfig, value: boolean | ReviewConfig['submitShortcut']) => {
    if (!window.sendToJava) { setError(true); return; }
    setPending(true);
    setError(false);
    window.sendToJava('set_markdown_review_config:' + JSON.stringify({ [key]: value }));
  };

  const toggles = { enabled: 'review', autoAddToChat: 'draft', autoDeleteAffected: 'orphan', persist: 'keep' } as const;
  return <SettingsGroup group="markdown" icon={FileText}>
    {(Object.keys(toggles) as Array<keyof typeof toggles>).map(key => (
      <ToggleSetting key={key} id={toggles[key]} ariaLabel={t(`markdownReview.settings.${key}.label`)}
        checked={config[key]} disabled={pending} onChange={value => change(key, value)} />
    ))}
    <SendShortcutSection id="reviewKey" disabled={pending}
      sendShortcut={config.submitShortcut === 'ctrlEnter' ? 'cmdEnter' : 'enter'}
      onSendShortcutChange={key => change('submitShortcut', key === 'cmdEnter' ? 'ctrlEnter' : 'enter')} />
    {!versionSupported && <p className={styles.sectionDesc} role="note">{t('markdownReview.settings.versionRequired')}</p>}
    {error && <p role="alert">{t('markdownReview.settings.error')}</p>}
  </SettingsGroup>;
}
