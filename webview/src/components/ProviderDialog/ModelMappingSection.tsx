import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { catalogBase, DEEPSEEK, loadCatalog, repairMappings, withContext } from './modelCatalog';

interface ModelMappingSectionProps {
  apiUrl: string;
  apiKey: string;
  json: string;
  applyJson: (json: string) => void;
  fableModel: string;
  sonnetModel: string;
  opusModel: string;
  haikuModel: string;
  onFableModelChange: (value: string) => void;
  onSonnetModelChange: (value: string) => void;
  onOpusModelChange: (value: string) => void;
  onHaikuModelChange: (value: string) => void;
}

export default function ModelMappingSection(props: ModelMappingSectionProps) {
  const { t } = useTranslation();
  const { apiUrl, apiKey, json, applyJson } = props;
  const url = catalogBase(apiUrl);
  const token = typeof apiKey === 'string' ? apiKey.trim() : '';
  const [ids, setIds] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  const [repair, setRepair] = useState(false);
  const [status, setStatus] = useState<'idle' | 'loading' | 'failed' | 'repaired'>('idle');
  const pending = useRef<AbortController | null>(null);

  useEffect(() => {
    setIds([]);
    setFilter('');
    setRepair(false);
    setStatus('idle');
  }, [apiUrl, apiKey]);

  // A catalog response must never replace edits made while the request was in flight.
  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, [apiUrl, apiKey, json]);

  useEffect(() => {
    setStatus(current => current === 'loading' ? 'idle' : current);
  }, [json]);

  async function refresh() {
    if (!url || !token || !json || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setStatus('loading');
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const result = await loadCatalog(url, token, controller.signal);
      if (pending.current !== controller) return;
      setIds(result.ids);
      setFilter('');
      const next = repair && url === DEEPSEEK && result.complete
        ? repairMappings(json, result.ids) : json;
      if (next !== json) applyJson(next);
      setStatus(next === json ? 'idle' : 'repaired');
    } catch {
      if (pending.current === controller) setStatus('failed');
    } finally {
      clearTimeout(timer);
      if (pending.current === controller) pending.current = null;
    }
  }

  const matches = ids.filter(id => id.toLowerCase().includes(filter.trim().toLowerCase()));
  const fields = [
    ['fableModel', props.fableModel, props.onFableModelChange],
    ['sonnetModel', props.sonnetModel, props.onSonnetModelChange],
    ['opusModel', props.opusModel, props.onOpusModelChange],
    ['haikuModel', props.haikuModel, props.onHaikuModelChange],
  ] as const;

  return (
    <div className="form-group">
      <label htmlFor="provider-model-mapping">{t('settings.provider.dialog.modelMapping')}</label>
      {url && (
        <div className="model-catalog">
          <button type="button" className="format-btn" title={url} onClick={refresh}
            disabled={!json || !token || status === 'loading'}>
            <span className="codicon codicon-refresh" />
            {t('settings.provider.dialog.refreshModels')}
          </button>
          {url === DEEPSEEK && (
            <label>
              <input type="checkbox" checked={repair} disabled={status === 'loading'}
                onChange={event => setRepair(event.target.checked)} />
              {t('settings.provider.dialog.repairModels')}
            </label>
          )}
          {ids.length > 0 && (
            <input type="search" className="form-input" value={filter}
              aria-label={t('settings.provider.dialog.filterModels')}
              placeholder={t('settings.provider.dialog.filterModels')}
              onChange={event => setFilter(event.target.value)} />
          )}
          <small className="form-hint" role="status" aria-busy={status === 'loading'}>
            {status === 'failed' ? t('settings.provider.dialog.catalogFailed')
              : status === 'repaired' ? t('settings.provider.dialog.modelsRepaired')
              : ids.length > 0 ? t('settings.provider.dialog.catalogHint') : null}
          </small>
        </div>
      )}
      <div className="model-mapping-grid" id="provider-model-mapping">
        {fields.map(([id, value, change]) => (
          <div key={id} className="model-mapping-field">
            <label htmlFor={id}>{t(`settings.provider.dialog.${id}`)}</label>
            <input id={id} type="text" className="form-input"
              placeholder={t(`settings.provider.dialog.${id}Placeholder`)}
              value={value} onChange={event => change(event.target.value)} />
            {ids.length > 0 && (
              <select className="form-input" value="" disabled={!json || !matches.length}
                aria-label={t(`settings.provider.dialog.${id}`)}
                onChange={event => change(withContext(event.target.value, value))}>
                <option value="" disabled>{t('settings.provider.dialog.filterModels')} ({matches.length})</option>
                {matches.map(name => <option key={name} value={name}>{name}</option>)}
              </select>
            )}
          </div>
        ))}
      </div>
      <small className="form-hint">{t('settings.provider.dialog.modelMappingHint')}</small>
    </div>
  );
}
