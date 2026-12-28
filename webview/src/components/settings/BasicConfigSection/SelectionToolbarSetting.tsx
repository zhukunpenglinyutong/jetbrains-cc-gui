import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { sendBridgeEvent } from '../../../utils/bridge';
import { BRIDGE_READY_EVENT } from '../../../utils/bridgeStartup';
import { ToggleSetting } from '../preview/SettingRow';

export function SelectionToolbarSetting() {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    let retry: number | undefined;
    const receive = (value: boolean) => {
      if (typeof value !== 'boolean') return;
      window.clearTimeout(retry);
      setEnabled(value);
    };
    const read = () => sendBridgeEvent('get_selection_floating_toolbar');
    const load = () => {
      window.clearTimeout(retry);
      if (!read()) retry = window.setTimeout(read, 250);
    };
    window.onSelectionFloatingToolbarChanged = receive;
    window.addEventListener(BRIDGE_READY_EVENT, load);
    if (window.sendToJava) load();
    return () => {
      window.clearTimeout(retry);
      window.removeEventListener(BRIDGE_READY_EVENT, load);
      if (window.onSelectionFloatingToolbarChanged === receive) delete window.onSelectionFloatingToolbarChanged;
    };
  }, []);

  // The project controller confirms changes from both this switch and the IDE menu.
  function change(next: boolean) {
    if (!sendBridgeEvent('set_selection_floating_toolbar', String(next))) {
      window.showError?.(t('toast.saveFailed'));
    }
  }

  return <ToggleSetting id="selectionToolbar" checked={enabled === true} disabled={enabled === null} onChange={change} />;
}
